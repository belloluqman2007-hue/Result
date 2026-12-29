/* Focused bootstrap tests.  No database connection is made. */
"use strict";
const assert = require("assert");
const { createStartupManager, isRetryable } = require("../startup");
const { legacySchemaMigrationAllowed } = require("../migration-policy");

const logger = { log() {}, warn() {}, error() {} };
function manager(db, options) {
    return createStartupManager(db || { query() { throw new Error("not used"); } }, Object.assign({ logger }, options || {}));
}

async function testSequentialAndOptional() {
    const order = [];
    let criticalSettled = 0;
    const m = manager(null, { onCriticalSettled() { criticalSettled++; } });
    m.register("critical one", () => new Promise((resolve) => setTimeout(() => { order.push("one"); resolve(); }, 15)), { critical: true });
    m.register("critical two", () => { order.push("two"); return Promise.resolve(); }, { critical: true });
    m.register("optional one", () => { order.push("optional one"); return Promise.resolve(); });
    m.register("optional two", () => { order.push("optional two"); return Promise.resolve(); });
    const status = await m.run();
    assert.deepStrictEqual(order, ["one", "two", "optional one", "optional two"]);
    assert.strictEqual(status.criticalReady, true);
    assert.strictEqual(status.state, "ready");
    assert.strictEqual(status.optionalPending, 0);
    assert.strictEqual(criticalSettled, 1, "HTTP startup hook runs once after critical tasks");
}

async function testCallbackTaskIsNotAccepted() {
    const m = manager();
    m.register("forgot promise", () => undefined, { critical: true, attempts: 1 });
    const status = await m.run();
    assert.strictEqual(status.criticalReady, false);
    assert.strictEqual(status.state, "degraded");
    assert.match(status.tasks[0].message, /did not return a Promise/);
}

async function testBoundedRetryAndConnectionLimit() {
    let attempts = 0;
    const retry = manager();
    retry.register("transient", () => {
        attempts++;
        if (attempts === 1) return Promise.reject(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
        return Promise.resolve();
    }, { critical: true, attempts: 3 });
    const retryStatus = await retry.run();
    assert.strictEqual(attempts, 2);
    assert.strictEqual(retryStatus.criticalReady, true);

    attempts = 0;
    const limited = manager();
    limited.register("connection limit", () => {
        attempts++;
        return Promise.reject(Object.assign(new Error("too many clients already"), { code: "53300" }));
    }, { critical: true, attempts: 5 });
    const limitedStatus = await limited.run();
    assert.strictEqual(attempts, 1, "53300 must not trigger a retry storm");
    assert.strictEqual(limitedStatus.criticalReady, false);
    assert.strictEqual(isRetryable({ code: "53300" }), false);
}

async function testTimeoutAndOptionalFailure() {
    const timeout = manager();
    timeout.register("stuck", () => new Promise(() => {}), { critical: true, attempts: 1, timeoutMs: 20 });
    const started = Date.now();
    const timeoutStatus = await timeout.run();
    assert.strictEqual(timeoutStatus.criticalReady, false);
    assert.strictEqual(timeoutStatus.tasks[0].error, "STARTUP_TIMEOUT");
    assert.ok(Date.now() - started < 1000, "timeout must be bounded");

    const order = [];
    const optional = manager();
    optional.register("core", () => Promise.resolve(), { critical: true });
    optional.register("bad optional", () => Promise.reject(Object.assign(new Error("denied"), { code: "42501" })));
    optional.register("later optional", () => { order.push("later"); return Promise.resolve(); });
    const optionalStatus = await optional.run();
    assert.strictEqual(optionalStatus.criticalReady, true);
    assert.strictEqual(optionalStatus.state, "ready-with-warnings");
    assert.deepStrictEqual(order, ["later"]);
}

async function testCriticalRecovery() {
    /* Pack 115: a transient essential failure (cold database, brief
       outage, 53300 while a previous deploy instance drains) used to wedge
       the process in degraded mode for its whole lifetime. The first
       settle must still be honest (degraded), but background recovery must
       retry the failed critical task and finish the boot - including the
       optional tasks - without a restart. */
    let attempts = 0;
    const order = [];
    const m = manager(null, { criticalRetryDelayMs: 20, criticalRetryMaxMs: 40 });
    m.register("flaky critical", () => {
        attempts++;
        if (attempts <= 2) return Promise.reject(Object.assign(new Error("too many clients already"), { code: "53300" }));
        order.push("critical recovered");
        return Promise.resolve();
    }, { critical: true, attempts: 1 });
    m.register("optional after recovery", () => { order.push("optional"); return Promise.resolve(); });
    const first = await m.run();
    assert.strictEqual(first.criticalReady, false, "first settle is honestly degraded");
    assert.strictEqual(first.state, "degraded");
    assert.strictEqual(first.criticalError.code, "53300");
    const deadline = Date.now() + 3000;
    let status = m.getStatus();
    while (!status.criticalReady && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        status = m.getStatus();
    }
    assert.strictEqual(status.criticalReady, true, "startup recovers in the background without a restart");
    assert.strictEqual(status.criticalError, null);
    assert.deepStrictEqual(order, ["critical recovered", "optional"], "optional tasks run after recovery");
    assert.ok(attempts >= 3, "the failed critical task was retried");
}

async function testProductionMigrationPolicy() {
    const production = { NODE_ENV: "production" };
    assert.strictEqual(legacySchemaMigrationAllowed("ALTER TABLE students ADD COLUMN x INT", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("INSERT INTO results SELECT * FROM old_results", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("DELETE FROM results", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("CREATE TABLE IF NOT EXISTS school_settings (id INT)", production), true);
    assert.strictEqual(legacySchemaMigrationAllowed("CREATE FUNCTION set_updated_at() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("CREATE TRIGGER trg_updated BEFORE UPDATE ON students FOR EACH ROW EXECUTE FUNCTION set_updated_at()", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("ALTER TABLE students ADD COLUMN x INT", { NODE_ENV: "production", ALLOW_LEGACY_SCHEMA_MIGRATIONS: "true" }), true);
    assert.strictEqual(legacySchemaMigrationAllowed("ALTER TABLE students ADD COLUMN x INT", { NODE_ENV: "development" }), true);
}

async function testConnectionRelease() {
    let ended = 0;
    const db = {
        createStandaloneConnection() {
            return {
                connect(cb) { setImmediate(() => cb(null)); },
                query(sql, params, cb) { if (cb) cb(null, []); },
                end(cb) { ended++; if (cb) cb(); }
            };
        }
    };
    const m = manager(db);
    await assert.rejects(m.withConnection(async () => { throw new Error("task failed"); }), /task failed/);
    assert.strictEqual(ended, 1);
}

(async function () {
    await testSequentialAndOptional();
    await testCallbackTaskIsNotAccepted();
    await testBoundedRetryAndConnectionLimit();
    await testTimeoutAndOptionalFailure();
    await testCriticalRecovery();
    await testProductionMigrationPolicy();
    await testConnectionRelease();
    console.log("startup tests: 7 groups passed");
})().catch((err) => { console.error(err); process.exitCode = 1; });
