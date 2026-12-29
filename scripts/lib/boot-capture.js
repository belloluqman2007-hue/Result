#!/usr/bin/env node
/* ==================================================================
   Boot capture (child process)
   ------------------------------------------------------------------
   Boots the REAL server.js against a stubbed database, exactly as the
   production environment would (NODE_ENV=production, no
   ALLOW_LEGACY_SCHEMA_MIGRATIONS), and records every boot statement:

     - skipped: statements the migration policy refused (the ones that
       appear in the Render logs as "skipped production schema/data
       migration")
     - executed: statements that were allowed to run (CREATE TABLE IF
       NOT EXISTS ...), used to work out which skipped ALTERs merely
       duplicate a column the current CREATE DDL already declares

   Nothing here touches a database: require("./db") is replaced by an
   in-memory stub and express is replaced by a no-op app.  The result is
   printed to stdout as one JSON document; human-readable boot logs are
   sent to stderr so the caller can pipe stdout into JSON.parse().

   Usage:  node scripts/lib/boot-capture.js [--allow-legacy]
================================================================== */
"use strict";

const path = require("path");
const Module = require("module");

const REPO = path.resolve(__dirname, "..", "..");
const ALLOW_LEGACY = process.argv.includes("--allow-legacy");

process.env.NODE_ENV = "production";
process.env.SESSION_SECRET = process.env.SESSION_SECRET || "boot-capture-secret-not-used";
process.env.DB_PASSWORD = process.env.DB_PASSWORD || "boot-capture-placeholder";
process.env.PORT = process.env.PORT || "0";
if (ALLOW_LEGACY) process.env.ALLOW_LEGACY_SCHEMA_MIGRATIONS = "true";
else delete process.env.ALLOW_LEGACY_SCHEMA_MIGRATIONS;

const skipped = [];
const executed = [];
let currentTask = "(module scope)";

/* ---------------- fake express ---------------- */
function makeApp() {
    const app = function () {};
    ["use", "get", "post", "put", "patch", "delete", "all", "options", "head",
     "set", "enable", "disable", "param", "locals", "engine", "render"].forEach((m) => {
        app[m] = function () { return app; };
    });
    app.listen = function () { return { on() {}, close() {}, address() { return { port: 0 }; } }; };
    return app;
}
const express = function () { return makeApp(); };
["json", "urlencoded", "static", "text", "raw", "Router"].forEach((m) => {
    express[m] = function () { return m === "Router" ? makeApp() : function (req, res, next) { if (next) next(); }; };
});

/* ---------------- fake database ---------------- */
function makeConn() {
    return {
        query(sql, params, cb) {
            if (typeof params === "function") { cb = params; params = []; }
            executed.push({ task: currentTask, sql: String(sql) });
            const rows = /^\s*(SELECT|select)/.test(String(sql)) ? [] : { affectedRows: 0, rowCount: 0 };
            if (cb) { setImmediate(() => cb(null, rows)); return; }
            return Promise.resolve(rows);
        },
        end(cb) { if (cb) cb(); },
        release() {},
        connect(cb) { if (cb) cb(); }
    };
}
const dbStub = {
    query(sql, params, cb) {
        if (typeof params === "function") { cb = params; params = []; }
        executed.push({ task: currentTask, sql: String(sql) });
        const rows = /^\s*(SELECT|select)/i.test(String(sql)) ? [] : { affectedRows: 0, rowCount: 0 };
        if (cb) { setImmediate(() => cb(null, rows)); return; }
        return Promise.resolve(rows);
    },
    getConnection(cb) {
        const conn = makeConn();
        if (cb) setImmediate(() => cb(null, conn));
        return Promise.resolve(conn);
    },
    withConnection(fn) { return Promise.resolve().then(() => fn(makeConn())); },
    createStandaloneConnection() { return makeConn(); },
    ping() { return Promise.resolve([{ "?column?": 1 }]); },
    on() {},
    end() { return Promise.resolve(); },
    pool: { end() {}, on() {} },
    poolStats: () => ({ max: 0, total: 0, idle: 0, waiting: 0 }),
    isDisconnectError: () => false
};

