/*
 * ONE-TIME codemod: converts the MySQL SQL embedded in server.js to
 * PostgreSQL. Run with:  node scripts/codemod-mysql-to-pg.js
 *
 * Comment-aware: JS comments (/* *\/ and //) are never touched, so prose
 * like "the table is provisioned with CREATE TABLE IF NOT EXISTS - it
 * never alters" cannot be rewritten.
 *
 * Sites it deliberately SKIPS (fixed by hand afterwards):
 *  - the two "VALUES ?" bulk-insert statements (mysql2-only syntax)
 *  - the two information_schema.STATISTICS queries
 *  - the collation-fix loops (MySQL-only concept, neutered by hand)
 */
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "..", process.argv[2] || "server.js");
let src = fs.readFileSync(FILE, "utf8");
const hits = {};
function count(name) { hits[name] = (hits[name] || 0) + 1; }

/* ------------------------------------------------------------------ *
 * comment detection: which byte ranges of src are inside JS comments
 * ------------------------------------------------------------------ */
function getCommentRanges(text) {
    const ranges = [];
    let state = "normal"; // normal | tmpl | dquote | squote | block | line
    for (let i = 0; i < text.length; i++) {
        const ch = text[i], nx = text[i + 1];
        if (state === "normal") {
            if (ch === "/" && nx === "*") { ranges.push([i, -1]); state = "block"; i++; }
            else if (ch === "/" && nx === "/") { ranges.push([i, -1]); state = "line"; i++; }
            else if (ch === "`") state = "tmpl";
            else if (ch === "\"") state = "dquote";
            else if (ch === "'") state = "squote";
        } else if (state === "tmpl") {
            if (ch === "\\") i++;
            else if (ch === "`") state = "normal";
        } else if (state === "dquote") {
            if (ch === "\\") i++;
            else if (ch === "\"") state = "normal";
        } else if (state === "squote") {
            if (ch === "\\") i++;
            else if (ch === "'") state = "normal";
        } else if (state === "block") {
            if (ch === "*" && nx === "/") { ranges[ranges.length - 1][1] = i + 1; state = "normal"; i++; }
        } else if (state === "line") {
            if (ch === "\n") { ranges[ranges.length - 1][1] = i; state = "normal"; }
        }
    }
    ranges.forEach((r) => { if (r[1] === -1) r[1] = text.length; });
    return ranges;
}
function commentFilter(ranges) {
    return function (pos) {
        for (const [a, b] of ranges) if (pos >= a && pos <= b) return true;
        return false;
    };
}

/* ------------------------------------------------------------------ *
 * comment-aware regex replace helper
 * ------------------------------------------------------------------ */
function re(name, pattern, replacement) {
    const rx = new RegExp(pattern, "g");
    const inComment = commentFilter(getCommentRanges(src));
    let out = "", last = 0, n = 0, m;
    while ((m = rx.exec(src)) !== null) {
        if (inComment(m.index)) continue;
        out += src.slice(last, m.index);
        if (typeof replacement !== "function") throw new Error("re() needs a function replacement: " + name);
        out += replacement.apply(null, m);
        last = m.index + m[0].length;
        n++;
    }
    if (n) {
        out += src.slice(last);
        src = out;
        count(name + " x" + n);
    }
}
// string-template replacement ($1, $2 ...) with the same API as re()
function reT(name, pattern, tmpl) {
    re(name, pattern, function () {
        const m = arguments;
        return tmpl.replace(/\$(\d)/g, (s, d) => (m[Number(d)] != null ? m[Number(d)] : s));
    });
}

/* ------------------------------------------------------------------ *
 * exact-string replacements (applied first, before generic rules)
 * ------------------------------------------------------------------ */
