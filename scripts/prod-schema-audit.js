#!/usr/bin/env node
/* ==================================================================
   Production schema audit (READ ONLY)
   ------------------------------------------------------------------
   Answers, against the real production database, exactly the question
   the Render logs raise:

     "Which of the migrations that boot skipped are already applied,
      and which objects are genuinely missing?"

   It never writes: the session is opened read-only
   (default_transaction_read_only=on) with a short statement timeout, and
   every statement below is a catalog SELECT.

   Usage
     DATABASE_URL=postgres://... node scripts/prod-schema-audit.js
     DATABASE_URL=... node scripts/prod-schema-audit.js --json > audit.json
     DATABASE_URL=... node scripts/prod-schema-audit.js --fingerprint

   Options
     --json          machine-readable report on stdout (logs go to stderr)
     --fingerprint   include per-table row counts (used by the apply script
                     to prove no school record changed)
     --require-all   treat DEGRADED objects as required (exit 20 if missing)

   Exit codes
     0   nothing missing
     10  only OPTIONAL objects missing (updated_at triggers, seed rows)
     20  DEGRADED objects missing (a guarded feature is unavailable)
     30  REQUIRED objects missing (an unguarded route would fail)
     1   could not run (connection/config error)

   The list of skipped statements is NOT hard-coded here: it is captured
   from the real server.js (scripts/lib/boot-capture.js) so it always
   matches the code that Render is running.
================================================================== */
"use strict";

require("dotenv").config();
const path = require("path");
const { spawnSync } = require("child_process");
const { Client } = require("pg");
const { buildChecks } = require(path.join(__dirname, "lib", "migration-manifest"));

const args = process.argv.slice(2);
const JSON_OUT = args.includes("--json");
const FINGERPRINT = args.includes("--fingerprint");
const REQUIRE_ALL = args.includes("--require-all");

/* School data tables whose row counts must not change. */
const DATA_TABLES = [
    "users", "students", "results", "classes", "subjects", "exams",
    "signatures", "class_teacher_signatures", "fee_structure", "fee_structure2",
    "fee_payments", "payment_submissions", "attendance", "staff_attendance",
    "messages", "announcements", "school_events", "admission_enquiries",
    "student_health", "tahfeedh", "term_remarks", "fee_types", "expenses",
    "payroll", "staff", "library_books", "library_loans", "transport_routes",
    "transport_assignments", "leave_requests", "broadcasts", "clinic_visits",
    "vaccinations", "school_gallery", "appointments", "quizzes", "quiz_attempts",
    "lesson_plans", "discipline", "homework", "calendars", "result_publish",
    "school_settings", "portal_family_links", "staff_evaluations", "bank_accounts",
    "school_file_store", "sessions", "ai_config", "push_keys", "push_subscriptions"
];

function log() {
    if (JSON_OUT) return;
    console.log.apply(console, arguments);
}

function connectionConfig() {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRESQL_URL;
    const base = {
        application_name: "ams-schema-audit",
        statement_timeout: 20000,
        connectionTimeoutMillis: 10000,
        max: 1
    };
    if (url) {
        const tlsOff = process.env.PGSSL === "false" || /sslmode=disable/i.test(url);
        return Object.assign({ connectionString: url, ssl: tlsOff ? false : { rejectUnauthorized: false } }, base);
    }
    const host = process.env.PGHOST || process.env.DB_HOST || "localhost";
    const local = ["localhost", "127.0.0.1", "::1"].includes(host) || host.startsWith("/");
    const ssl = (process.env.PGSSL === "false" || local) ? false : { rejectUnauthorized: false };
    return Object.assign({
        host,
        port: Number(process.env.PGPORT || process.env.DB_PORT || 5432),
        user: process.env.PGUSER || process.env.DB_USER || "postgres",
        password: process.env.PGPASSWORD || process.env.DB_PASSWORD || process.env.POSTGRES_PASSWORD,
        database: process.env.PGDATABASE || process.env.DB_NAME,
        ssl
    }, base);
}

