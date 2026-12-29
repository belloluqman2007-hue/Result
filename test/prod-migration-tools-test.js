/* ==================================================================
   Tests for the production migration tooling
   ------------------------------------------------------------------
   No database is required.  These tests pin the facts the migration plan
   depends on, so the plan cannot silently rot as the app changes:

     1. booting server.js in production still skips exactly the same
        statements, and still reaches a ready state (nothing in the app
        depends on the legacy flag being on);
     2. every skipped statement is understood by the manifest parser;
     3. the set of columns that the skipped ALTERs add on top of the
        current CREATE TABLE DDL is exactly the reviewed 17;
     4. the statement reviewer refuses destructive SQL and accepts every
        statement the applier would run;
     5. the emitted SQL file contains no destructive or parameterised
        statement, and every ALTER is guarded with IF NOT EXISTS;
     6. the migration policy itself is unchanged: it still refuses ALTER,
        CREATE FUNCTION and backfills in production.

   Run:  node test/prod-migration-tools-test.js
================================================================== */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const { buildChecks, reviewStatement } = require(path.join(ROOT, "scripts", "lib", "migration-manifest"));
const { legacySchemaMigrationAllowed } = require(path.join(ROOT, "migration-policy"));

const EXPECTED_NOT_IN_CREATE_DDL = [
    "admission_enquiries.admitted_at",
    "admission_enquiries.admitted_student_id",
    "admission_enquiries.date_of_birth",
    "admission_enquiries.gender",
    "messages.duration",
    "messages.kind",
    "messages.message_type",
    "messages.thread",
    "messages.voice_data",
    "messages.voice_mime",
    "payment_submissions.evidence_data",
    "school_settings.current_term",
    "students.city",
    "students.country",
    "students.portal_password",
    "students.state",
    "subjects.is_active"
];

function capture() {
    const child = spawnSync(process.execPath, [path.join(ROOT, "scripts", "lib", "boot-capture.js")], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 120000,
        env: Object.assign({}, process.env, { NODE_ENV: "production" })
    });
    assert.strictEqual(child.status, 0, "boot capture must exit cleanly: " + (child.stderr || "").slice(-400));
    const parsed = JSON.parse(child.stdout);
    assert.strictEqual(parsed.bootError, null, "boot must not throw: " + parsed.bootError);
    return parsed;
}

function testBootCapture() {
    const cap = capture();
    assert.strictEqual(cap.skippedCount, 65, "the policy still skips 65 boot statements");
    assert.strictEqual(cap.startupState, "ready",
        "the app reaches a ready state without ALLOW_LEGACY_SCHEMA_MIGRATIONS");
    const tasks = [...new Set(cap.skipped.map((s) => s.task))];
    assert.strictEqual(tasks.length, 17, "the skipped statements belong to 17 boot tasks");
    assert.ok(tasks.includes("updated_at triggers"), "trigger task is captured");
    assert.ok(tasks.includes("attendance schema"), "attendance task is captured");
    // Full statements must be recovered, not the 120-character log excerpt.
    const functionStatement = cap.skipped.find((s) => /CREATE FUNCTION set_updated_at/.test(s.sql));
    assert.ok(functionStatement, "the trigger function statement is captured");
    assert.ok(/LANGUAGE plpgsql/.test(functionStatement.sql), "the full function text is captured, not the log excerpt");
    const trigger = cap.skipped.find((s) => /CREATE TRIGGER/.test(s.sql));
    assert.ok(/EXECUTE FUNCTION set_updated_at\(\)$/.test(trigger.sql.trim()),
        "the full trigger statement is captured, not the truncated log line");
    console.log("  boot capture: 65 statements, 17 tasks, full SQL recovered");
}

