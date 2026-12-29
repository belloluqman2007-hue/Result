#!/usr/bin/env node
/* ==================================================================
   Backup verification gate
   ------------------------------------------------------------------
   The production policy blocks ALTER/backfill migrations for one
   reason: they must never run without a backup somebody has actually
   checked.  This tool makes that check mechanical.

   Two ways to satisfy the gate:

   1) Create and verify a logical backup with pg_dump (preferred)
        DATABASE_URL=postgres://... node scripts/verify-backup.js
      It dumps the database (custom format), then PROVES the dump is
      usable by listing its table-data entries with pg_restore, records a
      sha256 checksum, and writes backups/<db>-<timestamp>.manifest.json
      including the row counts of every school table at dump time.

   2) Attest a provider snapshot you created in the dashboard
        DATABASE_URL=... node scripts/verify-backup.js \
            --attest-provider "Aiven|Render snapshot: id=<snapshot-id>, taken 2026-12-29 09:30 UTC, restore tested"
      Use this when the runtime has no pg_dump binary.  It records who/what
      and refuses to call an unattested note a backup.

   Checking an existing backup (used by the migration script)
        node scripts/verify-backup.js --check-only [--max-age-hours 24]
      Exit 0 only when a manifest exists, the dump file is still there,
      its sha256 still matches, it contains table data, and it is younger
      than the allowed age.

   Exit codes: 0 verified, 1 not verified / error.

   Nothing in this file writes to the database: it only reads row counts
   for the manifest, and pg_dump opens a read-only snapshot.
================================================================== */
"use strict";

require("dotenv").config();
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { Client } = require("pg");

const BACKUP_DIR = process.env.AMS_BACKUP_DIR || path.resolve(__dirname, "..", "backups");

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

function arg(name, fallback) {
    const i = process.argv.indexOf(name);
    if (i === -1) return fallback;
    const value = process.argv[i + 1];
    return value && !value.startsWith("--") ? value : true;
}

const CHECK_ONLY = process.argv.includes("--check-only");
const ATTEST = arg("--attest-provider", null);
const MAX_AGE_HOURS = Number(arg("--max-age-hours", process.env.AMS_BACKUP_MAX_AGE_HOURS || 24));

