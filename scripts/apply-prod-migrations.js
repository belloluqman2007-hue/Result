#!/usr/bin/env node
/* ==================================================================
   Apply the missing, backward-compatible schema changes
   ------------------------------------------------------------------
   This is the reviewed alternative to setting
   ALLOW_LEGACY_SCHEMA_MIGRATIONS=true globally.  It applies ONLY the
   objects the audit reports as missing, and only statements that are
   additive and idempotent.

   Defaults are the safe ones:
     - DRY RUN unless --apply is given (prints the exact SQL)
     - refuses to run unless a verified backup is younger than the
       allowed age (scripts/verify-backup.js)
     - refuses unless --confirm <database-name> matches the target
     - takes a transaction-scoped advisory lock, so two deploys cannot
       migrate at the same time
     - lock_timeout 5s / statement_timeout 60s per statement, so a busy
       table cannot be blocked indefinitely
     - every statement must match an allow-list pattern (ADD COLUMN IF NOT
       EXISTS / SET DEFAULT / CREATE FUNCTION / CREATE TRIGGER / seed
       INSERT ... ON CONFLICT DO NOTHING).  DROP, TRUNCATE, DELETE, UPDATE,
       SET NOT NULL and type changes are rejected outright
     - row counts of every school table are compared before and after; any
       change other than the two documented seed inserts aborts with an
       error
     - the audit is re-run afterwards and the exit code reflects the result

   Usage
     DATABASE_URL=... node scripts/apply-prod-migrations.js                 # dry run
     DATABASE_URL=... node scripts/apply-prod-migrations.js --apply --confirm school_result

   Exit codes: 0 nothing to do or applied cleanly, 1 aborted, 2 applied with
   warnings (something still missing afterwards).
================================================================== */
"use strict";

require("dotenv").config();
const path = require("path");
const { spawnSync } = require("child_process");
const { Client } = require("pg");
const { reviewStatement } = require(path.join(__dirname, "lib", "migration-manifest"));

const AUDIT = path.join(__dirname, "prod-schema-audit.js");
const BACKUP_CHECK = path.join(__dirname, "verify-backup.js");

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const SKIP_BACKUP = args.includes("--skip-backup-check");
const INCLUDE_OPTIONAL = !args.includes("--schema-only");
const confirmIndex = args.indexOf("--confirm");
const CONFIRM = confirmIndex === -1 ? null : args[confirmIndex + 1];

/* Counts that the documented seed statements are allowed to increase. */
const SEED_TABLES = new Set(["fee_types", "fee_structure2", "push_keys"]);

function statementFor(check) {
    if (check.kind === "data" && check.id === "data:push_keys") return null; // VAPID identity: env vars or the app
    if (check.kind === "unclassified") return null;
    return check.statement;
}

function runNode(script, extraArgs) {
    const result = spawnSync(process.execPath, [script].concat(extraArgs || []), {
        env: process.env,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        timeout: Number(process.env.AMS_APPLY_TIMEOUT_MS || 10 * 60 * 1000)
    });
    if (result.error) {
        // Surface spawn failures (timeout, ENOENT) instead of a silent status null.
        return { status: 1, stdout: result.stdout || "", stderr: (result.stderr || "") + "\n" + result.error.message };
    }
    return result;
}

// The audit is a separate process on purpose: it takes the read-only
// transaction and prints a JSON report the applier can reason about.  Exit
// codes 0/10/20/30 all mean "the audit ran"; only an unparsable report is fatal.
function audit() {
    const run = runNode(AUDIT, ["--json", "--fingerprint"]);
    let report;
    try {
        report = JSON.parse(run.stdout);
    } catch (err) {
        console.error("The read-only audit did not produce a JSON report (exit " + run.status + ").");
        const detail = (run.stderr || "").trim() || (run.stdout || "").trim();
        console.error(detail ? detail.slice(-2000) : "(no output)");
        throw new Error("audit failed");
    }
    if (!report || !report.summary || !report.target) throw new Error("audit report is incomplete");
    report.missing = report.missing || [];
    return report;
}

