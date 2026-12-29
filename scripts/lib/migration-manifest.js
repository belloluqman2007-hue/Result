/* ==================================================================
   Migration manifest
   ------------------------------------------------------------------
   Turns the statements that production SKIPS (captured from the real
   server.js by scripts/lib/boot-capture.js) into an auditable list of
   schema objects, and attaches to each object:

     - what the current CREATE TABLE / CREATE INDEX DDL already declares
       (so the ALTER is only meaningful for an older database), and
     - whether the running application needs that object, judged from the
       SQL actually executed by the routes:
         REQUIRED  an unguarded query/route fails (HTTP 500) without it
         DEGRADED  a guarded fallback exists, so only the feature suffers
         OPTIONAL  no correctness impact (updated_at triggers, seed rows)

   The requirement labels below are not guesses: each one names the
   server.js line that proves it, and test/prod-migration-rehearsal-test.js
   reproduces the failure on a real PostgreSQL database by dropping the
   object and calling the route.
================================================================== */
"use strict";

/* ---------------- catalog: requirement of every object ------------- */
/* key = "<table>.<column>" | "function:<name>" | "trigger:<name>" |
         "unique:<table>(<cols>)" | "data:<id>"                        */
const CATALOG = {
    /* --- students ------------------------------------------------ */
    "students.parent_name": {
        requirement: "REQUIRED",
        impact: "POST /portal/profile (parent 'my details' save) fails with 500; parent notification list still works.",
        evidence: "server.js:3936 UPDATE students SET parent_name = ... (no fallback)"
    },
    "students.parent_phone": {
        requirement: "REQUIRED",
        impact: "POST /portal/profile fails; the parent-notification list SELECTs parent_phone unguarded.",
        evidence: "server.js:3936, server.js:9562/9579 (no fallback)"
    },
    "students.address": {
        requirement: "REQUIRED",
        impact: "POST /portal/profile fails; report cards/id cards fall back to a blank address.",
        evidence: "server.js:3936"
    },
    "students.status": {
        requirement: "REQUIRED",
        impact: "Parent notification (class / all parents) and the active-student list fail with 500.",
        evidence: "server.js:2536, server.js:9562, server.js:9579"
    },
    "students.status_date": {
        requirement: "DEGRADED",
        impact: "POST /student-status answers 503 'not available on this database yet'; withdraw/graduate cannot be recorded.",
        evidence: "server.js:6364 guarded by studentStatusColsReady"
    },
    "students.photo_data": {
        requirement: "DEGRADED",
        impact: "Photos are only on the ephemeral Render disk, so student photos are lost on redeploy (DB copy cannot be written).",
        evidence: "server.js:1261 backupStudentPhoto swallows the error"
    },
    "students.city": {
        requirement: "DEGRADED",
        impact: "Add/edit student cannot store city (the guarded upsert drops it).",
        evidence: "server.js:6158 guarded by studentProfileColsReady"
    },
    "students.state": {
        requirement: "DEGRADED",
        impact: "Add/edit student cannot store state (guarded upsert).",
        evidence: "server.js:6159"
    },
    "students.country": {
        requirement: "DEGRADED",
        impact: "Add/edit student cannot store country (guarded upsert).",
        evidence: "server.js:6160"
    },
    "students.portal_password": {
        requirement: "REQUIRED",
        impact: "Setting a custom parent-portal password fails with 500; portal login falls back to surname-only.",
        evidence: "server.js:3906 UPDATE students SET portal_password = ... (no fallback)"
    },

    /* --- fee_payments -------------------------------------------- */
    "fee_payments.fee_type": {
        requirement: "DEGRADED",
        impact: "Fee payments are recorded as 'School Fee' only; per-type balances (v2) break.",
        evidence: "server.js:8571, server.js:10046 guarded by ER_BAD_FIELD_ERROR fallbacks"
    },
    "fee_payments.receipt_path": {
        requirement: "DEGRADED",
        impact: "Receipt photos cannot be attached to a payment.",
        evidence: "server.js:10214 guarded helper"
    },
    "fee_payments.receipt_data": {
        requirement: "DEGRADED",
        impact: "Receipt photo has no database copy (lost when the Render disk is wiped).",
        evidence: "queryImageSave fallback, server.js:1237"
    },

    /* --- school_settings ----------------------------------------- */
    "school_settings.due_day": {
        requirement: "DEGRADED",
        impact: "Late-fee day alert uses the default 10th; settings page falls back to the v1 columns.",
        evidence: "server.js:8789 ER_BAD_FIELD_ERROR fallback, server.js:9796"
    },
    "school_settings.current_term": {
        requirement: "DEGRADED",
        impact: "Dashboard 'current term' banner/settings fall back to defaults.",
        evidence: "server.js:8789 fallback"
    },

    /* --- uploads / images ---------------------------------------- */
    "signatures.signature_data": {
        requirement: "DEGRADED",
        impact: "Principal/teacher signature has no database copy; lost when the Render disk is wiped.",
        evidence: "queryImageSave fallback, server.js:3570"
    },
    "class_teacher_signatures.signature_data": {
        requirement: "DEGRADED",
        impact: "Per-class signature has no database copy (same loss as above).",
        evidence: "server.js:3649"
    },
    "payment_submissions.evidence_data": {
        requirement: "DEGRADED",
        impact: "Payment evidence has no database copy.",
        evidence: "server.js:10108 queryImageSave"
    },

    /* --- student_health ------------------------------------------ */
    "student_health.height_cm": { requirement: "REQUIRED", impact: "Saving a health record fails with 500 (whole INSERT lists the column).", evidence: "server.js:11017 INSERT INTO student_health (... height_cm ...)" },
    "student_health.weight_kg": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },
    "student_health.bmi": { requirement: "REQUIRED", impact: "Saving a health record fails with 500 (BMI is also computed server-side).", evidence: "server.js:11017, server.js:11022" },
    "student_health.genotype": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },
    "student_health.doctor_name": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },
    "student_health.doctor_phone": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },
    "student_health.insurance_no": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },
    "student_health.current_medications": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },
    "student_health.last_checkup": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },
    "student_health.special_needs": { requirement: "REQUIRED", impact: "Saving a health record fails with 500.", evidence: "server.js:11017" },

    /* --- messages ------------------------------------------------ */
    "messages.thread": {
        requirement: "REQUIRED",
        impact: "Parent/teacher chat cannot filter or store threads (500 on chat list).",
        evidence: "server.js:4031, server.js:4155"
    },
    "messages.kind": {
        requirement: "REQUIRED",
        impact: "Voice-note vs text messages cannot be distinguished (500 on chat list).",
        evidence: "server.js:4031, server.js:4351"
    },
    "messages.duration": {
        requirement: "REQUIRED",
        impact: "Voice-note duration cannot be stored (500 on voice send).",
        evidence: "server.js:4308"
    },
    "messages.voice_data": {
        requirement: "REQUIRED",
        impact: "Voice notes cannot be saved (500 on voice send).",
        evidence: "server.js:4308"
    },
    "messages.voice_mime": {
        requirement: "REQUIRED",
        impact: "Voice notes cannot be saved/played (500 on voice send).",
        evidence: "server.js:4308"
    },
    "messages.message_type": {
        requirement: "REQUIRED",
        impact: "Staff chat (admin <-> teacher messaging) fails with 500 and the unread badge breaks.",
        evidence: "server.js:12178, server.js:12250, server.js:12269"
    },

    /* --- exams --------------------------------------------------- */
    "exams.status": {
        requirement: "DEGRADED",
        impact: "Exam space falls back to a flat list: drafts cannot be hidden from other teachers and publish state is lost.",
        evidence: "server.js:5660 fallback (ER_BAD_FIELD_ERROR)"
    },
    "exams.updated_at": {
        requirement: "DEGRADED",
        impact: "'Recently updated' exam list falls back to created_at ordering.",
        evidence: "server.js:2488-2492 fallback"
    },
    "exams.exam_date": {
        requirement: "DEGRADED",
        impact: "Exam date is not saved (fallback UPDATE omits it); exam timetable still works.",
        evidence: "server.js:3798 fallback"
    },

    /* --- announcements ------------------------------------------- */
    "announcements.audience": {
        requirement: "REQUIRED",
        impact: "Notice board cannot target an audience; listing/saving notices fails.",
        evidence: "server.js:2564, server.js:2597"
    },
    "announcements.kind": {
        requirement: "REQUIRED",
        impact: "Notice vs event distinction is lost; listing fails.",
        evidence: "server.js:2564, server.js:2597"
    },
    "announcements.event_date": {
        requirement: "REQUIRED",
        impact: "Event dates on the notice board/dashboard calendar fail to save/read.",
        evidence: "server.js:2597, server.js:2655"
    },

    /* --- admission enquiries ------------------------------------- */
    "admission_enquiries.gender": {
        requirement: "REQUIRED",
        impact: "Admissions board (GET /admission-enquiries) selects the column unguarded -> 500, and admission letters lose it.",
        evidence: "server.js:7233 SELECT ... gender, date_of_birth"
    },
    "admission_enquiries.date_of_birth": {
        requirement: "REQUIRED",
        impact: "Admissions board 500s; admission cannot carry a date of birth.",
        evidence: "server.js:7233, server.js:7335"
    },
    "admission_enquiries.admitted_student_id": {
        requirement: "REQUIRED",
        impact: "Admissions board 500s; the admitted->student link is lost.",
        evidence: "server.js:7233, server.js:7308-7330"
    },
    "admission_enquiries.admitted_at": {
        requirement: "REQUIRED",
        impact: "Admissions board 500s; admission timestamp is lost.",
        evidence: "server.js:7233, server.js:7330"
    },

    /* --- subjects ------------------------------------------------ */
    "subjects.is_active": {
        requirement: "DEGRADED",
        impact: "Enable/disable subject is unavailable; every subject shows in dropdowns (explicit fallback).",
        evidence: "server.js:5907-5918 fallback"
    },

    /* --- tahfeedh ------------------------------------------------ */
    "tahfeedh.updated_by": {
        requirement: "REQUIRED",
        impact: "Saving Qur'an (tahfeedh) progress fails with 500 — the upsert writes updated_by.",
        evidence: "server.js:2251 (tahfeedh save uses the column); see route at /tahfeedh"
    },

    /* --- updated_at triggers ------------------------------------- */
    "function:set_updated_at": {
        requirement: "OPTIONAL",
        impact: "No trigger function: updated_at columns are not maintained automatically.",
        evidence: "server.js:12411"
    },

    /* --- seed / data statements ---------------------------------- */
    "data:fee_types": {
        requirement: "OPTIONAL",
        impact: "The three default fee types would be missing on a brand-new database; existing rows are never touched.",
        evidence: "server.js:2039 INSERT ... ON CONFLICT DO NOTHING"
    },
    "data:fee_structure2": {
        requirement: "OPTIONAL",
        impact: "One-time copy of the v1 fee structure into fee_structure2; ON CONFLICT DO NOTHING never overwrites.",
        evidence: "server.js:2044"
    },
    "data:push_keys": {
        requirement: "OPTIONAL",
        impact: "If VAPID_* env vars are not set, web-push keys are not generated and push stays disabled (logged at boot).",
        evidence: "server.js:5444 pushInit"
    },
    "unique:attendance(student_id,att_date)": {
        requirement: "OPTIONAL",
        impact: "Without it a pupil could be marked twice on one day; the task deliberately refuses to add it when duplicates already exist.",
        evidence: "server.js:8330-8352 ensureAttendanceDayKey"
    }
};