const EXACT = [
    // MySQL IF() inside the sessions upsert -> CASE WHEN (3rd param kept)
    ["is_current = IF(?, 1, is_current)",
     "is_current = CASE WHEN ?::int = 1 THEN 1 ELSE is_current END"],
    // SHOW TABLES -> information_schema (result column stays first-key friendly)
    ['"SHOW TABLES"',
     "\"SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name\""],
    // MODIFY ... ENUM -> ALTER COLUMN ... TYPE (only site, admission_enquiries)
    ["ALTER TABLE admission_enquiries MODIFY status ENUM('new','contacted','admitted','declined') NOT NULL DEFAULT 'new'",
     "ALTER TABLE admission_enquiries ALTER COLUMN status TYPE VARCHAR(32)"],
    // MySQL-only YEARWEEK -> ISO year-week string (orders the same way)
    ["YEARWEEK(att_date, 1)", "TO_CHAR(att_date, 'IYYY-IW')"],
    // DATE_SUB(CURDATE(), INTERVAL 10 WEEK)
    ["DATE_SUB(CURDATE(), INTERVAL 10 WEEK)", "(CURRENT_DATE - INTERVAL '10 weeks')"]
];
EXACT.forEach(([from, to]) => {
    const occurrences = [];
    let idx = src.indexOf(from);
    while (idx !== -1) { occurrences.push(idx); idx = src.indexOf(from, idx + 1); }
    if (occurrences.length) {
        const inComment = commentFilter(getCommentRanges(src));
        const real = occurrences.filter((p) => !inComment(p));
        if (real.length) {
            // replace right-to-left so offsets stay valid
            real.reverse().forEach((p) => {
                src = src.slice(0, p) + to + src.slice(p + from.length);
            });
            count("exact: " + from.slice(0, 44) + " x" + real.length);
        }
    }
});

/* ------------------------------------------------------------------ *
 * generic DDL rewrites
 * ------------------------------------------------------------------ */
reT("INT AUTO_INCREMENT PRIMARY KEY",
    /INT\s+AUTO_INCREMENT\s+PRIMARY\s+KEY/g,
    "INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY");
reT("AUTO_INCREMENT leftover",
    /\bAUTO_INCREMENT\b/g,
    "GENERATED BY DEFAULT AS IDENTITY");
reT("TINYINT(1)", /\bTINYINT\(1\)/g, "SMALLINT");
reT("TINYINT UNSIGNED", /\bTINYINT\s+UNSIGNED/gi, "SMALLINT");
reT("TINYINT", /\bTINYINT\b/g, "SMALLINT");
reT("BIGINT UNSIGNED", /\bBIGINT\s+UNSIGNED/gi, "BIGINT");
reT("INT UNSIGNED", /\bINT\s+UNSIGNED/gi, "BIGINT");
reT("UNSIGNED leftover", /\bUNSIGNED\b/gi, "");
reT("LONGBLOB", /\bLONGBLOB\b/gi, "BYTEA");
reT("BLOB", /\bMEDIUMBLOB\b|\bBLOB\b/g, "BYTEA");
reT("LONGTEXT/MEDIUMTEXT", /\bLONGTEXT\b|\bMEDIUMTEXT\b/gi, "TEXT");
reT("ENUM+DEFAULT",
    /ENUM\s*\(([^)]*)\)\s*(NOT\s+NULL\s+DEFAULT\s+'[^']*')/gi,
    "VARCHAR(32) $2");
reT("ENUM", /\bENUM\s*\(([^)]*)\)/gi, "VARCHAR(32)");
reT("DATETIME", /\bDATETIME\b/gi, "TIMESTAMP");
reT("ON UPDATE CURRENT_TIMESTAMP", /\s*ON\s+UPDATE\s+CURRENT_TIMESTAMP/gi, "");
// MySQL index prefix lengths - endpoint(180) -> endpoint - must run BEFORE
// the UNIQUE KEY rules, whose capture stops at the first closing paren.
reT("index prefix length", /\((\s*\w+\s*)\(\s*\d+\s*\)\s*\)/g, "($1)");
re("UNIQUE KEY named",
   /UNIQUE\s+KEY\s+(\w+)\s*\(([^)]+)\)/gi,
   function (m, k, cols) {
       cols = cols.replace(/\(\s*(\w+)\s*\(\s*\d+\s*\)\s*\)/g, "$1");
       return "CONSTRAINT " + k + " UNIQUE (" + cols + ")";
   });
re("ADD UNIQUE KEY",
   /ADD\s+UNIQUE\s+KEY\s+(\w+)\s*\(([^)]+)\)/gi,
   function (m, k, cols) {
       cols = cols.replace(/\(\s*(\w+)\s*\(\s*\d+\s*\)\s*\)/g, "$1");
       return "ADD CONSTRAINT " + k + " UNIQUE (" + cols + ")";
   });
reT("ENGINE=", /\s*ENGINE\s*=\s*\w+/gi, "");
reT("DEFAULT CHARSET=", /\s*DEFAULT\s+CHARSET\s*=\s*\w+/gi, "");
reT("COLLATE=", /\s*COLLATE\s*=\s*\w+/gi, "");

/* ------------------------------------------------------------------ *
 * generic DML rewrites
 * ------------------------------------------------------------------ */
