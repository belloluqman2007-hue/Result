/* ==================================================================
   Coordinated application bootstrap
   ------------------------------------------------------------------
   Every registered task returns a Promise.  Critical tasks run in order
   before the database-backed application is considered ready; optional
   schema/features then run one at a time.  There is no callback/timer
   tracking here: a task that forgets to return its promise is reported as
   a startup error instead of being mistaken for a successful migration.

   The HTTP listener is deliberately started independently by server.js.
   That keeps liveness/health responses available while a slow database is
   initializing, and lets the health endpoint report a real degraded state.
================================================================== */
"use strict";

function errorCode(err) {
    if (!err) return "ERROR";
    return String(err.pgCode || err.code || "ERROR");
}

function isRetryable(err) {
    const code = errorCode(err);
    const message = String((err && err.message) || "").toLowerCase();
    // Do not repeatedly retry errors that need a schema/permission/admin
    // change, or a connection-limit error that more attempts can worsen.
    if ([
        "ER_TABLEACCESS_DENIED_ERROR", "ER_DBACCESS_DENIED_ERROR",
        "ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR", "ER_DUP_FIELDNAME",
        "ER_DUP_ENTRY", "ER_DUP_KEYNAME", "42501", "42P01", "42703",
        "42701", "23505", "42P07", "42710", "53300", "53400"
    ].includes(code)) return false;
    if (/permission denied|must be owner|does not exist|already exists|too many clients/.test(message)) return false;
    return true;
}

function closeConnection(conn) {
    if (!conn) return Promise.resolve();
    return new Promise((resolve) => {
        let called = false;
        let timer;
        const done = () => {
            if (called) return;
            called = true;
            clearTimeout(timer);
            resolve();
        };
        // A broken test double or driver must not keep the whole boot alive
        // while trying to release a client.
        timer = setTimeout(done, 2000);
        try {
            if (typeof conn.end === "function") {
                const returned = conn.end(done);
                if (returned && typeof returned.then === "function") returned.then(done, done);
                else if (conn.end.length === 0) done();
                return;
            }
            if (typeof conn.destroy === "function") conn.destroy();
        } catch (e) { /* the original task error is more useful */ }
        done();
    });
}