const TABLE_TRIGGERS = [
    "arabic_timetable_settings", "calendars", "class_teacher_signatures", "exams",
    "fee_structure", "fee_structure2", "result_publish", "school_settings",
    "signatures", "student_health", "tahfeedh", "term_remarks", "transport_assignments"
];

/* The attendance boot task logs a placeholder, not real SQL; expand it. */
const ATTENDANCE_PLACEHOLDER = "ALTER TABLE attendance";
/* Types copied verbatim from ensureAttendanceSchema() in server.js so the
   emitted SQL is valid and identical to what the app would run. */
const ATTENDANCE_COLUMNS = [
    ["student_id", "CITEXT NOT NULL DEFAULT ''"],
    ["class_name", "CITEXT NOT NULL DEFAULT ''"],
    ["att_date", "DATE NULL"],
    ["status", "VARCHAR(32) NOT NULL DEFAULT 'present'"],
    ["marked_by", "VARCHAR(100) NULL"]
];

function meta(key, fallback) {
    const entry = CATALOG[key];
    if (entry) return entry;
    return Object.assign({
        requirement: "UNREVIEWED",
        impact: "Not yet reviewed — treat as REQUIRED and verify before applying.",
        evidence: "no catalog entry"
    }, fallback || {});
}

/* ---------------- DDL parsing: what CREATE already declares -------- */
function parseCreateDdl(executed) {
    /* table -> Set(columns) from CREATE TABLE IF NOT EXISTS <t> ( ... ) */
    const tables = new Map();
    const indexNames = new Set();
    for (const item of executed || []) {
        const sql = String(item.sql || "");
        const createRe = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"?([a-zA-Z0-9_]+)"?\s*\(([\s\S]*?)\)\s*(?:;|$)/i;
        const m = createRe.exec(sql);
        if (m) {
            const table = m[1].toLowerCase();
            // Remove SQL comments first: a /* ... */ block that sits just
            // before a column would otherwise be glued to that column and
            // hide it from the column parser.
            const body = m[2]
                .replace(/\/\*[\s\S]*?\*\//g, " ")
                .replace(/--[^\n]*/g, " ");
            const columns = tables.get(table) || new Set();
            // split top-level commas
            let depth = 0, current = "";
            const parts = [];
            for (const ch of body) {
                if (ch === "(") depth++;
                if (ch === ")") depth--;
                if (ch === "," && depth === 0) { parts.push(current); current = ""; continue; }
                current += ch;
            }
            if (current.trim()) parts.push(current);
            for (const part of parts) {
                const trimmed = part.trim();
                if (/^(CONSTRAINT|PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK)\b/i.test(trimmed)) continue;
                const col = /^"?([a-zA-Z0-9_]+)"?\s+/.exec(trimmed);
                if (col) columns.add(col[1].toLowerCase());
            }
            tables.set(table, columns);
        }
        const idxRe = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+"?([a-zA-Z0-9_]+)"?/gi;
        let im;
        while ((im = idxRe.exec(sql)) !== null) indexNames.add(im[1].toLowerCase());
    }
    return { tables, indexNames };
}

/* ---------------- statement parsing ------------------------------- */
function buildChecks(capture) {
    const { tables, indexNames } = parseCreateDdl(capture.executed);
    const checks = [];
    const seen = new Set();

    function push(check) {
        if (seen.has(check.id)) return;
        seen.add(check.id);
        checks.push(check);
    }

    const skipped = Array.isArray(capture.skipped) ? capture.skipped : [];
    for (const entry of skipped) {
        const task = entry.task || "(unknown task)";
        const sql = String(entry.sql || "").trim();

        let m = /^ALTER\s+TABLE\s+"?([a-zA-Z0-9_]+)"?\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+"?([a-zA-Z0-9_]+)"?/i.exec(sql);
        if (m) {
            const table = m[1].toLowerCase(), column = m[2].toLowerCase();
            const id = table + "." + column;
            const info = meta(id);
            push({
                id, task, statement: sql, kind: "column", table, name: column,
                inCreateDdl: tables.has(table) ? tables.get(table).has(column) : false,
                tableInCreateDdl: tables.has(table),
                requirement: info.requirement, impact: info.impact, evidence: info.evidence
            });
            continue;
        }

        m = /^ALTER\s+TABLE\s+"?([a-zA-Z0-9_]+)"?\s+ALTER\s+COLUMN\s+"?([a-zA-Z0-9_]+)"?\s+SET\s+DEFAULT/i.exec(sql);
        if (m) {
            const table = m[1].toLowerCase(), column = m[2].toLowerCase();
            const id = table + "." + column + ".default";
            push({
                id, task, statement: sql, kind: "column_default", table, name: column,
                inCreateDdl: true, tableInCreateDdl: true,
                requirement: "OPTIONAL",
                impact: "Only changes the default for NEW rows; existing rows are untouched.",
                evidence: "server.js:2130"
            });
            continue;
        }

        m = /^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+"?([a-zA-Z0-9_]+)"?/i.exec(sql);
        if (m) {
            const name = m[1].toLowerCase();
            const id = "function:" + name;
            const info = meta(id);
            push({
                id, task, statement: sql, kind: "function", table: null, name,
                inCreateDdl: false, tableInCreateDdl: false,
                requirement: info.requirement, impact: info.impact, evidence: info.evidence
            });
            continue;
        }

        m = /^CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+"?([a-zA-Z0-9_]+)"?[\s\S]*?\bON\s+"?([a-zA-Z0-9_]+)"?/i.exec(sql);
        if (m) {
            const name = m[1].toLowerCase(), table = m[2].toLowerCase();
            const id = "trigger:" + name;
            push({
                id, task, statement: sql, kind: "trigger", table, name,
                inCreateDdl: false, tableInCreateDdl: tables.has(table),
                requirement: "OPTIONAL",
                impact: "updated_at on " + table + " is not refreshed on UPDATE; " +
                    "list ordering that relies on it shows the creation time instead.",
                evidence: "server.js:12421"
            });
            continue;
        }

        if (/^INSERT\s+INTO\s+fee_types\b/i.test(sql)) {
            push({ id: "data:fee_types", task, statement: sql, kind: "data", table: "fee_types", name: "seed",
                inCreateDdl: true, tableInCreateDdl: true, ...meta("data:fee_types") });
            continue;
        }
        if (/^INSERT\s+INTO\s+fee_structure2\b/i.test(sql)) {
            push({ id: "data:fee_structure2", task, statement: sql, kind: "data", table: "fee_structure2", name: "copy",
                inCreateDdl: true, tableInCreateDdl: true, ...meta("data:fee_structure2") });
            continue;
        }
        if (/^INSERT\s+INTO\s+push_keys\b/i.test(sql)) {
            push({ id: "data:push_keys", task, statement: sql, kind: "data", table: "push_keys", name: "vapid",
                inCreateDdl: true, tableInCreateDdl: true, ...meta("data:push_keys") });
            continue;
        }
        if (sql.toUpperCase() === ATTENDANCE_PLACEHOLDER.toUpperCase()) {
            for (const entry of ATTENDANCE_COLUMNS) {
                const column = entry[0];
                const columnType = entry[1];
                push({
                    id: "attendance." + column, task,
                    statement: "ALTER TABLE attendance ADD COLUMN IF NOT EXISTS " + column + " " + columnType,
                    kind: "column", table: "attendance", name: column,
                    inCreateDdl: tables.has("attendance") ? tables.get("attendance").has(column) : false,
                    tableInCreateDdl: tables.has("attendance"),
                    requirement: "REQUIRED",
                    impact: "Marking attendance fails; the register and reports cannot read the column.",
                    evidence: "server.js:8372-8383 ensureAttendanceSchema"
                });
            }
            push({
                id: "unique:attendance(student_id,att_date)", task,
                statement: "ALTER TABLE attendance ADD CONSTRAINT uniq_student_day UNIQUE (student_id, att_date)",
                kind: "unique", table: "attendance", name: "uniq_student_day",
                columns: ["student_id", "att_date"],
                inCreateDdl: true, tableInCreateDdl: true,
                ...meta("unique:attendance(student_id,att_date)")
            });
            continue;
        }

        push({
            id: "unclassified:" + sql.slice(0, 60), task, statement: sql, kind: "unclassified",
            table: null, name: null, inCreateDdl: false, tableInCreateDdl: false,
            requirement: "UNREVIEWED",
            impact: "Statement was not recognised by the manifest parser.",
            evidence: "scripts/lib/migration-manifest.js"
        });
    }
    return { checks, tables, indexNames };
}

/* ---------------- additive-only statement review ------------------- */
const ALLOWED_STATEMENTS = [
    /^ALTER\s+TABLE\s+"?[a-zA-Z0-9_]+"?\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+/i,
    /^ALTER\s+TABLE\s+"?[a-zA-Z0-9_]+"?\s+ALTER\s+COLUMN\s+"?[a-zA-Z0-9_]+"?\s+SET\s+DEFAULT\s+/i,
    /^CREATE\s+OR\s+REPLACE\s+FUNCTION\s+/i,
    /^CREATE\s+FUNCTION\s+/i,
    /^ALTER\s+TABLE\s+"?[a-zA-Z0-9_]+"?\s+ADD\s+CONSTRAINT\s+"?[a-zA-Z0-9_]+"?\s+UNIQUE\s*\(/i,
    /^INSERT\s+INTO\s+"?(fee_types|fee_structure2)"?\s/i
];
const FORBIDDEN_STATEMENTS =
    /\b(DROP|TRUNCATE|DELETE|UPDATE|GRANT|REVOKE|SET\s+NOT\s+NULL|ALTER\s+COLUMN\s+"?[a-zA-Z0-9_]+"?\s+TYPE)\b/i;
/* The one trigger shape this project creates.  "BEFORE UPDATE ON" is why a
   CREATE TRIGGER cannot simply be scanned for the word UPDATE. */
const TRIGGER_SHAPE =
    /^CREATE\s+TRIGGER\s+"?[a-zA-Z0-9_]+"?\s+BEFORE\s+UPDATE\s+ON\s+"?[a-zA-Z0-9_]+"?\s+FOR\s+EACH\s+ROW\s+EXECUTE\s+(?:FUNCTION|PROCEDURE)\s+"?set_updated_at"?\s*\(\s*\)\s*;?$/i;

function reviewStatement(sql) {
    const text = String(sql).trim();
    if (/^CREATE\s+(OR\s+REPLACE\s+)?TRIGGER\s/i.test(text)) {
        return TRIGGER_SHAPE.test(text) ? null : "trigger statement is not the reviewed updated_at trigger shape";
    }
    if (FORBIDDEN_STATEMENTS.test(text)) return "contains a destructive or data-changing keyword";
    if (!ALLOWED_STATEMENTS.some((re) => re.test(text))) return "not a recognised additive statement";
    return null;
}

module.exports = {
    CATALOG,
    TABLE_TRIGGERS,
    ATTENDANCE_COLUMNS,
    ALLOWED_STATEMENTS,
    TRIGGER_SHAPE,
    buildChecks,
    parseCreateDdl,
    reviewStatement
};