function testManifest() {
    const cap = capture();
    const { checks } = buildChecks(cap);
    assert.strictEqual(checks.length, 70, "70 auditable objects (the attendance placeholder expands to 6)");
    assert.strictEqual(checks.filter((c) => c.kind === "unclassified").length, 0, "nothing is unparsed");
    const ids = new Set(checks.map((c) => c.id));
    ["students.parent_name", "messages.message_type", "tahfeedh.updated_by", "subjects.is_active",
     "function:set_updated_at", "unique:attendance(student_id,att_date)", "data:fee_types"]
        .forEach((id) => assert.ok(ids.has(id), "manifest contains " + id));
    assert.strictEqual(checks.filter((c) => c.kind === "trigger").length, 13, "13 updated_at triggers");
    const notInCreate = checks.filter((c) => c.kind === "column" && !c.inCreateDdl).map((c) => c.id).sort();
    assert.deepStrictEqual(notInCreate, EXPECTED_NOT_IN_CREATE_DDL,
        "the columns that CREATE TABLE alone does not provide are the reviewed set");
    assert.strictEqual(checks.filter((c) => c.requirement === "UNREVIEWED").length, 0,
        "every object has a reviewed requirement level");
    console.log("  manifest: 70 objects, 13 triggers, 17 columns outside the CREATE DDL");
}

function testStatementReview() {
    const cap = capture();
    const { checks } = buildChecks(cap);
    for (const check of checks) {
        if (check.id === "data:push_keys") continue; // parameterised, never executed by the applier
        const problem = reviewStatement(check.statement);
        assert.strictEqual(problem, null, check.id + " must pass the additive reviewer: " + problem);
    }
    const mustRefuse = [
        "ALTER TABLE students DROP COLUMN parent_name",
        "DROP TABLE results",
        "TRUNCATE results",
        "DELETE FROM students",
        "UPDATE students SET class_name = 'x'",
        "ALTER TABLE students ALTER COLUMN status SET NOT NULL",
        "ALTER TABLE students ALTER COLUMN status TYPE TEXT",
        "CREATE TRIGGER trg AFTER DELETE ON students FOR EACH ROW EXECUTE FUNCTION x()",
        "GRANT ALL ON students TO public"
    ];
    for (const sql of mustRefuse) {
        assert.ok(reviewStatement(sql), "reviewer must refuse: " + sql);
    }
    console.log("  statement reviewer: accepts " + (checks.length - 1) + " additive statements, refuses 9 destructive forms");
}

function testEmittedSql() {
    const emit = spawnSync(process.execPath, [path.join(ROOT, "scripts", "emit-migration-sql.js")], {
        cwd: ROOT, encoding: "utf8", timeout: 120000
    });
    assert.strictEqual(emit.status, 0, "emitter must succeed: " + (emit.stderr || "").slice(-400));
    const sqlPath = path.join(ROOT, "sql", "prod-additive-schema.sql");
    const sql = fs.readFileSync(sqlPath, "utf8");

    const statements = sql.split("\n").filter((line) => /^(ALTER TABLE|CREATE |INSERT INTO|DO )/.test(line));
    assert.ok(statements.length > 60, "the file contains the full statement set (" + statements.length + ")");
    assert.ok(!/\bDROP\s+(TABLE|COLUMN|CONSTRAINT)/i.test(sql), "no DROP statement");
    assert.ok(!/^\s*TRUNCATE\b/im.test(sql), "no TRUNCATE statement");
    assert.ok(!/^\s*DELETE\s+FROM\b/im.test(sql), "no DELETE statement");
    assert.ok(!/;\s*\n\s*UPDATE\s+\w+\s+SET\b/im.test(sql), "no standalone UPDATE statement");
    assert.ok(!/\?\s*[,)]/.test(sql), "no parameterised placeholders (the VAPID insert is documented, not emitted)");
    assert.ok(!/SET\s+NOT\s+NULL/i.test(sql), "never tightens a column to NOT NULL");
    const alters = sql.split("\n").filter((line) => /^ALTER TABLE .* ADD COLUMN/.test(line));
    assert.ok(alters.length > 40, "expected the column statements (" + alters.length + ")");
    for (const line of alters) {
        assert.ok(/ADD COLUMN IF NOT EXISTS/.test(line), "every ADD COLUMN is guarded: " + line);
    }
    assert.ok(/DO \$ams\$ BEGIN/.test(sql), "function/trigger creation is guarded by existence checks");
    // keep the committed copy in sync with the generator
    const dated = path.join(ROOT, "sql", "prod-additive-schema-2026-12-29.sql");
    if (fs.existsSync(dated)) {
        const committed = fs.readFileSync(dated, "utf8");
        const strip = (text) => text.split("\n").filter((l) => !l.startsWith("--")).join("\n").trim();
        assert.strictEqual(strip(committed), strip(sql),
            "sql/prod-additive-schema-2026-12-29.sql is stale - rerun node scripts/emit-migration-sql.js");
    }
    console.log("  emitted SQL: " + statements.length + " statements, all additive and idempotent");
}