/* ---------------- capture the skipped statements ---------------- */
function captureSkipped() {
    const child = spawnSync(process.execPath, [path.join(__dirname, "lib", "boot-capture.js")], {
        cwd: path.resolve(__dirname, ".."),
        encoding: "utf8",
        timeout: 120000,
        env: Object.assign({}, process.env, { NODE_ENV: "production" })
    });
    if (child.status !== 0 || !child.stdout) {
        throw new Error("boot capture failed: " + (child.stderr || "").slice(-500));
    }
    const parsed = JSON.parse(child.stdout);
    if (parsed.bootError) throw new Error("boot capture reported: " + String(parsed.bootError).slice(0, 400));
    return parsed;
}

/* ---------------- catalog reads (all SELECT) ---------------- */
async function readCatalog(client) {
    const columns = await client.query(`
        SELECT c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
        WHERE c.table_schema = current_schema()`);
    const tables = await client.query(`
        SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`);
    const functions = await client.query(`
        SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = current_schema()`);
    const triggers = await client.query(`
        SELECT t.tgname, c.relname AS table_name
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND n.nspname = current_schema()`);
    const indexes = await client.query(`
        SELECT i.relname AS index_name, t.relname AS table_name, ix.indisunique AS is_unique,
               (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                  FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
                  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum) AS columns
        FROM pg_index ix
        JOIN pg_class i ON i.oid = ix.indexrelid
        JOIN pg_class t ON t.oid = ix.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = current_schema()`);

    const columnSet = new Map();   // "table.col" -> row
    for (const r of columns.rows) columnSet.set(r.table_name.toLowerCase() + "." + r.column_name.toLowerCase(), r);
    const tableSet = new Set(tables.rows.map((r) => r.table_name.toLowerCase()));
    const functionSet = new Set(functions.rows.map((r) => r.proname.toLowerCase()));
    const triggerSet = new Map();
    for (const r of triggers.rows) triggerSet.set(r.table_name.toLowerCase() + "." + r.tgname.toLowerCase(), r);
    return { columnSet, tableSet, functionSet, triggerSet, indexes: indexes.rows };
}

async function probeDataCheck(client, check, catalog) {
    if (check.id === "data:fee_types") {
        if (!catalog.tableSet.has("fee_types")) return { present: false, detail: "fee_types table missing" };
        const r = await client.query(
            "SELECT count(*)::int AS c FROM fee_types WHERE name IN ('School Fee','Developmental Fee','Exam Fee')");
        return { present: r.rows[0].c >= 3, detail: r.rows[0].c + "/3 default fee types present" };
    }
    if (check.id === "data:fee_structure2") {
        if (!catalog.tableSet.has("fee_structure") || !catalog.tableSet.has("fee_structure2")) {
            return { present: false, detail: "fee_structure/fee_structure2 missing" };
        }
        const r = await client.query(`
            SELECT (SELECT count(*)::int FROM fee_structure) AS v1,
                   (SELECT count(*)::int FROM fee_structure2) AS v2`);
        const { v1, v2 } = r.rows[0];
        if (v1 === 0) return { present: true, detail: "v1 fee_structure empty - nothing to copy" };
        return { present: v2 > 0, detail: "fee_structure=" + v1 + " rows, fee_structure2=" + v2 + " rows" };
    }
    if (check.id === "data:push_keys") {
        if (!catalog.tableSet.has("push_keys")) return { present: false, detail: "push_keys table missing" };
        const r = await client.query("SELECT count(*)::int AS c FROM push_keys WHERE id = 1");
        const envKeys = Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
        return {
            present: r.rows[0].c > 0 || envKeys,
            detail: r.rows[0].c > 0
                ? "VAPID identity stored in the database"
                : (envKeys ? "VAPID identity supplied by environment variables" : "no VAPID identity (web push disabled)")
        };
    }
    return { present: false, detail: "unknown data check" };
}