/* ---------------- module interception ---------------- */
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "express") return express;
    if (request === "./db" || request === "../db") return dbStub;
    if (request === "./migration-policy" || request === "../migration-policy") {
        const real = origLoad.call(this, path.join(REPO, "migration-policy.js"), parent, isMain);
        return {
            legacySchemaMigrationAllowed: function (sql, env) {
                const allowed = real.legacySchemaMigrationAllowed(sql, env);
                // The app logs only the first 120 characters of a skipped
                // statement, so keep the complete text here.  Note that some
                // tasks call the policy with a probe string just to learn
                // whether a column exists ("ALTER TABLE students"); those
                // probes are not logged and are filtered out by the matcher
                // below.
                policyCalls.push({ task: currentTask, sql: String(sql), allowed: allowed });
                return allowed;
            }
        };
    }
    if (request === "./startup" || request === "../startup") {
        const real = origLoad.call(this, path.join(REPO, "startup.js"), parent, isMain);
        const original = real.createStartupManager;
        real.createStartupManager = function (db, opts) {
            const mgr = original(db, opts);
            const register = mgr.register.bind(mgr);
            mgr.register = function (name, fn, taskOptions) {
                const wrapped = function () {
                    const previous = currentTask;
                    currentTask = name;
                    const p = fn();
                    if (p && typeof p.then === "function") {
                        return p.finally(() => { currentTask = previous; });
                    }
                    currentTask = previous;
                    return p;
                };
                return register(name, wrapped, taskOptions);
            };
            global.__CAPTURE_MANAGER = mgr;
            return mgr;
        };
        return real;
    }
    return origLoad.call(this, request, parent, isMain);
};

/* ---------------- log interception ---------------- */
const realLog = console.log;
const realWarn = console.warn;
const realError = console.error;
const bootLog = [];
const SKIP_MARKER = "[startup] skipped production schema/data migration";
const skippedLog = [];      // what the log printed (truncated to 120 chars)
const policyCalls = [];     // full statements seen by the migration policy
const logToStderr = function () {
    const text = Array.prototype.map.call(arguments, String).join(" ");
    bootLog.push(text);
    // Record the skip at the moment it happens so the boot task that owns
    // the statement is known (the app's logger does not print it).
    if (text.indexOf(SKIP_MARKER) === 0) {
        skippedLog.push({
            task: currentTask,
            text: text.slice(SKIP_MARKER.length).replace(/^\s*\(set [^)]*\):\s*/, "")
        });
    }
};
console.log = logToStderr;
console.warn = logToStderr;
console.error = logToStderr;

let bootError = null;
try {
    require(path.join(REPO, "server.js"));
} catch (e) {
    bootError = String((e && e.stack) || e);
}

const manager = global.__CAPTURE_MANAGER;

async function finish() {
    let status = null;
    try {
        if (manager) {
            status = await manager.run();
            // Give the last optional task a moment to settle.
            await new Promise((resolve) => setTimeout(resolve, 1200));
            status = manager.getStatus();
        }
    } catch (e) {
        bootError = bootError || String((e && e.message) || e);
    }

    /* Pair each logged skip with the full statement the policy refused.
       The log line is whitespace-normalised and cut at 120 characters, so
       it is matched as a prefix against the policy call recorded for the
       same boot task. */
    const normalize = (s) => String(s).replace(/\s+/g, " ").trim();
    const consumed = new Set();
    for (const entry of skippedLog) {
        const logged = normalize(entry.text);
        const head = logged.slice(0, 100);
        let match = null;
        for (let i = 0; i < policyCalls.length; i++) {
            if (consumed.has(i)) continue;
            const call = policyCalls[i];
            if (call.allowed || call.task !== entry.task) continue;
            if (normalize(call.sql).startsWith(head)) { match = { index: i, call }; break; }
        }
        if (!match) {
            // Exact match on the (untruncated) text, in case the statement
            // was shorter than the log limit.
            for (let i = 0; i < policyCalls.length; i++) {
                if (consumed.has(i)) continue;
                const call = policyCalls[i];
                if (call.allowed || call.task !== entry.task) continue;
                if (normalize(call.sql) === logged) { match = { index: i, call }; break; }
            }
        }
        if (match) consumed.add(match.index);
        skipped.push({
            task: entry.task,
            sql: match ? match.call.sql : logged,
            truncatedInLog: Boolean(match && normalize(match.call.sql) !== logged)
        });
    }

    const payload = {
        generatedAt: new Date().toISOString(),
        nodeEnv: "production",
        allowLegacySchemaMigrations: ALLOW_LEGACY,
        bootError: bootError,
        startupState: status ? status.state : null,
        startupTasks: status ? status.tasks : [],
        skippedCount: skipped.length,
        skipped: skipped,
        executed: executed,
        bootLog: bootLog.slice(-200)
    };
    process.stdout.write(JSON.stringify(payload, null, 2));
    process.exit(0);
}

finish();