// The operator scripts are small CLIs, so a missing helper only shows up when
// they run.  These checks exercise the failure paths: they must fail with a
// database/report error - never with "X is not defined" or a silent success.
function testOperatorScriptsFailSafely() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ams-backup-gate-"));
    const unreachable = Object.assign({}, process.env, {
        DATABASE_URL: "postgres://nobody@127.0.0.1:1/ams_none",
        PGSSL: "false",
        AMS_APPLY_TIMEOUT_MS: "60000"
    });
    delete unreachable.PGHOST; delete unreachable.PGDATABASE; delete unreachable.DB_NAME;

    const gate = spawnSync(process.execPath, [path.join(ROOT, "scripts", "verify-backup.js"), "--check-only"], {
        cwd: ROOT, encoding: "utf8", timeout: 60000,
        env: Object.assign({}, process.env, { AMS_BACKUP_DIR: tmp })
    });
    assert.strictEqual(gate.status, 1, "an empty backup directory must fail the gate");
    assert.ok(/BACKUP GATE FAILED/.test(gate.stderr), "the gate explains itself: " + gate.stderr);

    const applyDryRun = spawnSync(process.execPath, [path.join(ROOT, "scripts", "apply-prod-migrations.js")], {
        cwd: ROOT, encoding: "utf8", timeout: 120000, env: unreachable
    });
    const output = (applyDryRun.stdout || "") + (applyDryRun.stderr || "");
    assert.notStrictEqual(applyDryRun.status, 0, "an unreachable database must not report success");
    assert.ok(!/is not defined/.test(output), "the applier must not crash on a missing helper: " + output.slice(-400));
    assert.ok(/audit did not produce a JSON report|ECONNREFUSED|could not connect/i.test(output),
        "the applier explains that the audit could not run: " + output.slice(-400));

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log("  operator scripts: backup gate refuses an empty directory, applier fails loudly (no missing helpers)");
}

function testPolicyUnchanged() {
    const production = { NODE_ENV: "production" };
    assert.strictEqual(legacySchemaMigrationAllowed("ALTER TABLE students ADD COLUMN x INT", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("INSERT INTO fee_types (name) VALUES ('x')", production), false);
    assert.strictEqual(legacySchemaMigrationAllowed("CREATE TABLE IF NOT EXISTS t (id INT)", production), true);
    assert.strictEqual(legacySchemaMigrationAllowed("CREATE INDEX IF NOT EXISTS i ON t (id)", production), true);
    assert.strictEqual(legacySchemaMigrationAllowed("ALTER TABLE t ADD COLUMN x INT", { NODE_ENV: "production", ALLOW_LEGACY_SCHEMA_MIGRATIONS: "true" }), true);
    console.log("  migration policy: unchanged (ALTER/INSERT/function still require the explicit opt-in)");
}

console.log("prod migration tooling tests");
try {
    testBootCapture();
    testManifest();
    testStatementReview();
    testEmittedSql();
    testPolicyUnchanged();
    testOperatorScriptsFailSafely();
    console.log("prod migration tooling tests: all groups passed");
} catch (err) {
    console.error("FAILED:", err && (err.stack || err.message));
    process.exit(1);
}
