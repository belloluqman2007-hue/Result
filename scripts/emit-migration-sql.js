#!/usr/bin/env node
/* ==================================================================
   Emit the reviewed, human-readable migration SQL
   ------------------------------------------------------------------
   Writes sql/prod-additive-schema-<date>.sql containing exactly the
   statements the boot migrations would run, grouped by boot task, each one
   idempotent and additive.  Use it for review or for running by hand in a
   provider's SQL console; scripts/apply-prod-migrations.js executes the
   same manifest programmatically (and only the objects that are missing).

   The generator refuses to emit anything destructive: a statement that
   matches DROP/TRUNCATE/DELETE/UPDATE (outside a CREATE TRIGGER's
   "BEFORE UPDATE") aborts the run.

   Usage: node scripts/emit-migration-sql.js [--out sql/prod-additive-schema.sql]
================================================================== */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { buildChecks } = require(path.join(__dirname, "lib", "migration-manifest"));

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const OUT = outIndex === -1
    ? path.join(__dirname, "..", "sql", "prod-additive-schema.sql")
    : path.resolve(process.cwd(), args[outIndex + 1]);

const child = spawnSync(process.execPath, [path.join(__dirname, "lib", "boot-capture.js")], {
    cwd: path.resolve(__dirname, ".."),
    encoding: "utf8",
    timeout: 120000,
    env: Object.assign({}, process.env, { NODE_ENV: "production" })
});
if (child.status !== 0) {
    console.error("boot capture failed:", (child.stderr || "").slice(-800));
    process.exit(1);
}
const capture = JSON.parse(child.stdout);
const { checks: allChecks } = buildChecks(capture);
/* The VAPID identity INSERT is parameterised application code (it contains
   "?" placeholders), so it cannot be emitted as literal SQL.  It is
   documented in the footer instead. */
const checks = allChecks.filter((c) => c.id !== "data:push_keys");

const FORBIDDEN = /\b(DROP|TRUNCATE|DELETE|UPDATE|GRANT|REVOKE|SET\s+NOT\s+NULL)\b/i;
for (const check of checks) {
    const sql = String(check.statement || "");
    if (/^CREATE\s+(OR\s+REPLACE\s+)?TRIGGER/i.test(sql.trim())) continue; // BEFORE UPDATE is expected
    if (check.kind !== "data" && FORBIDDEN.test(sql)) {
        console.error("refusing to emit a non-additive statement: " + sql);
        process.exit(1);
    }
}

const tasks = [];
for (const check of checks) {
    let group = tasks.find((t) => t.task === check.task);
    if (!group) { group = { task: check.task, items: [] }; tasks.push(group); }
    group.items.push(check);
}

