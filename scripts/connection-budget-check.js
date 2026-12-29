#!/usr/bin/env node
/* ==================================================================
   PostgreSQL connection budget check (read only)
   ------------------------------------------------------------------
   PostgreSQL error 53300 ("too many clients already") is a server-side
   refusal: the database has no free slots.  This script answers, with
   measurements instead of guesses:

     1. how many connections the provider actually allows
        (max_connections), and how many are in use right now, grouped by
        application/database so a second deployment of the same app is
        visible;
     2. whether the app's configured pool (DB_POOL_MAX, default 5) plus
        its background heartbeat fits inside that allowance;
     3. under real load: the peak number of backends the app opens, the
        peak pool queue, any 5xx or connection error, and whether the
        connections come back down after the 10s idle timeout.

   Usage
     DATABASE_URL=... node scripts/connection-budget-check.js
     DATABASE_URL=... node scripts/connection-budget-check.js --load --base http://127.0.0.1:3000 --requests 300

   Nothing here writes to the database.
================================================================== */
"use strict";

require("dotenv").config();
const http = require("http");
const https = require("https");
const { Client } = require("pg");

const args = process.argv.slice(2);
function arg(name, fallback) {
    const i = args.indexOf(name);
    if (i === -1) return fallback;
    const value = args[i + 1];
    return value && !value.startsWith("--") ? value : fallback;
}
const LOAD = args.includes("--load");
const BASE = String(arg("--base", "http://127.0.0.1:3000")).replace(/\/$/, "");
const REQUESTS = Number(arg("--requests", 200));
const CONCURRENCY = Number(arg("--concurrency", 40));
/* Default to a PUBLIC route that really queries the database, so the test
   exercises the pool instead of being rejected by requireLogin. */
const PATH_NAME = arg("--path", "/school-settings");

function connectionConfig(applicationName) {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRESQL_URL;
    const base = { application_name: applicationName, connectionTimeoutMillis: 10000, statement_timeout: 20000 };
    if (url) {
        const tlsOff = process.env.PGSSL === "false" || /sslmode=disable/i.test(url);
        return Object.assign({ connectionString: url, ssl: tlsOff ? false : { rejectUnauthorized: false } }, base);
    }
    const host = process.env.PGHOST || process.env.DB_HOST || "localhost";
    const local = ["localhost", "127.0.0.1", "::1"].includes(host) || host.startsWith("/");
    return Object.assign({
        host,
        port: Number(process.env.PGPORT || process.env.DB_PORT || 5432),
        user: process.env.PGUSER || process.env.DB_USER || "postgres",
        password: process.env.PGPASSWORD || process.env.DB_PASSWORD || process.env.POSTGRES_PASSWORD,
        database: process.env.PGDATABASE || process.env.DB_NAME,
        ssl: (process.env.PGSSL === "false" || local) ? false : { rejectUnauthorized: false }
    }, base);
}

