/* PostgreSQL adapter regression tests with a fake pg driver.
   This file never opens a socket and never uses real school data. */
"use strict";
const assert = require("assert");

const pools = [];
const calls = [];
let releases = 0;
let handler = function (text) {
    if (/CREATE EXTENSION/i.test(text)) return { rows: [], rowCount: 0 };
    if (/^SELECT 1/i.test(text)) return { rows: [{ n: 1 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
};

const client = {
    query(text, values) {
        calls.push({ source: "client", text, values });
        return Promise.resolve().then(() => handler(text, values));
    },
    release() { releases++; }
};

class FakePool {
    constructor(config) {
        this.config = config;
        this.connectCalls = 0;
        pools.push(this);
    }
    query(text, values) {
        calls.push({ source: "pool", text, values });
        return Promise.resolve().then(() => handler(text, values));
    }
    connect() {
        this.connectCalls++;
        return Promise.resolve(client);
    }
    on() {}
    end() { return Promise.resolve(); }
}

const fakePg = {
    Pool: FakePool,
    Client: class { constructor() { throw new Error("a standalone pg.Client must not be constructed"); } },
    types: { setTypeParser() {} }
};

const pgPath = require.resolve("pg");
const dbPath = require.resolve("../db");
const oldPg = require.cache[pgPath];
require.cache[pgPath] = { id: pgPath, filename: pgPath, loaded: true, exports: fakePg };
delete require.cache[dbPath];
process.env.DB_PASSWORD = "fake-only-password";
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.POSTGRESQL_URL;
delete process.env.DB_POOL_MAX;
delete process.env.PGPOOL_MAX;
const db = require(dbPath);

function lastCall(source, pattern) {
    return calls.slice().reverse().find((c) => (!source || c.source === source) && (!pattern || pattern.test(c.text)));
}

(async function () {
    try {
        assert.strictEqual(pools.length, 1, "exactly one pool is constructed");
        assert.strictEqual(db.config.connectionLimit, 5);
        assert.strictEqual(pools[0].config.max, 5);

        const standalone = db.createStandaloneConnection();
        await standalone.connect();
        assert.strictEqual(pools[0].connectCalls, 1, "standalone compatibility connection uses pool.connect");
        await standalone.query("SELECT 1");
        standalone.end();
        assert.strictEqual(releases, 1, "standalone end releases the pooled client");

        handler = function (text) {
            if (/CREATE EXTENSION/i.test(text)) return { rows: [], rowCount: 0 };
            return { rows: [{ ok: true }], rowCount: 1 };
        };
        await db.query("SELECT * FROM students WHERE id IN (?) AND note = '?'", [[1, 2]]);
        const translated = lastCall("pool", /IN \(/);
        assert.ok(translated, "translated query was executed");
        assert.match(translated.text, /IN \(\$1, \$2\)/);
        assert.match(translated.text, /note = '\?'/);
        assert.deepStrictEqual(translated.values, [1, 2]);

        await db.query("SELECT doc ? 'key'", []);
        const operator = lastCall("pool", /doc \?/);
        assert.ok(operator, "JSONB operator query was executed");
        assert.match(operator.text, /doc \? 'key'/);
        assert.strictEqual(operator.values, undefined);

        handler = function (text) {
            if (/CREATE EXTENSION/i.test(text)) return { rows: [], rowCount: 0 };
            if (/missing/i.test(text)) return Promise.reject(Object.assign(new Error("missing relation"), { code: "42P01" }));
            return { rows: [], rowCount: 0 };
        };
        const callbackError = await new Promise((resolve) => {
            db.query("SELECT missing", [], (err) => resolve(err));
        });
        assert.ok(callbackError, "callback receives database errors");
        assert.strictEqual(callbackError.code, "ER_NO_SUCH_TABLE");
        assert.strictEqual(callbackError.pgCode, "42P01");

        let writes = 0;
        handler = function (text) {
            if (/CREATE EXTENSION/i.test(text)) return { rows: [], rowCount: 0 };
            if (/^UPDATE students/i.test(text)) {
                writes++;
                return Promise.reject(Object.assign(new Error("socket reset"), { code: "ECONNRESET" }));
            }
            return { rows: [], rowCount: 0 };
        };
        const writeError = await db.query("UPDATE students SET full_name = ? WHERE id = ?", ["x", 1]).then(() => null, (err) => err);
        assert.ok(writeError);
        assert.strictEqual(writes, 1, "an uncertain write is never automatically repeated");

        handler = function (text) {
            if (/CREATE EXTENSION/i.test(text)) return { rows: [], rowCount: 0 };
            if (text === "SELECT 1; SELECT 2") return [
                { rows: [], rowCount: 1 },
                { rows: [{ n: 2 }], rowCount: 1 }
            ];
            return { rows: [], rowCount: 0 };
        };
        const multiRows = await db.query("SELECT 1; SELECT 2", []);
        assert.deepStrictEqual(multiRows, [{ n: 2 }], "multi-statement result uses the final result shape");

        const before = releases;
        await assert.rejects(db.withConnection(async () => { throw new Error("boot failed"); }), /boot failed/);
        assert.strictEqual(releases, before + 1, "checked-out client is released on task failure");

        console.log("db pool tests: 7 groups passed");
    } finally {
        await db.end();
        if (oldPg) require.cache[pgPath] = oldPg;
        else delete require.cache[pgPath];
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