reT("CURDATE()", /\bCURDATE\s*\(\s*\)/gi, "CURRENT_DATE");
re("DATE_SUB(x, INTERVAL n UNIT)",
   /DATE_SUB\s*\(\s*([\w\.]+)\s*,\s*INTERVAL\s+(\d+)\s+([A-Za-z]+)\s*\)/gi,
   function (m, x, n, unit) {
       const map = { WEEK: "weeks", WEEKS: "weeks", DAY: "days", DAYS: "days",
                     MONTH: "months", MONTHS: "months", YEAR: "years", YEARS: "years",
                     HOUR: "hours", HOURS: "hours" };
       return "(" + x + " - INTERVAL '" + n + " " + (map[unit.toUpperCase()] || unit.toLowerCase()) + "')";
   });
re("DATE_FORMAT",
   /DATE_FORMAT\s*\(\s*([\w\.]+)\s*,\s*'([^']*)'\s*\)/gi,
   function (m, col, pat) {
       const map = { "%Y": "YYYY", "%y": "YY", "%m": "MM", "%d": "DD",
                     "%H": "HH24", "%k": "HH24", "%h": "HH12",
                     "%i": "MI", "%s": "SS", "%S": "SS" };
       const pg = pat.replace(/%[YymdHkisS]/g, (p) => map[p] || p);
       return "TO_CHAR(" + col + ", '" + pg + "')";
   });
reT("GROUP_CONCAT",
    /GROUP_CONCAT\s*\(\s*([\w\.]+)\s+ORDER\s+BY\s+([\w\.]+)\s*\)/gi,
    "STRING_AGG($1, ',' ORDER BY $2)");
reT("LIKE ? -> ILIKE ?", /\bLIKE\s+\?/g, "ILIKE ?");
reT("TABLE_SCHEMA = DATABASE()",
    /TABLE_SCHEMA\s*=\s*DATABASE\(\)/g,
    "TABLE_SCHEMA = current_schema()");
reT("escaped backtick identifiers",
    /\\`([A-Za-z_][A-Za-z0-9_]*)\\`/g,
    '"$1"');

/* Identifier-like columns become CITEXT so that lookups/joins/uniques stay
   case-insensitive exactly like MySQL's utf8mb4_unicode_ci collation
   ("a101" still finds student A101). Search sites already use ILIKE. */
const CI_COLS = "student_id|class_name|username|staff_username|term|session|fee_type|subject|subject_name|role|linked_student_id";
reT("identifier columns -> CITEXT",
    new RegExp("\\b(" + CI_COLS + ")\\s+VARCHAR\\s*\\(\\s*\\d+\\s*\\)", "gi"),
    "$1 CITEXT");

/* ------------------------------------------------------------------ *
 * INSERT IGNORE  ->  INSERT ... ON CONFLICT DO NOTHING
 * (skips statements using mysql2's "VALUES ?" bulk syntax - fixed by hand)
 * ------------------------------------------------------------------ */
(function insertIgnore() {
    const inComment = commentFilter(getCommentRanges(src));
    let n = 0, skipped = 0;
    let idx = -1;
    while ((idx = src.indexOf("INSERT IGNORE INTO", idx + 1)) !== -1) {
        if (inComment(idx)) continue;
        // opening delimiter of the JS literal holding this statement
        let open = -1, delim = "`";
        for (let i = idx; i >= 0; i--) {
            const ch = src[i];
            if ((ch === "`" || ch === "\"") && src[i - 1] !== "\\") { open = i; delim = ch; break; }
        }
        let end = -1;
        for (let i = open + 1; i < src.length; i++) {
            if (src[i] === delim && src[i - 1] !== "\\") { end = i; break; }
        }
        if (open === -1 || end === -1) throw new Error("INSERT IGNORE delimiter not found near index " + idx);
        const inner = src.slice(idx, end);
        if (inner.includes("VALUES ?")) {
            skipped++;
            const line = src.slice(0, idx).split("\n").length;
            console.error("MANUAL FIX NEEDED (INSERT IGNORE with VALUES ?) at line " + line);
            continue;
        }
        src = src.slice(0, idx) + "INSERT" + inner.slice("INSERT IGNORE".length) + " ON CONFLICT DO NOTHING" + src.slice(end);
        idx = idx + inner.length + 30;
        n++;
    }
    if (n) count("INSERT IGNORE -> ON CONFLICT DO NOTHING x" + n);
    if (skipped) count("INSERT IGNORE skipped for manual fix x" + skipped);
})();