function get(urlString, timeoutMs) {
    return new Promise((resolve) => {
        const url = new URL(urlString);
        const transport = url.protocol === "https:" ? https : http;
        const started = Date.now();
        const req = transport.request({
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (url.protocol === "https:" ? 443 : 80),
            path: url.pathname + url.search,
            method: "GET",
            headers: { "X-Forwarded-Proto": "https", Accept: "application/json" },
            timeout: timeoutMs
        }, (res) => {
            res.resume();
            res.on("end", () => resolve({ status: res.statusCode, ms: Date.now() - started }));
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", () => resolve({ status: 0, ms: Date.now() - started }));
        req.end();
    });
}

async function sample(client, state) {
    const r = await client.query(`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE state = 'active')::int AS active,
               count(*) FILTER (WHERE state = 'idle')::int AS idle,
               count(*) FILTER (WHERE wait_event_type = 'Client')::int AS waiting
        FROM pg_stat_activity WHERE datname = current_database()`);
    const row = r.rows[0];
    state.peakTotal = Math.max(state.peakTotal, row.total);
    state.peakActive = Math.max(state.peakActive, row.active);
    state.samples.push(row);
}

(async function main() {
    const client = new Client(connectionConfig("ams-connection-budget"));
    await client.connect();
    let exitCode = 0;
    try {
        await client.query("SET default_transaction_read_only = on");
        const settings = await client.query(`
            SELECT current_setting('max_connections')::int AS max_connections,
                   current_setting('superuser_reserved_connections')::int AS reserved,
                   current_database() AS db, current_user AS usr`);
        const s = settings.rows[0];
        const poolMax = Math.min(20, Math.max(1, Number(process.env.DB_POOL_MAX || process.env.PGPOOL_MAX || 5)));

        console.log("PostgreSQL connection budget");
        console.log("=".repeat(70));
        console.log("database            : " + s.db);
        console.log("max_connections     : " + s.max_connections);
        console.log("reserved for admin  : " + s.reserved);
        console.log("app pool maximum    : " + poolMax + "  (DB_POOL_MAX, hard cap 20 in db.js)");
        console.log("idle timeout        : " + (process.env.DB_IDLE_TIMEOUT_MS || 10000) + "ms");
        console.log("connect timeout     : " + (process.env.DB_CONNECT_TIMEOUT_MS || 5000) + "ms");

        const usage = await client.query(`
            SELECT datname, usename, application_name,
                   count(*)::int AS connections,
                   count(*) FILTER (WHERE state = 'idle')::int AS idle
            FROM pg_stat_activity
            WHERE pid <> pg_backend_pid()
            GROUP BY datname, usename, application_name
            ORDER BY connections DESC`);
        console.log("\ncurrent connections by application:");
        if (!usage.rows.length) console.log("  (none besides this check)");
        for (const row of usage.rows) {
            console.log("  " + String(row.connections).padStart(3) + "  " +
                (row.datname || "-") + " / " + (row.usename || "-") + " / " + (row.application_name || "(no name)") +
                "   idle=" + row.idle);
        }
        const distinctApps = new Set(usage.rows.map((r) => r.application_name || "(no name)"));
        if (distinctApps.size > 1) {
            console.log("\n  NOTE: more than one client type is connected. If the same application is");
            console.log("  deployed twice (for example Render AND Railway) against this database, both");
            console.log("  pools count against max_connections and must be budgeted together.");
        }

        const headroom = s.max_connections - s.reserved - poolMax;
        console.log("\nheadroom after this deployment's pool: " + headroom + " connection(s)");
        if (headroom < 2) {
            console.log("  WARNING: very little headroom. Lower DB_POOL_MAX or raise the plan.");
            exitCode = 2;
        } else {
            console.log("  The app cannot open more than " + poolMax + " connections plus one heartbeat,");
            console.log("  so a single instance cannot reach the server limit by itself.");
        }

        if (LOAD) {
            console.log("\nLoad test: " + REQUESTS + " requests, " + CONCURRENCY + " in flight against " + BASE);
            const state = { peakTotal: 0, peakActive: 0, samples: [] };
            const sampler = setInterval(() => { sample(client, state).catch(() => {}); }, 120);
            const statuses = new Map();
            let inflight = 0;
            let issued = 0;
            const started = Date.now();
            await new Promise((resolve) => {
                const pump = () => {
                    while (inflight < CONCURRENCY && issued < REQUESTS) {
                        issued++;
                        inflight++;
                        get(BASE + PATH_NAME, 30000).then((r) => {
                            statuses.set(r.status, (statuses.get(r.status) || 0) + 1);
                            inflight--;
                            if (issued >= REQUESTS && inflight === 0) resolve();
                            else pump();
                        });
                    }
                };
                pump();
            });
            clearInterval(sampler);
            const elapsed = Date.now() - started;

            await sample(client, state);
            console.log("  route               : " + PATH_NAME);
            console.log("  duration            : " + elapsed + "ms (" + Math.round(REQUESTS / (elapsed / 1000)) + " req/s)");
            console.log("  peak backends        : " + state.peakTotal);
            console.log("  peak active          : " + state.peakActive);
            console.log("  responses            : " + [...statuses.entries()].map(([k, v]) => k + " x" + v).join(", "));
            const failures = [...statuses.entries()].filter(([code]) => code !== 200);
            if (state.peakTotal > poolMax + 2) {
                console.log("  FAIL: the app opened more backends than its pool allows (" + state.peakTotal + " > " + poolMax + ")");
                exitCode = 2;
            } else {
                console.log("  OK: the app never exceeded its configured pool (" + poolMax + ").");
            }
            if (failures.length) {
                console.log("  WARNING: non-200 responses under load: " +
                    failures.map(([k, v]) => k + " x" + v).join(", ") + " (401 is expected without a session)");
            }

            console.log("\n  waiting for the idle timeout so released connections can close ...");
            await new Promise((resolve) => setTimeout(resolve, Number(process.env.DB_IDLE_TIMEOUT_MS || 10000) + 3000));
            const settled = await client.query(`
                SELECT count(*)::int AS c FROM pg_stat_activity
                WHERE datname = current_database() AND application_name <> 'ams-connection-budget'`);
            console.log("  backends after settle: " + settled.rows[0].c + " (0-1 expected once the pool idles)");
            if (settled.rows[0].c > poolMax + 2) {
                console.log("  FAIL: connections did not return to the pool allowance - possible leak.");
                exitCode = 2;
            }
        }

        console.log("\n" + "=".repeat(70));
        console.log(exitCode === 0 ? "VERDICT: the pool configuration fits the server's connection allowance."
            : "VERDICT: review the warnings above before increasing traffic.");
    } finally {
        await client.end().catch(() => {});
    }
    process.exit(exitCode);
})().catch((err) => {
    console.error("connection budget check failed:", err && (err.message || err));
    process.exit(1);
});