/* ---------------- main ---------------- */
async function main() {
    const capture = captureSkipped();
    const { checks } = buildChecks(capture);

    const client = new Client(connectionConfig());
    await client.connect();
    let report;
    try {
        // Belt and braces: this session cannot write.
        await client.query("SET default_transaction_read_only = on");
        await client.query("SET statement_timeout = '20s'");
        await client.query("SET lock_timeout = '5s'");
        await client.query("SET idle_in_transaction_session_timeout = '30s'");

        const catalog = await readCatalog(client);
        const serverInfo = await client.query(
            "SELECT current_database() AS db, current_user AS usr, version() AS version, " +
            "pg_size_pretty(pg_database_size(current_database())) AS size");
        const limits = await client.query(`
            SELECT current_setting('max_connections')::int AS max_connections,
                   (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS this_db,
                   (SELECT count(*)::int FROM pg_stat_activity) AS all_dbs`);

        const results = [];
        for (const check of checks) {
            let present = false;
            let detail = "";
            if (check.kind === "column") {
                const row = catalog.columnSet.get(String(check.id).toLowerCase());
                present = Boolean(row);
                detail = row ? (row.data_type + (row.is_nullable === "YES" ? " NULL" : " NOT NULL")) : "column absent";
            } else if (check.kind === "column_default") {
                const key = (check.table + "." + check.name).toLowerCase();
                const row = catalog.columnSet.get(key);
                const expected = /SET\s+DEFAULT\s+'([^']*)'/i.exec(check.statement);
                present = Boolean(row) && (!expected || String(row.column_default || "").includes("'" + expected[1] + "'"));
                detail = !row ? "column absent" : ("default " + String(row.column_default || "none"));
            } else if (check.kind === "function") {
                present = catalog.functionSet.has(check.name.toLowerCase());
                detail = present ? "function exists" : "function absent";
            } else if (check.kind === "trigger") {
                present = catalog.triggerSet.has((check.table + "." + check.name).toLowerCase());
                detail = present ? "trigger exists" : "trigger absent";
            } else if (check.kind === "unique") {
                const wanted = check.columns.join(",").toLowerCase();
                const found = catalog.indexes.find((i) =>
                    i.is_unique && String(i.table_name).toLowerCase() === check.table &&
                    String(i.columns || "").replace(/\s+/g, "").toLowerCase() === wanted);
                present = Boolean(found);
                detail = present ? ("unique index " + found.index_name) : "no unique index on " + wanted;
            } else if (check.kind === "data") {
                const probe = await probeDataCheck(client, check, catalog);
                present = probe.present;
                detail = probe.detail;
            } else {
                detail = "unclassified statement - review manually";
            }
            results.push(Object.assign({}, check, { present, detail }));
        }

        let fingerprint = null;
        if (FINGERPRINT) {
            fingerprint = {};
            for (const table of DATA_TABLES) {
                if (!catalog.tableSet.has(table)) { fingerprint[table] = null; continue; }
                const r = await client.query('SELECT count(*)::int AS c FROM "' + table + '"');
                fingerprint[table] = r.rows[0].c;
            }
        }

        const missing = results.filter((r) => !r.present);
        const byRequirement = (level) => missing.filter((r) => r.requirement === level);
        const missingRequired = byRequirement("REQUIRED").concat(byRequirement("UNREVIEWED"));
        const missingDegraded = byRequirement("DEGRADED");
        const missingOptional = byRequirement("OPTIONAL");
        let exitCode = 0;
        if (missingRequired.length) exitCode = 30;
        else if (missingDegraded.length && REQUIRE_ALL) exitCode = 20;
        else if (missingDegraded.length) exitCode = 20;
        else if (missingOptional.length) exitCode = 10;

        report = {
            generatedAt: new Date().toISOString(),
            target: {
                database: serverInfo.rows[0].db,
                user: serverInfo.rows[0].usr,
                version: String(serverInfo.rows[0].version).split(",")[0],
                size: serverInfo.rows[0].size
            },
            connections: limits.rows[0],
            bootCapture: {
                startupState: capture.startupState,
                skippedStatements: capture.skippedCount,
                tasks: [...new Set((capture.skipped || []).map((s) => s.task))]
            },
            summary: {
                audited: results.length,
                present: results.length - missing.length,
                missing: missing.length,
                missingRequired: missingRequired.length,
                missingDegraded: missingDegraded.length,
                missingOptional: missingOptional.length
            },
            missing: missing.map((m) => ({
                id: m.id, requirement: m.requirement, kind: m.kind, task: m.task,
                statement: m.statement, detail: m.detail, impact: m.impact, evidence: m.evidence
            })),
            results,
            fingerprint,
            exitCode
        };
    } finally {
        await client.end().catch(() => {});
    }

    if (JSON_OUT) {
        process.stdout.write(JSON.stringify(report, null, 2));
    } else {
        printReport(report);
    }
    process.exit(report.exitCode);
}