/* ------------------------------------------------------------------ *
 * ON DUPLICATE KEY UPDATE -> ON CONFLICT (<target>) DO UPDATE SET
 * ------------------------------------------------------------------ */
const CONFLICT_TARGETS = {
    app_sessions: "(sid)",
    arabic_timetable_settings: "(id)",
    ai_config: "(id)",
    signatures: "(role)",
    class_teacher_signatures: "(class_name)",
    push_subscriptions: "(endpoint)",
    students: "(student_id)",
    result_publish: "(class_name, term, session)",
    attendance: "(student_id, att_date)",
    staff_attendance: "(staff_username, att_date)",
    fee_structure: "(class_name, term, session)",
    fee_structure2: "(fee_type, class_name, term, session)",
    school_settings: "(id)",
    sessions: "(session)",
    student_health: "(student_id)",
    tahfeedh: "(student_id)",
    transport_assignments: "(student_id)",
    term_remarks: "(student_id, term, session)"
};
(function onDuplicate() {
    const inComment = commentFilter(getCommentRanges(src));
    const rx = /ON\s+DUPLICATE\s+KEY\s+UPDATE/gi;
    const sites = [];
    let m;
    while ((m = rx.exec(src)) !== null) {
        if (inComment(m.index)) continue;
        sites.push(m.index);
    }
    // process right-to-left so earlier offsets stay valid
    sites.reverse().forEach(function (pos) {
        const back = src.slice(Math.max(0, pos - 3000), pos);
        const fwd = src.slice(pos, pos + 3000);
        const backHits = back.match(/INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/gi);
        const fwdHits = fwd.match(/INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/gi);
        let tbl = null;
        if (backHits && backHits.length) {
            tbl = backHits[backHits.length - 1].match(/INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/i)[1];
        } else if (fwdHits && fwdHits.length) {
            tbl = fwdHits[0].match(/INSERT\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)/i)[1];
        }
        const target = tbl && CONFLICT_TARGETS[tbl];
        if (!target) throw new Error("No conflict target for table '" + tbl + "' near index " + pos);
        const kwLen = src.slice(pos).match(/ON\s+DUPLICATE\s+KEY\s+UPDATE/i)[0].length;
        src = src.slice(0, pos) + "ON CONFLICT " + target + " DO UPDATE SET" + src.slice(pos + kwLen);
        count("ODKU -> " + tbl);
    });
    // VALUES(col) -> EXCLUDED.col (identifier form only ever appears in upserts)
    reT("VALUES(col) -> EXCLUDED.col",
        /\bVALUES\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g,
        "EXCLUDED.$1");
})();

/* ------------------------------------------------------------------ *
 * inline KEY / INDEX definitions inside CREATE TABLE bodies
 * -> removed from the body, emitted as CREATE INDEX IF NOT EXISTS
 * ------------------------------------------------------------------ */
(function inlineIndexes() {
    const inComment = commentFilter(getCommentRanges(src));
    const rx = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi;
    const blocks = [];
    let m;
    while ((m = rx.exec(src)) !== null) {
        if (inComment(m.index)) continue;
        const end = findStatementEnd(src, m.index);
        if (end - m.index > 8000) throw new Error("CREATE TABLE block for " + m[1] + " unreasonably large");
        blocks.push({ table: m[1], start: m.index, end: end });
    }
    let n = 0;
    for (let b = blocks.length - 1; b >= 0; b--) {
        const { table, start, end } = blocks[b];
        const seg = src.slice(start, end);
        const idxRe = /,\s*\n\s*(KEY\s+(\w+)\s*\(([^)]+)\)|INDEX\s+\(([^)]+)\))\s*,?\s*(?=\n|\))/gi;
        const adds = [];
        let s2 = seg;
        // loop: consecutive KEY lines share the preceding comma, so one
        // replace pass cannot see the second one
        for (;;) {
            const before = s2;
            s2 = s2.replace(idxRe, function (whole, def, kname, kcols, icols) {
                let name, cols;
                if (kname) { name = kname; cols = kcols; }
                else { name = "idx_" + table + "_" + icols.trim().split(/[\s,]+/)[0]; cols = icols; }
                adds.push("CREATE INDEX IF NOT EXISTS " + name + " ON " + table + " (" + cols.trim() + ")");
                return ",";
            }).replace(/,\s*\)/g, ")");
            if (s2 === before) break;
        }
        if (adds.length) {
            s2 = s2 + "; " + adds.join("; ");
            src = src.slice(0, start) + s2 + src.slice(end);
            n += adds.length;
        }
    }
    if (n) count("inline KEY/INDEX -> CREATE INDEX x" + n);

    function findStatementEnd(text, from) {
        let open = -1, delim = "`";
        for (let i = from; i >= 0; i--) {
            const ch = text[i];
            if ((ch === "`" || ch === "\"") && text[i - 1] !== "\\") { open = i; delim = ch; break; }
        }
        for (let i = open + 1; i < text.length; i++) {
            if (text[i] === delim && text[i - 1] !== "\\") return i;
        }
        return text.length;
    }
})();