function createStartupManager(db, options) {
    const opts = options || {};
    const logger = opts.logger || console;
    const tasks = [];
    const results = [];
    let criticalReady = false;
    let criticalError = null;
    let state = "idle";
    let criticalSettled = false;
    let runPromise = null;
    let optionalPending = 0;

    /* Support both the real adapter's Promise form and callback-only test
       doubles.  A callback and a returned Promise may both arrive; settle
       only once. */
    function query(sql, params, cb) {
        if (typeof params === "function") { cb = params; params = []; }
        params = params || [];
        const promise = new Promise((resolve, reject) => {
            let settled = false;
            const done = (err, rows) => {
                if (settled) return;
                settled = true;
                if (err) reject(err); else resolve(rows);
            };
            try {
                const returned = db.query(sql, params, done);
                if (returned && typeof returned.then === "function") {
                    returned.then((rows) => done(null, rows), done);
                } else if (Array.isArray(returned)) {
                    done(null, returned);
                } else if (returned && returned.rows) {
                    // A few lightweight fakes are synchronous.  Real pg
                    // clients return a Promise or undefined with a callback.
                    done(null, returned.rows);
                }
            } catch (e) { done(e); }
        });
        if (typeof cb === "function") {
            promise.then((rows) => cb(null, rows), (err) => cb(err));
            promise.catch(function () {});
        }
        return promise;
    }

    function withConnection(fn) {
        if (typeof db.withConnection === "function") {
            return Promise.resolve().then(() => db.withConnection(fn));
        }
        if (typeof db.createStandaloneConnection === "function") {
            return (async function () {
                const conn = db.createStandaloneConnection();
                let connected = false;
                try {
                    await new Promise((resolve, reject) => {
                        try {
                            const returned = conn.connect((err) => err ? reject(err) : resolve());
                            if (returned && typeof returned.then === "function") returned.then(() => resolve(), reject);
                        } catch (e) { reject(e); }
                    });
                    connected = true;
                    return await fn(conn);
                } finally {
                    if (connected || conn) await closeConnection(conn);
                }
            })();
        }
        // Compatibility for small test doubles that only expose query().
        return Promise.resolve().then(() => fn({ query: query }));
    }

    function finishCriticalSettled() {
        if (criticalSettled) return;
        criticalSettled = true;
        if (typeof opts.onCriticalSettled === "function") {
            try { opts.onCriticalSettled(getStatus()); }
            catch (e) { logger.error("Startup callback failed:", e); }
        }
    }

    function withTimeout(promise, ms, name) {
        let timer;
        const timeout = new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                const err = new Error(name + " timed out after " + ms + "ms");
                err.code = "STARTUP_TIMEOUT";
                reject(err);
            }, ms);
            // Keep the timeout alive until it fires or the task settles;
            // otherwise an unresolved task could let Node exit silently.
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    }

    async function executeTask(task) {
        const attempts = Math.max(1, Number(task.attempts) || 3);
        let lastError;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            try {
                logger.log("[startup] " + task.name + (attempt > 1 ? " (attempt " + attempt + ")" : ""));
                const returned = task.fn();
                if (!returned || typeof returned.then !== "function") {
                    throw new Error(task.name + " did not return a Promise; startup cannot await it");
                }
                const timeoutMs = task.timeoutMs || (task.critical ? 45000 : 30000);
                await withTimeout(returned, timeoutMs, task.name);
                results.push({ name: task.name, ok: true });
                logger.log("[startup] " + task.name + " complete");
                return true;
            } catch (e) {
                lastError = e;
                results.push({
                    name: task.name,
                    ok: false,
                    error: errorCode(e),
                    message: String(e && e.message || e).slice(0, 300),
                    attempt: attempt
                });
                logger.warn("[startup] " + task.name + " failed: " + (e && (e.pgCode || e.code || e.message) || e));
                if (attempt >= attempts || !isRetryable(e) || e.code === "STARTUP_TIMEOUT") return false;
                const wait = Math.min(2000, 250 * Math.pow(2, attempt - 1));
                logger.warn("[startup] retrying " + task.name + " in " + wait + "ms");
                await new Promise((resolve) => setTimeout(resolve, wait));
            }
        }
        return false;
    }

    async function run() {
        if (runPromise) return runPromise;
        state = "starting";
        optionalPending = tasks.filter((t) => !t.critical).length;
        runPromise = (async function () {
            const critical = tasks.filter((t) => t.critical);
            for (const task of critical) {
                const ok = await executeTask(task);
                if (!ok) {
                    const failed = results.filter((r) => r.name === task.name && !r.ok).slice(-1)[0] || {};
                    criticalError = {
                        code: failed.error || "STARTUP_FAILED",
                        // Do not expose database URLs/credentials through a
                        // public health response; detailed errors stay in logs.
                        message: failed.error === "STARTUP_TIMEOUT"
                            ? "Essential database initialization timed out."
                            : "Essential database initialization failed (" + (failed.error || "STARTUP_FAILED") + "). See server logs."
                    };
                    optionalPending = 0;
                    state = "degraded";
                    logger.error("[startup] Essential initialization failed; database-backed requests will return honest errors. Public pages remain available.");
                    finishCriticalSettled();
                    return getStatus();
                }
            }
            criticalReady = true;
            state = "critical-ready";
            finishCriticalSettled();

            for (const task of tasks.filter((t) => !t.critical)) {
                try { await executeTask(task); }
                finally { optionalPending = Math.max(0, optionalPending - 1); }
                // A timed-out task may still own a database operation.  Do
                // not overlap the next migration with that unfinished work.
                const last = results[results.length - 1];
                if (last && last.error === "STARTUP_TIMEOUT") break;
            }
            state = results.some((r) => !r.ok) ? "ready-with-warnings" : "ready";
            return getStatus();
        })().catch((e) => {
            criticalError = criticalError || { code: errorCode(e), message: e && e.message };
            state = "degraded";
            logger.error("[startup] Unexpected bootstrap failure:", e);
            finishCriticalSettled();
            return getStatus();
        });
        return runPromise;
    }

    function getStatus() {
        return {
            state: state,
            criticalReady: criticalReady,
            optionalPending: optionalPending,
            criticalError: criticalError ? { code: criticalError.code || criticalError.error || "STARTUP_FAILED", message: criticalError.message } : null,
            tasks: results.slice()
        };
    }

    return {
        register: function (name, fn, taskOptions) {
            if (runPromise) throw new Error("Cannot register startup task '" + name + "' after startup has begun");
            const o = taskOptions || {};
            tasks.push({
                name: name,
                fn: fn,
                critical: Boolean(o.critical),
                attempts: o.attempts,
                timeoutMs: o.timeoutMs
            });
        },
        run: run,
        query: query,
        withConnection: withConnection,
        getStatus: getStatus,
        isCriticalReady: function () { return criticalReady; }
    };
}

module.exports = { createStartupManager, isRetryable, errorCode, closeConnection };