function printReport(report) {
    const line = "-".repeat(78);
    console.log("\nAMS production schema audit (read only)");
    console.log(line);
    console.log("database : " + report.target.database + "  (" + report.target.size + ")");
    console.log("server   : " + report.target.version);
    console.log("user     : " + report.target.user);
    console.log("connections: " + report.connections.this_db + " in this database, " +
        report.connections.all_dbs + " on the server, max_connections=" + report.connections.max_connections);
    console.log("");
    console.log("boot capture: " + report.bootCapture.skippedStatements + " statements are skipped in production across " +
        report.bootCapture.tasks.length + " boot tasks");
    report.bootCapture.tasks.forEach((t) => console.log("   - " + t));
    console.log("");
    console.log("objects audited : " + report.summary.audited);
    console.log("already applied : " + report.summary.present);
    console.log("missing         : " + report.summary.missing +
        "  (required " + report.summary.missingRequired +
        ", degraded " + report.summary.missingDegraded +
        ", optional " + report.summary.missingOptional + ")");
    console.log(line);

    const groups = [
        ["MISSING - REQUIRED (an unguarded route fails)", report.results.filter((r) => !r.present && (r.requirement === "REQUIRED" || r.requirement === "UNREVIEWED"))],
        ["MISSING - DEGRADED (guarded fallback, feature unavailable)", report.results.filter((r) => !r.present && r.requirement === "DEGRADED")],
        ["MISSING - OPTIONAL", report.results.filter((r) => !r.present && r.requirement === "OPTIONAL")]
    ];
    for (const [title, list] of groups) {
        console.log("\n" + title + ": " + list.length);
        for (const r of list) {
            console.log("  " + r.id + "   [" + r.task + "]");
            console.log("      status: " + r.detail);
            console.log("      impact: " + r.impact);
        }
    }

    const applied = report.results.filter((r) => r.present);
    console.log("\nALREADY APPLIED: " + applied.length);
    const byTask = new Map();
    for (const r of applied) {
        const list = byTask.get(r.task) || [];
        list.push(r.id);
        byTask.set(r.task, list);
    }
    for (const [task, ids] of byTask) {
        console.log("  [" + task + "] " + ids.length + " object(s): " + ids.join(", "));
    }

    if (report.fingerprint) {
        console.log("\nROW COUNTS (fingerprint)");
        for (const [table, count] of Object.entries(report.fingerprint)) {
            console.log("  " + table + ": " + (count === null ? "(table absent)" : count));
        }
    }

    console.log("\n" + line);
    const verdict = {
        0: "Every skipped migration is already applied. No schema change is needed.",
        10: "Only optional objects (updated_at triggers / seed rows) are missing.",
        20: "Some guarded features are unavailable because their columns are missing.",
        30: "REQUIRED schema objects are missing - applying the additive migration is necessary."
    }[report.exitCode] || "Review the report.";
    console.log("VERDICT: " + verdict);
    console.log("Next step: node scripts/verify-backup.js   (before any schema change)");
    console.log(line + "\n");
}

main().catch((err) => {
    console.error("audit failed:", err && (err.stack || err.message) || err);
    process.exit(1);
});