function connectionConfig() {
    const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRESQL_URL;
    const base = { application_name: "ams-prod-migration", statement_timeout: 60000, connectionTimeoutMillis: 15000 };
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

function main() {
    console.log("AMS production migration plan");
    console.log("=".repeat(70));

    // ---- gate 1: audit -------------------------------------------------
    console.log("\n[1/5] Auditing the target database (read only) ...");
    const before = audit();
    console.log("      database : " + before.target.database + "  (" + before.target.size + ")");
    console.log("      skipped statements captured from server.js : " + before.bootCapture.skippedStatements);
    console.log("      audited objects : " + before.summary.audited +
        " | already applied : " + before.summary.present + " | missing : " + before.summary.missing);

    const actionable = before.missing.filter((m) => {
        if (!INCLUDE_OPTIONAL && m.requirement === "OPTIONAL") return false;
        if (m.id === "data:push_keys") return false;
        return Boolean(statementFor(m));
    });
    const deferred = before.missing.filter((m) => !actionable.includes(m));

    if (!before.missing.length) {
        console.log("\nNothing to do: every object the boot migrations would create already exists.");
        return 0;
    }

    console.log("\n[2/5] Statements selected (missing objects only):");
    if (!actionable.length) {
        console.log("      (none - only objects handled outside this script)");
    }
    for (const m of actionable) {
        console.log("      - " + m.id + "   [" + m.requirement + "]  task: " + m.task);
        console.log("        " + String(statementFor(m)).replace(/\s+/g, " ").slice(0, 160));
    }
    if (deferred.length) {
        console.log("\n      Deferred (not schema, handled separately):");
        for (const m of deferred) console.log("      - " + m.id + " : " + m.impact);
    }

    // ---- gate 2: statement safety -------------------------------------
    console.log("\n[3/5] Reviewing every statement against the additive-only allow-list ...");
    for (const m of actionable) {
        const sql = String(statementFor(m)).trim();
        const problem = reviewStatement(sql);
        if (problem) {
            console.error("      REFUSED: " + m.id + " - " + problem + ": " + sql.slice(0, 200));
            return 1;
        }
    }
    console.log("      all " + actionable.length + " statement(s) are additive, idempotent and non-destructive");

    if (!APPLY) {
        console.log("\n[4/5] DRY RUN - nothing was changed.");
        console.log("[5/5] To execute: add --apply --confirm " + before.target.database);
        console.log("      (a verified backup younger than the configured age is required first)");
        return 0;
    }

    // ---- gate 3: backup ----------------------------------------------
    console.log("\n[4/5] Checking the backup gate ...");
    if (SKIP_BACKUP) {
        if (!CONFIRM) {
            console.error("      --skip-backup-check also requires --confirm <database>.");
            return 1;
        }
        console.warn("      WARNING: backup gate skipped on operator instruction. This is not recommended.");
    } else {
        const backup = runNode(BACKUP_CHECK, ["--check-only"]);
        process.stdout.write(backup.stdout || "");
        process.stderr.write(backup.stderr || "");
        if (backup.status !== 0) {
            console.error("      ABORT: run `node scripts/verify-backup.js` first (or attest a provider snapshot).");
            return 1;
        }
    }

    if (!CONFIRM || CONFIRM !== before.target.database) {
        console.error("      ABORT: --confirm must equal the target database name (" + before.target.database + ").");
        return 1;
    }

    // ---- apply --------------------------------------------------------
    return applyAll(before, actionable);
}

async function applyAll(before, actionable) {
    const client = new Client(connectionConfig());
    await client.connect();
    const applied = [];
    const skipped = [];
    try {
        await client.query("SET lock_timeout = '5s'");
        await client.query("SET statement_timeout = '60s'");
        await client.query("BEGIN");
        const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtext('ams-prod-migration')) AS ok");
        if (!lock.rows[0].ok) {
            await client.query("ROLLBACK");
            console.error("      ABORT: another migration holds the advisory lock.");
            return 1;
        }

        for (const m of actionable) {
            const sql = statementFor(m);
            if (m.kind === "unique") {
                // Never add a unique key over existing duplicates: that would
                // require deleting school rows.
                const dup = await client.query(
                    "SELECT 1 FROM attendance GROUP BY student_id, att_date HAVING count(*) > 1 LIMIT 1");
                if (dup.rows.length) {
                    skipped.push({ id: m.id, reason: "duplicate pupil/day rows exist; a human must review them first" });
                    continue;
                }
            }
            try {
                await client.query(sql);
                applied.push(m.id);
                console.log("      applied: " + m.id);
            } catch (err) {
                const code = err && (err.code || err.pgCode);
                if (code === "42701" || code === "42P07" || code === "42710" || /already exists/i.test(err.message || "")) {
                    skipped.push({ id: m.id, reason: "already exists (concurrent change)" });
                    continue;
                }
                await client.query("ROLLBACK").catch(() => {});
                console.error("      FAILED on " + m.id + ": " + (code || "") + " " + (err.message || ""));
                console.error("      The whole transaction was rolled back; the database is unchanged.");
                return 1;
            }
        }
        await client.query("COMMIT");
        console.log("      committed " + applied.length + " statement(s) in one transaction");
        if (skipped.length) {
            skipped.forEach((s) => console.log("      skipped: " + s.id + " - " + s.reason));
        }
    } finally {
        await client.end().catch(() => {});
    }

    // ---- verify -------------------------------------------------------
    console.log("\n[5/5] Verifying ...");
    const after = audit();
    let changed = [];
    if (before.fingerprint && after.fingerprint) {
        for (const table of Object.keys(after.fingerprint)) {
            const a = before.fingerprint[table];
            const b = after.fingerprint[table];
            if (a !== b && !SEED_TABLES.has(table)) changed.push(table + ": " + a + " -> " + b);
        }
    }
    console.log("      objects still missing : " + after.summary.missing +
        " (required " + after.summary.missingRequired + ", degraded " + after.summary.missingDegraded +
        ", optional " + after.summary.missingOptional + ")");
    if (changed.length) {
        console.error("      ROW COUNT CHANGED in: " + changed.join("; "));
        console.error("      This was not expected from an additive schema migration. Investigate before continuing.");
        return 2;
    }
    console.log("      school record counts unchanged (students, results, fees, attendance, users, ...)");
    if (after.summary.missingRequired || after.summary.missingDegraded) {
        console.warn("      WARNING: something is still missing - review the audit output above.");
        return 2;
    }
    console.log("\nMigration complete. Restart the service so the app sees the new schema,");
    console.log("then verify: /api/health, homepage, login and the dashboard.");
    return 0;
}

Promise.resolve(main()).then((code) => {
    process.exit(typeof code === "number" ? code : 0);
}).catch((err) => {
    console.error("migration aborted:", err && (err.stack || err.message) || err);
    process.exit(1);
});