/* ------------------------------------------------------------------ *
 * append the ON UPDATE CURRENT_TIMESTAMP trigger replacement at EOF
 * ------------------------------------------------------------------ */
(function triggerBlock() {
    // scan the PRISTINE file - by this point the ON UPDATE clauses have
    // already been stripped from the in-memory copy
    const orig = fs.readFileSync(FILE, "utf8");
    const inComment = commentFilter(getCommentRanges(orig));
    const tables = new Set();
    const rx2 = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi;
    let m;
    while ((m = rx2.exec(orig)) !== null) {
        if (inComment(m.index)) continue;
        const end = findStatementEnd(orig, m.index);
        if (/ON\s+UPDATE\s+CURRENT_TIMESTAMP/i.test(orig.slice(m.index, end))) tables.add(m[1]);
    }
    const rx3 = /ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)[\s\S]{0,300}?ADD\s+COLUMN[\s\S]{0,300}?ON\s+UPDATE\s+CURRENT_TIMESTAMP/gi;
    while ((m = rx3.exec(orig)) !== null) tables.add(m[1]);
    if (!tables.size) return;
    const list = JSON.stringify(Array.from(tables).sort());
    const block = `
/* ==================================================================
   PostgreSQL migration: MySQL's "ON UPDATE CURRENT_TIMESTAMP" column
   option does not exist in PostgreSQL. The migration codemod stripped
   it from every column definition and this block recreates the
   behaviour with BEFORE UPDATE triggers. It runs after boot and
   retries until every table exists (some are created by later boot
   tasks).
================================================================== */
const ON_UPDATE_TRIGGER_TABLES = ${list};
(function ensureUpdatedAtTriggers(attempt) {
    const fnSql =
        "CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS " +
        "$$ BEGIN NEW.updated_at = CURRENT_TIMESTAMP; RETURN NEW; END $$ " +
        "LANGUAGE plpgsql";
    connection.query(fnSql, function (fErr) {
        if (fErr) {
            if ((attempt || 1) < 10) return setTimeout(function () { ensureUpdatedAtTriggers((attempt || 1) + 1); }, 3000);
            return console.log("updated_at trigger function notice:", fErr.code || fErr.message);
        }
        let finished = 0, failed = 0;
        ON_UPDATE_TRIGGER_TABLES.forEach(function (tbl) {
            const sql = "DROP TRIGGER IF EXISTS trg_set_updated_at_" + tbl + " ON \\"" + tbl + "\\"; " +
                        "CREATE TRIGGER trg_set_updated_at_" + tbl + " BEFORE UPDATE ON \\"" + tbl +
                        "\\" FOR EACH ROW EXECUTE FUNCTION set_updated_at()";
            connection.query(sql, function (err) {
                finished++;
                if (err && err.code === "ER_NO_SUCH_TABLE") failed++;
                if (finished === ON_UPDATE_TRIGGER_TABLES.length) {
                    if (failed && (attempt || 1) < 20) {
                        return setTimeout(function () { ensureUpdatedAtTriggers((attempt || 1) + 1); }, 3000);
                    }
                    console.log("updated_at triggers ready on " + (ON_UPDATE_TRIGGER_TABLES.length - failed) + " table(s).");
                }
            });
        });
    });
})(1);
`;
    src = src.replace(/\s*$/, function () { return "\n" + block; });
    count("ON UPDATE trigger block appended (tables: " + Array.from(tables).sort().join(", ") + ")");

    function findStatementEnd(text, from) {
        let open = -1, delim = "`";
        for (let i = from; i >= 0; i--) {
            const ch = text[i];
            if ((ch === "`" || ch === "\"") && text[i - 1] !== "\\") { open = i; delim = ch; break; }
        }
        for (let i = open + 1; i < text.length; i++) {
            if (text[i] === delim && text[i - 1] !== "\\") return i;
        }
        return text.length;
    }
})();

fs.writeFileSync(FILE, src);
console.log("---- codemod summary ----");
Object.keys(hits).forEach((k) => console.log("  " + k));
console.log("done.");