function connectionConfig() {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRESQL_URL;
    const base = { application_name: "ams-backup-check", statement_timeout: 20000, connectionTimeoutMillis: 10000 };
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

function findBinary(name) {
    const candidates = [];
    if (process.env.PGBIN) candidates.push(path.join(process.env.PGBIN, name));
    const which = spawnSync("which", [name], { encoding: "utf8" });
    if (which.status === 0 && which.stdout.trim()) candidates.push(which.stdout.trim());
    ["/usr/lib/postgresql/16/bin", "/usr/lib/postgresql/15/bin", "/usr/lib/postgresql/14/bin",
     "/usr/local/bin", "/usr/bin", "/opt/homebrew/bin"].forEach((dir) => candidates.push(path.join(dir, name)));
    for (const candidate of candidates) {
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch (e) { /* keep looking */ }
    }
    return null;
}

// pg_dump must dump the SAME database the client just identified.  DATABASE_URL is
// the documented interface, but pg_dump only reads PG* variables / --dbname, so a
// URL-only invocation used to dump the default database (usually empty) and the
// gate then refused a "backup" that had none of the school's tables.
function pgEnvironment(baseEnv, database) {
    const env = Object.assign({}, baseEnv, { PGCONNECT_TIMEOUT: "15" });
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRESQL_URL;
    if (url) {
        try {
            const parsed = new URL(url);
            const socketHost = parsed.searchParams.get("host");
            if (socketHost) env.PGHOST = socketHost;
            else if (parsed.hostname) env.PGHOST = decodeURIComponent(parsed.hostname);
            if (parsed.port) env.PGPORT = parsed.port;
            if (parsed.username) env.PGUSER = decodeURIComponent(parsed.username);
            if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
            const sslmode = parsed.searchParams.get("sslmode");
            if (sslmode) env.PGSSLMODE = sslmode;
            else if (process.env.PGSSL === "false") env.PGSSLMODE = "disable";
        } catch (e) {
            console.error("Note: DATABASE_URL is not a standard URL (socket or legacy form); using PG* variables plus the database name from the live connection.");
        }
    } else if (process.env.PGSSL === "false") {
        env.PGSSLMODE = "disable";
    }
    env.PGDATABASE = database;
    return env;
}

function sha256(file) {
    const hash = crypto.createHash("sha256");
    hash.update(fs.readFileSync(file));
    return hash.digest("hex");
}

async function readFingerprint(client) {
    const counts = {};
    const tables = await client.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type='BASE TABLE'");
    const present = new Set(tables.rows.map((r) => r.table_name.toLowerCase()));
    for (const table of DATA_TABLES) {
        if (!present.has(table)) { counts[table] = null; continue; }
        const r = await client.query('SELECT count(*)::int AS c FROM "' + table + '"');
        counts[table] = r.rows[0].c;
    }
    return counts;
}

function latestManifest() {
    if (!fs.existsSync(BACKUP_DIR)) return null;
    const files = fs.readdirSync(BACKUP_DIR)
        .filter((f) => f.endsWith(".manifest.json"))
        .map((f) => path.join(BACKUP_DIR, f))
        .sort();
    return files.length ? files[files.length - 1] : null;
}

function checkOnly() {
    const manifestPath = latestManifest();
    if (!manifestPath) {
        console.error("BACKUP GATE FAILED: no backup manifest in " + BACKUP_DIR);
        console.error("Create one with:  node scripts/verify-backup.js");
        return 1;
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const problems = [];
    if (!manifest.verified) problems.push("manifest is not marked verified");
    const ageHours = (Date.now() - new Date(manifest.createdAt).getTime()) / 3600000;
    if (ageHours > MAX_AGE_HOURS) problems.push("backup is " + ageHours.toFixed(1) + "h old (limit " + MAX_AGE_HOURS + "h)");
    if (manifest.type === "logical-dump") {
        if (!manifest.file || !fs.existsSync(manifest.file)) problems.push("dump file is missing: " + manifest.file);
        else {
            const size = fs.statSync(manifest.file).size;
            if (size < 1024) problems.push("dump file is suspiciously small (" + size + " bytes)");
            if (manifest.sha256 && sha256(manifest.file) !== manifest.sha256) problems.push("dump checksum does not match");
            if (!manifest.tableDataEntries) problems.push("dump contains no table data entries");
        }
    } else if (manifest.type === "provider-snapshot") {
        if (!manifest.providerNote) problems.push("provider snapshot has no attestation text");
    } else {
        problems.push("unknown backup type: " + manifest.type);
    }

    if (problems.length) {
        console.error("BACKUP GATE FAILED (" + path.basename(manifestPath) + ")");
        problems.forEach((p) => console.error("  - " + p));
        return 1;
    }
    console.log("BACKUP GATE PASSED");
    console.log("  manifest : " + manifestPath);
    console.log("  type     : " + manifest.type);
    console.log("  created  : " + manifest.createdAt + " (" + ageHours.toFixed(1) + "h ago)");
    console.log("  database : " + manifest.database);
    if (manifest.file) console.log("  file     : " + manifest.file + "  (" + (manifest.bytes / 1024 / 1024).toFixed(2) + " MB, sha256 " + manifest.sha256.slice(0, 16) + "...)");
    if (manifest.tableDataEntries) console.log("  contents : " + manifest.tableDataEntries + " table-data entries, " + manifest.tables + " tables");
    return 0;
}

async function main() {
    if (CHECK_ONLY) return checkOnly();

    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const client = new Client(connectionConfig());
    await client.connect();
    let identity;
    let fingerprint;
    try {
        await client.query("SET default_transaction_read_only = on");
        const info = await client.query(
            "SELECT current_database() AS db, current_user AS usr, version() AS version, " +
            "pg_size_pretty(pg_database_size(current_database())) AS size");
        identity = info.rows[0];
        fingerprint = await readFingerprint(client);
    } finally {
        await client.end().catch(() => {});
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = identity.db + "-" + stamp;
    const manifestPath = path.join(BACKUP_DIR, base + ".manifest.json");
    const manifest = {
        createdAt: new Date().toISOString(),
        database: identity.db,
        user: identity.usr,
        serverVersion: String(identity.version).split(",")[0],
        databaseSize: identity.size,
        rowCounts: fingerprint,
        verified: false
    };

    if (ATTEST && ATTEST !== true) {
        manifest.type = "provider-snapshot";
        manifest.providerNote = String(ATTEST);
        manifest.verified = String(ATTEST).length >= 10;
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
        if (!manifest.verified) {
            console.error("Attestation text is too short to be useful. Describe the snapshot id, when it was taken and how the restore was confirmed.");
            return 1;
        }
        console.log("Recorded provider snapshot attestation: " + manifestPath);
        console.log("  " + manifest.providerNote);
        return 0;
    }

    const pgDump = findBinary("pg_dump");
    const pgRestore = findBinary("pg_restore");
    if (!pgDump || !pgRestore) {
        console.error("FATAL: pg_dump/pg_restore not found in this runtime, so no backup can be created here.");
        console.error("");
        console.error("Do ONE of these instead:");
        console.error("  1. Run this same script on a machine that has the PostgreSQL client tools,");
        console.error("     with DATABASE_URL pointing at production, then copy the manifest file back.");
        console.error("  2. Take a provider snapshot (Aiven 'Backups' -> create backup; Render -> snapshot)");
        console.error("     and record it with:");
        console.error('       node scripts/verify-backup.js --attest-provider "<provider> snapshot id=..., taken ..., restore tested how"');
        return 1;
    }

    const env = pgEnvironment(process.env, identity.db);
    const dumpFile = path.join(BACKUP_DIR, base + ".dump");
    const dumpArgs = ["--format=custom", "--no-owner", "--no-privileges", "--file", dumpFile, "--dbname", identity.db];
    console.log("Creating backup with " + pgDump + " ...");
    const dump = spawnSync(pgDump, dumpArgs, {
        env,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: Number(process.env.AMS_BACKUP_TIMEOUT_MS || 15 * 60 * 1000)
    });
    if (dump.status !== 0) {
        console.error("pg_dump failed (exit " + dump.status + ")");
        console.error((dump.stderr || "").slice(-2000));
        console.error("Backup NOT created. Do not run any schema migration.");
        return 1;
    }

    if (!fs.existsSync(dumpFile) || fs.statSync(dumpFile).size < 1024) {
        console.error("pg_dump produced no usable file.");
        return 1;
    }

    // Prove the archive is readable and actually holds the school's tables.
    const list = spawnSync(pgRestore, ["--list", dumpFile], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (list.status !== 0) {
        console.error("pg_restore could not read the dump - backup is NOT usable.");
        console.error((list.stderr || "").slice(-2000));
        return 1;
    }
    const archiveDb = (list.stdout.match(/;\s*dbname:\s*(\S+)/) || [])[1];
    if (archiveDb && archiveDb.toLowerCase() !== String(identity.db).toLowerCase()) {
        console.error("pg_dump archived database \"" + archiveDb + "\" but this script is pointed at \"" + identity.db + "\".");
        console.error("Backup NOT created. Do not run any schema migration.");
        return 1;
    }
    const tableDataEntries = (list.stdout.match(/TABLE DATA/g) || []).length;
    const tableCount = new Set((list.stdout.match(/TABLE DATA\s+\S+\s+(\S+)/g) || [])
        .map((line) => line.split(/\s+/).pop())).size;

    manifest.type = "logical-dump";
    manifest.file = dumpFile;
    manifest.bytes = fs.statSync(dumpFile).size;
    manifest.sha256 = sha256(dumpFile);
    manifest.tableDataEntries = tableDataEntries;
    manifest.tables = tableCount;
    manifest.pgDumpVersion = (spawnSync(pgDump, ["--version"], { encoding: "utf8" }).stdout || "").trim();
    // A dump of an empty or unrelated database must never satisfy the gate.
    manifest.coreTables = ["students", "users", "school_settings", "fee_payments"]
        .filter((t) => new RegExp("TABLE DATA[^\\n]*\\s" + t + "\\s").test(list.stdout));
    manifest.verified = tableDataEntries > 0 && manifest.coreTables.length >= 2;
    manifest.restoreCommand =
        "pg_restore --clean --if-exists --no-owner --no-privileges --dbname \"$DATABASE_URL\" " + path.basename(dumpFile);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    if (!manifest.verified) {
        console.error("The dump contains no table data - refusing to call it a backup.");
        return 1;
    }

    console.log("BACKUP VERIFIED");
    console.log("  file     : " + dumpFile);
    console.log("  size     : " + (manifest.bytes / 1024 / 1024).toFixed(2) + " MB");
    console.log("  sha256   : " + manifest.sha256);
    console.log("  contents : " + tableDataEntries + " table-data entries across " + tableCount + " tables");
    console.log("  manifest : " + manifestPath);
    console.log("  restore  : " + manifest.restoreCommand);
    return 0;
}

main().then((code) => process.exit(code || 0)).catch((err) => {
    console.error("backup check failed:", err && (err.stack || err.message) || err);
    process.exit(1);
});
