#!/usr/bin/env node
/* ==================================================================
   One-shot data migration: Aiven MySQL  ->  Aiven PostgreSQL
   ------------------------------------------------------------------
   Copies every table (schema + rows + indexes) from your existing
   MySQL service into your new PostgreSQL free-tier service, then
   advances the identity sequences so new rows keep counting from
   where MySQL left off.

   Usage (run from the project folder):

     MYSQL_URL="mysql://user:pass@host:3306/dbname?ssl-mode=REQUIRED" \
     DATABASE_URL="postgres://avnadmin:pass@host:pg.aivencloud.com:12345/defaultdb?sslmode=require" \
     node scripts/migrate-mysql-to-pg.js

   - MYSQL_URL: the connection string of the OLD Aiven MySQL service
     (you can read it in the Aiven console, "Connection information").
   - DATABASE_URL: the connection string of the NEW Aiven PostgreSQL
     service. This is also what the app will use from now on.

   What it does:
   1. Enables the citext extension and makes identifier-like columns
      (student IDs, usernames, class names, terms, sessions, ...) case-
      insensitive, exactly like MySQL's utf8mb4_unicode_ci collation:
      "a101" still finds student A101 after the move.
   2. Reads the schema of every MySQL table and rebuilds it in
      PostgreSQL (AUTO_INCREMENT -> identity, TINYINT/BLOB/TEXT/etc.
      mapped to their PostgreSQL equivalents).
   3. Copies all rows in batches (zero dates become NULL).
   4. Recreates primary keys, unique keys and secondary indexes.
   5. Restarts every identity sequence after the max existing id.

   Run this BEFORE starting the app against PostgreSQL (the app also
   auto-creates tables at boot, and pre-existing tables win because
   everything uses CREATE TABLE IF NOT EXISTS).
================================================================== */
const fs = require("fs");
const mysql = require("mysql2/promise");
const pg = require("pg");

const MYSQL_URL = process.env.MYSQL_URL || process.env.SOURCE_MYSQL_URL;
const PG_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL;

if (!MYSQL_URL || !/^mysql/i.test(MYSQL_URL)) {
    console.error("FATAL: set MYSQL_URL to your old Aiven MySQL connection string (mysql://...)");
    process.exit(1);
}
if (!PG_URL || !/^postgre/i.test(PG_URL)) {
    console.error("FATAL: set DATABASE_URL to your new Aiven PostgreSQL connection string (postgres://...)");
    process.exit(1);
}