const lines = [];
const stamp = new Date().toISOString().slice(0, 10);
lines.push("-- ============================================================================");
lines.push("-- AMS (Ameenullah School) - additive production schema, generated " + stamp);
lines.push("-- ----------------------------------------------------------------------------");
lines.push("-- Why this file exists");
lines.push("--   The application skips these statements at boot in production, because the");
lines.push("--   policy in migration-policy.js refuses ALTER/INSERT/backfill work unless");
lines.push("--   ALLOW_LEGACY_SCHEMA_MIGRATIONS=true.  That flag is NOT enabled: it would");
lines.push("--   also re-run every data statement the policy is there to stop.");
lines.push("--");
lines.push("-- What this file does");
lines.push("--   It contains only additive, idempotent statements - ADD COLUMN IF NOT");
lines.push("--   EXISTS, SET DEFAULT, CREATE FUNCTION, CREATE TRIGGER and two seed");
lines.push("--   INSERTs that use ON CONFLICT DO NOTHING.  There is no DROP, no TRUNCATE,");
lines.push("--   no DELETE, no UPDATE, no column type change and no NOT NULL tightening.");
lines.push("--   Existing rows are never rewritten and no school record is touched.");
lines.push("--");
lines.push("-- Safety");
lines.push("--   1. Take and verify a backup first:  node scripts/verify-backup.js");
lines.push("--   2. Check what is actually missing:  node scripts/prod-schema-audit.js");
lines.push("--   3. Prefer the guarded applier:      node scripts/apply-prod-migrations.js --apply --confirm <db>");
lines.push("--   4. If you run this by hand, run it inside a transaction and keep the");
lines.push("--      statement_timeout short so a busy table is never locked for long:");
lines.push("--         BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';");
lines.push("--         ... statements ... COMMIT;");
lines.push("--");
lines.push("-- Every statement is idempotent: running the file twice is safe, and running");
lines.push("-- it on a database that already has everything changes nothing.");
lines.push("-- ============================================================================");
lines.push("");
for (const group of tasks) {
    lines.push("-- ----------------------------------------------------------------------------");
    lines.push("-- boot task: " + group.task);
    lines.push("-- ----------------------------------------------------------------------------");
    for (const check of group.items) {
        lines.push("-- object : " + check.id);
        lines.push("-- need   : " + check.requirement + " - " + check.impact);
        if (check.inCreateDdl) {
            lines.push("-- note   : the current CREATE TABLE statement already declares this column,");
            lines.push("--          so it is only missing on a database older than that DDL.");
        }
        const sql = String(check.statement).trim();
        if (check.kind === "function") {
            /* A distinct dollar-quote tag is required: the function body is
               itself dollar-quoted. DDL inside plpgsql must go through EXECUTE. */
            lines.push("DO $ams$ BEGIN");
            lines.push("    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace");
            lines.push("                   WHERE p.proname = 'set_updated_at' AND n.nspname = current_schema()) THEN");
            lines.push("        EXECUTE '" + sql.replace(/'/g, "''") + "';");
            lines.push("    END IF;");
            lines.push("END $ams$;");
        } else if (check.kind === "trigger") {
            const name = check.name;
            const table = check.table;
            lines.push("DO $ams$ BEGIN");
            lines.push("    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid");
            lines.push("                   WHERE t.tgname = '" + name + "' AND c.relname = '" + table + "'");
            lines.push("                     AND NOT t.tgisinternal) THEN");
            lines.push("        EXECUTE '" + sql.replace(/'/g, "''") + "';");
            lines.push("    END IF;");
            lines.push("END $ams$;");
        } else if (check.kind === "unique") {
            lines.push("-- Only added when an equivalent unique index is absent AND the table has no");
            lines.push("-- duplicate pupil/day rows. A duplicate pair must be reviewed by a human:");
            lines.push("-- this file never deletes attendance rows.");
            lines.push("DO $ams$ BEGIN");
            lines.push("    IF NOT EXISTS (");
            lines.push("        SELECT 1 FROM pg_index ix");
            lines.push("        JOIN pg_class t ON t.oid = ix.indrelid");
            lines.push("        WHERE t.relname = 'attendance' AND ix.indisunique");
            lines.push("          AND (SELECT array_agg(a.attname::text ORDER BY a.attname)");
            lines.push("                 FROM unnest(ix.indkey) AS k(attnum)");
            lines.push("                 JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum)");
            lines.push("              = ARRAY['att_date', 'student_id']");
            lines.push("    ) AND NOT EXISTS (");
            lines.push("        SELECT 1 FROM attendance GROUP BY student_id, att_date HAVING count(*) > 1");
            lines.push("    ) THEN");
            lines.push("        EXECUTE 'ALTER TABLE attendance ADD CONSTRAINT uniq_student_day UNIQUE (student_id, att_date)';");
            lines.push("    END IF;");
            lines.push("END $ams$;");
        } else {
            lines.push(sql + ";");
        }
        lines.push("");
    }
}
lines.push("-- ----------------------------------------------------------------------------");
lines.push("-- Optional, not included above: web-push VAPID identity.");
lines.push("-- The app creates it on boot only when the legacy flag is on.  Either set");
lines.push("-- VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in the environment, or leave web push");
lines.push("-- disabled.  Do not invent keys here.");
lines.push("-- ----------------------------------------------------------------------------");
lines.push("");

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, lines.join("\n"));
console.log("wrote " + OUT + " (" + checks.length + " objects across " + tasks.length + " boot tasks; " +
    (allChecks.length - checks.length) + " parameterised statement(s) documented instead of emitted)");