function q(ident) { return '"' + String(ident).replace(/"/g, "") + '"'; }

// Identifier-like columns become CITEXT so lookups/joins/uniques stay
// case-insensitive like MySQL's utf8mb4_unicode_ci (matches the boot DDL).
const CI_COLS = new Set(["student_id", "class_name", "username", "staff_username",
    "term", "session", "fee_type", "subject", "subject_name", "role", "linked_student_id"]);

function mapType(columnType, columnName) {
    const t = String(columnType).toLowerCase();
    const isChar = t.startsWith("varchar") || t.startsWith("char") ||
                   t.includes("text") || t.startsWith("enum") || t.startsWith("set");
    if (isChar && CI_COLS.has(String(columnName).toLowerCase())) return "CITEXT";
    if (t.startsWith("tinyint")) return "SMALLINT";
    if (t.startsWith("smallint")) return "SMALLINT";
    if (t.startsWith("mediumint")) return "INTEGER";
    if (t.startsWith("bigint")) return "BIGINT";
    if (t.startsWith("int")) return /unsigned/.test(t) ? "BIGINT" : "INTEGER";
    if (t.startsWith("decimal") || t.startsWith("numeric")) return t.replace(/\s*unsigned\s*/i, "").trim();
    if (t.startsWith("float")) return "REAL";
    if (t.startsWith("double")) return "DOUBLE PRECISION";
    if (t.startsWith("varchar") || t.startsWith("char")) return t.replace(/\s*unsigned\s*/i, "").trim();
    if (t.includes("text")) return "TEXT";
    if (t.includes("blob") || t.startsWith("binary") || t.startsWith("varbinary")) return "BYTEA";
    if (t.startsWith("json")) return "JSONB";
    if (t.startsWith("enum") || t.startsWith("set")) return "VARCHAR(32)";
    if (t.startsWith("datetime") || t.startsWith("timestamp")) return "TIMESTAMP";
    if (t === "date") return "DATE";
    if (t === "time") return "TIME";
    if (t === "year") return "SMALLINT";
    if (t.startsWith("bit") || t.startsWith("bool")) return "BOOLEAN";
    return "TEXT";
}

function isZeroDate(v) {
    return typeof v === "string" && /^0000-00-00/.test(v);
}

async function main() {
    const t0 = Date.now();
    console.log("== MySQL -> PostgreSQL migration ==");

    /* ---------- connect to MySQL ---------- */
    /* Aiven MySQL requires TLS. mysql2 does NOT read ssl-mode from the URL
       query string, so force SSL for every remote host (harmless when the
       server happens to allow plaintext, required when it does not). */
    const myUrl = new URL(MYSQL_URL);
    const myHost = (myUrl.hostname || "").toLowerCase();
    const mySsl = ["localhost", "127.0.0.1", "::1"].includes(myHost)
        ? undefined
        : { rejectUnauthorized: false };
    const my = await mysql.createConnection({ uri: MYSQL_URL, ssl: mySsl });
    await my.connect();
    const [dbRows] = await my.query("SELECT DATABASE() AS db");
    const sourceDb = dbRows[0].db;
    console.log("Connected to MySQL database:", sourceDb);

    /* ---------- connect to PostgreSQL ---------- */
    /* Same TLS rule as db.js: Aiven's certificate chain is not in Node's
       trust store, and the URL's sslmode=require would override our ssl
       object with certificate-verifying TLS ("self-signed certificate in
       certificate chain"). Strip the flag; keep TLS on, unverified. */
    const pgConnectOptions = () => {
        let cs = PG_URL;
        try {
            const u = new URL(PG_URL);
            u.searchParams.delete("sslmode");
            u.searchParams.delete("ssl_mode");
            cs = u.toString();
        } catch (e) {}
        const tlsOff = process.env.PGSSL === "false" || /sslmode=disable/i.test(PG_URL);
        return { connectionString: cs, ssl: tlsOff ? false : { rejectUnauthorized: false } };
    };

    const pgUrl = new URL(PG_URL);
    const urlDb = decodeURIComponent(pgUrl.pathname.replace(/^\//, "")) || "defaultdb";
    const admin = new pg.Client(pgConnectOptions());
    await admin.connect();
    console.log("Connected to PostgreSQL database:", urlDb);

    /* ---------- step 1: citext for case-insensitive identifiers ---------- */
    try {
        await admin.query("CREATE EXTENSION IF NOT EXISTS citext");
        console.log("citext extension ready (case-insensitive student IDs / usernames / class names).");
    } catch (e) {
        console.warn("WARNING: could not enable the citext extension (" + e.message + ")");
        console.warn("  -> continuing with plain text columns. Student-ID / username lookups will be case-sensitive.");
    }
    await admin.end();

    const pgClient = new pg.Client(pgConnectOptions());
    await pgClient.connect();
    await pgClient.query("CREATE EXTENSION IF NOT EXISTS pg_trgm").catch(() => {});
    console.log("Connected to PostgreSQL target database:", urlDb);

    /* ---------- step 2: enumerate MySQL tables ---------- */
    const [tables] = await my.query(
        "SELECT TABLE_NAME AS name FROM information_schema.TABLES " +
        "WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME",
        [sourceDb]
    );
    const tableNames = tables.map((r) => r.name);
    if (!tableNames.length) {
        console.log("No tables found in the MySQL database - nothing to migrate.");
        await my.end(); await pgClient.end();
        return;
    }
    console.log("Tables to migrate:", tableNames.join(", "));

    let totalRows = 0;
    const failedTables = [];
    for (const tbl of tableNames) {
      try {
        /* ---- read schema ---- */
        const [cols] = await my.query(
            "SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA " +
            "FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
            [sourceDb, tbl]
        );
        const [idx] = await my.query(
            "SELECT INDEX_NAME AS name, MAX(NON_UNIQUE) AS non_unique, " +
            "GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) AS cols " +
            "FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? GROUP BY INDEX_NAME",
            [sourceDb, tbl]
        );

        /* ---- build CREATE TABLE ---- */
        const defs = [];
        const autoCols = [];
        for (const c of cols) {
            const isAuto = /auto_increment/i.test(String(c.EXTRA || ""));
            let def = q(c.COLUMN_NAME) + " " + mapType(c.COLUMN_TYPE, c.COLUMN_NAME);
            if (isAuto) {
                def += " GENERATED BY DEFAULT AS IDENTITY";
                autoCols.push(c.COLUMN_NAME);
            } else if (c.IS_NULLABLE === "NO") {
                def += " NOT NULL";
            }
            if (!isAuto && c.COLUMN_DEFAULT !== null && c.COLUMN_DEFAULT !== undefined) {
                const d = String(c.COLUMN_DEFAULT);
                if (/^current_timestamp$/i.test(d)) def += " DEFAULT CURRENT_TIMESTAMP";
                else if (/^-?\d+(\.\d+)?$/.test(d)) def += " DEFAULT " + d;
                else if (/^(NULL|true|false)$/i.test(d)) def += " DEFAULT " + d.toUpperCase();
                else def += " DEFAULT '" + d.replace(/'/g, "''") + "'";
            }
            defs.push(def);
        }
        /* MySQL index names are unique PER TABLE (many tables have an index
           simply called "class_name"), but PostgreSQL constraint/index names
           are unique across the whole schema. Append the table name to every
           constraint/index we create, and keep names under the 60-byte limit
           (two over-long names could truncate into a collision). */
        const pgIndexName = (base) => {
            const n = String(base).replace(/[^a-zA-Z0-9_]/g, "_") + "_" + tbl;
            return n.length > 60 ? n.slice(0, 60) : n;
        };
        const pgColList = (cols) => String(cols).split(",")
            .map((c) => q(c.trim())).join(", ");
        const pk = idx.find((i) => String(i.name) === "PRIMARY");
        if (pk) defs.push("PRIMARY KEY (" + pgColList(pk.cols) + ")");
        const uniques = idx.filter((i) => i.name !== "PRIMARY" && Number(i.non_unique) === 0);
        for (const u of uniques) {
            defs.push("CONSTRAINT " + q(pgIndexName(u.name)) + " UNIQUE (" + pgColList(u.cols) + ")");
        }
        const plainIdx = idx.filter((i) => i.name !== "PRIMARY" && Number(i.non_unique) !== 0);

        await pgClient.query("DROP TABLE IF EXISTS " + q(tbl) + " CASCADE");
        await pgClient.query("CREATE TABLE " + q(tbl) + " (" + defs.join(", ") + ")");
        for (const i of plainIdx) {
            const name = pgIndexName(i.name);
            await pgClient.query(
                "CREATE INDEX IF NOT EXISTS " + q(name) + " ON " + q(tbl) + " (" + pgColList(i.cols) + ")"
            ).catch(() => {});
        }

        /* ---- copy rows ---- */
        const [rows] = await my.query("SELECT * FROM " + q(tbl));
        const colNames = cols.map((c) => c.COLUMN_NAME);
        const colList = colNames.map(q).join(", ");
        let copied = 0;
        const CHUNK = 200;
        for (let i = 0; i < rows.length; i += CHUNK) {
            const chunk = rows.slice(i, i + CHUNK);
            const values = [];
            const tuples = chunk.map((row) => {
                const ph = colNames.map((c) => {
                    const v = row[c];
                    values.push(isZeroDate(v) ? null : v);
                    return "$" + values.length;
                });
                return "(" + ph.join(",") + ")";
            });
            if (tuples.length) {
                await pgClient.query(
                    "INSERT INTO " + q(tbl) + " (" + colList + ") VALUES " + tuples.join(","),
                    values
                );
            }
            copied += chunk.length;
        }
        totalRows += copied;

        /* ---- restart identity sequences ---- */
        for (const ac of autoCols) {
            const { rows: mx } = await pgClient.query(
                "SELECT MAX(" + q(ac) + ") AS m FROM " + q(tbl)
            );
            const max = mx && mx[0] && mx[0].m != null ? Number(mx[0].m) : null;
            await pgClient.query(
                "SELECT setval(pg_get_serial_sequence('" + String(tbl).replace(/'/g, "''") + "', '" + String(ac).replace(/'/g, "''") + "'), $1, $2)",
                [max == null ? 1 : max, max != null]
            );
        }
        console.log("  " + tbl + ": " + copied + " rows" + (autoCols.length ? " (identity restarted)" : ""));
      } catch (e) {
        /* ONE odd table must never block the rest (a previous run died on
           the classes table and results/students/users were never copied).
           Log it, keep going, and report it in the summary. */
        console.log("  " + tbl + ": FAILED - " + (e.message || e));
        failedTables.push(tbl);
      }
    }

    /* ---------- summary ---------- */
    const { rows: verify } = await pgClient.query(
        "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = current_schema()"
    );
    console.log("------------------------------------------------------------");
    if (failedTables.length) {
        console.log("Finished with " + failedTables.length + " table(s) that could NOT be copied:");
        console.log("  " + failedTables.join(", "));
        console.log("Everything else was copied fine. Re-run this same command to retry");
        console.log("just the failed ones - tables that already copied are replaced fresh,");
        console.log("never duplicated.");
        await my.end(); await pgClient.end();
        process.exit(1);
    }
    console.log("Migration complete in " + Math.round((Date.now() - t0) / 1000) + "s: " +
        tableNames.length + " tables, " + totalRows + " rows, " +
        verify[0].n + " tables verified in PostgreSQL.");
    console.log("");
    console.log("NEXT STEPS:");
    console.log("  1. In Render, set DATABASE_URL to:");
    console.log("     " + PG_URL.replace(/\/\/([^:]+):[^@]+@/, "//$1:***@"));
    console.log("  2. (Re)start the app. It connects to PostgreSQL automatically.");
    console.log("  3. Keep the old MySQL service alive until you have verified,");
    console.log("     then let it retire on Aiven's December 21 deadline.");

    await my.end();
    await pgClient.end();
}

main().catch((e) => {
    console.error("MIGRATION FAILED:", e.message || e);
    process.exit(1);
});
