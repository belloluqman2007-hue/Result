-- ============================================================================
-- AMS (Ameenullah School) - additive production schema, generated 2026-12-29
-- ----------------------------------------------------------------------------
-- Why this file exists
--   The application skips these statements at boot in production, because the
--   policy in migration-policy.js refuses ALTER/INSERT/backfill work unless
--   ALLOW_LEGACY_SCHEMA_MIGRATIONS=true.  That flag is NOT enabled: it would
--   also re-run every data statement the policy is there to stop.
--
-- What this file does
--   It contains only additive, idempotent statements - ADD COLUMN IF NOT
--   EXISTS, SET DEFAULT, CREATE FUNCTION, CREATE TRIGGER and two seed
--   INSERTs that use ON CONFLICT DO NOTHING.  There is no DROP, no TRUNCATE,
--   no DELETE, no UPDATE, no column type change and no NOT NULL tightening.
--   Existing rows are never rewritten and no school record is touched.
--
-- Safety
--   1. Take and verify a backup first:  node scripts/verify-backup.js
--   2. Check what is actually missing:  node scripts/prod-schema-audit.js
--   3. Prefer the guarded applier:      node scripts/apply-prod-migrations.js --apply --confirm <db>
--   4. If you run this by hand, run it inside a transaction and keep the
--      statement_timeout short so a busy table is never locked for long:
--         BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='60s';
--         ... statements ... COMMIT;
--
-- Every statement is idempotent: running the file twice is safe, and running
-- it on a database that already has everything changes nothing.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- boot task: student profile columns
-- ----------------------------------------------------------------------------
-- object : students.parent_name
-- need   : REQUIRED - POST /portal/profile (parent 'my details' save) fails with 500; parent notification list still works.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_name VARCHAR(255) NULL;

-- object : students.parent_phone
-- need   : REQUIRED - POST /portal/profile fails; the parent-notification list SELECTs parent_phone unguarded.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_phone VARCHAR(50) NULL;

-- object : students.address
-- need   : REQUIRED - POST /portal/profile fails; report cards/id cards fall back to a blank address.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE students ADD COLUMN IF NOT EXISTS address VARCHAR(255) NULL;

-- ----------------------------------------------------------------------------
-- boot task: student status columns
-- ----------------------------------------------------------------------------
-- object : students.status
-- need   : REQUIRED - Parent notification (class / all parents) and the active-student list fail with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE students ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active';

-- object : students.status_date
-- need   : DEGRADED - POST /student-status answers 503 'not available on this database yet'; withdraw/graduate cannot be recorded.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE students ADD COLUMN IF NOT EXISTS status_date DATE NULL;

-- ----------------------------------------------------------------------------
-- boot task: pack 15 finance schema
-- ----------------------------------------------------------------------------
-- object : fee_payments.fee_type
-- need   : DEGRADED - Fee payments are recorded as 'School Fee' only; per-type balances (v2) break.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE fee_payments ADD COLUMN IF NOT EXISTS fee_type CITEXT NOT NULL DEFAULT 'School Fee';

-- object : school_settings.due_day
-- need   : DEGRADED - Late-fee day alert uses the default 10th; settings page falls back to the v1 columns.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE school_settings ADD COLUMN IF NOT EXISTS due_day INT NOT NULL DEFAULT 10;

-- object : school_settings.current_term
-- need   : DEGRADED - Dashboard 'current term' banner/settings fall back to defaults.
ALTER TABLE school_settings ADD COLUMN IF NOT EXISTS current_term VARCHAR(50) NOT NULL DEFAULT '1st Term';

-- object : data:fee_types
-- need   : OPTIONAL - The three default fee types would be missing on a brand-new database; existing rows are never touched.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
INSERT INTO fee_types (name) VALUES ('School Fee'), ('Developmental Fee'), ('Exam Fee') ON CONFLICT DO NOTHING;

-- object : data:fee_structure2
-- need   : OPTIONAL - One-time copy of the v1 fee structure into fee_structure2; ON CONFLICT DO NOTHING never overwrites.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
INSERT INTO fee_structure2 (fee_type, class_name, term, session, amount)
        SELECT 'School Fee', class_name, term, session, amount FROM fee_structure ON CONFLICT DO NOTHING;

-- ----------------------------------------------------------------------------
-- boot task: pack 17 receipt schema
-- ----------------------------------------------------------------------------
-- object : fee_payments.receipt_path
-- need   : DEGRADED - Receipt photos cannot be attached to a payment.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE fee_payments ADD COLUMN IF NOT EXISTS receipt_path VARCHAR(255) NULL;

-- ----------------------------------------------------------------------------
-- boot task: pack 20 upload schema
-- ----------------------------------------------------------------------------
-- object : signatures.signature_data
-- need   : DEGRADED - Principal/teacher signature has no database copy; lost when the Render disk is wiped.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE signatures ADD COLUMN IF NOT EXISTS signature_data BYTEA NULL;

-- object : class_teacher_signatures.signature_data
-- need   : DEGRADED - Per-class signature has no database copy (same loss as above).
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE class_teacher_signatures ADD COLUMN IF NOT EXISTS signature_data BYTEA NULL;

-- object : students.photo_data
-- need   : DEGRADED - Photos are only on the ephemeral Render disk, so student photos are lost on redeploy (DB copy cannot be written).
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE students ADD COLUMN IF NOT EXISTS photo_data BYTEA NULL;

-- object : students.city
-- need   : DEGRADED - Add/edit student cannot store city (the guarded upsert drops it).
ALTER TABLE students ADD COLUMN IF NOT EXISTS city VARCHAR(120) NULL;

-- object : students.state
-- need   : DEGRADED - Add/edit student cannot store state (guarded upsert).
ALTER TABLE students ADD COLUMN IF NOT EXISTS state VARCHAR(120) NULL;

-- object : students.country
-- need   : DEGRADED - Add/edit student cannot store country (guarded upsert).
ALTER TABLE students ADD COLUMN IF NOT EXISTS country VARCHAR(120) NULL;

-- object : payment_submissions.evidence_data
-- need   : DEGRADED - Payment evidence has no database copy.
ALTER TABLE payment_submissions ADD COLUMN IF NOT EXISTS evidence_data BYTEA NULL;

-- object : fee_payments.receipt_data
-- need   : DEGRADED - Receipt photo has no database copy (lost when the Render disk is wiped).
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE fee_payments ADD COLUMN IF NOT EXISTS receipt_data BYTEA NULL;

-- ----------------------------------------------------------------------------
-- boot task: pack 85 health schema
-- ----------------------------------------------------------------------------
-- object : student_health.height_cm
-- need   : REQUIRED - Saving a health record fails with 500 (whole INSERT lists the column).
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS height_cm DECIMAL(5,2) NULL;

-- object : student_health.weight_kg
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS weight_kg DECIMAL(5,2) NULL;

-- object : student_health.bmi
-- need   : REQUIRED - Saving a health record fails with 500 (BMI is also computed server-side).
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS bmi DECIMAL(4,1) NULL;

-- object : student_health.genotype
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS genotype VARCHAR(10) DEFAULT '';

-- object : student_health.doctor_name
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS doctor_name VARCHAR(160) DEFAULT '';

-- object : student_health.doctor_phone
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS doctor_phone VARCHAR(60) DEFAULT '';

-- object : student_health.insurance_no
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS insurance_no VARCHAR(120) DEFAULT '';

-- object : student_health.current_medications
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS current_medications TEXT;

-- object : student_health.last_checkup
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS last_checkup DATE NULL;

-- object : student_health.special_needs
-- need   : REQUIRED - Saving a health record fails with 500.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE student_health ADD COLUMN IF NOT EXISTS special_needs TEXT;

-- ----------------------------------------------------------------------------
-- boot task: exam space schema
-- ----------------------------------------------------------------------------
-- object : exams.status
-- need   : DEGRADED - Exam space falls back to a flat list: drafts cannot be hidden from other teachers and publish state is lost.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE exams ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'published';

-- object : exams.status.default
-- need   : OPTIONAL - Only changes the default for NEW rows; existing rows are untouched.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE exams ALTER COLUMN status SET DEFAULT 'draft';

-- object : exams.updated_at
-- need   : DEGRADED - 'Recently updated' exam list falls back to created_at ordering.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE exams ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

-- ----------------------------------------------------------------------------
-- boot task: pack 22 announcement schema
-- ----------------------------------------------------------------------------
-- object : announcements.audience
-- need   : REQUIRED - Notice board cannot target an audience; listing/saving notices fails.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS audience VARCHAR(16) NOT NULL DEFAULT 'general';

-- object : announcements.kind
-- need   : REQUIRED - Notice vs event distinction is lost; listing fails.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'announcement';

-- object : announcements.event_date
-- need   : REQUIRED - Event dates on the notice board/dashboard calendar fail to save/read.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS event_date DATE NULL;

-- object : exams.exam_date
-- need   : DEGRADED - Exam date is not saved (fallback UPDATE omits it); exam timetable still works.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE exams ADD COLUMN IF NOT EXISTS exam_date DATE NULL;

-- ----------------------------------------------------------------------------
-- boot task: pack 23 messaging schema
-- ----------------------------------------------------------------------------
-- object : students.portal_password
-- need   : REQUIRED - Setting a custom parent-portal password fails with 500; portal login falls back to surname-only.
ALTER TABLE students ADD COLUMN IF NOT EXISTS portal_password VARCHAR(255) NULL;

-- ----------------------------------------------------------------------------
-- boot task: pack 28 messaging schema
-- ----------------------------------------------------------------------------
-- object : messages.thread
-- need   : REQUIRED - Parent/teacher chat cannot filter or store threads (500 on chat list).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS thread VARCHAR(8) NOT NULL DEFAULT 'admin';

-- object : messages.kind
-- need   : REQUIRED - Voice-note vs text messages cannot be distinguished (500 on chat list).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind VARCHAR(8) NOT NULL DEFAULT 'text';

-- object : messages.duration
-- need   : REQUIRED - Voice-note duration cannot be stored (500 on voice send).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS duration INT NULL;

-- object : messages.voice_data
-- need   : REQUIRED - Voice notes cannot be saved (500 on voice send).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS voice_data BYTEA NULL;

-- object : messages.voice_mime
-- need   : REQUIRED - Voice notes cannot be saved/played (500 on voice send).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS voice_mime VARCHAR(64) NULL;

-- ----------------------------------------------------------------------------
-- boot task: pack 86 staff message schema
-- ----------------------------------------------------------------------------
-- object : messages.message_type
-- need   : REQUIRED - Staff chat (admin <-> teacher messaging) fails with 500 and the unread badge breaks.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS message_type VARCHAR(20) NOT NULL DEFAULT 'parent';

-- ----------------------------------------------------------------------------
-- boot task: pack 37 admission schema
-- ----------------------------------------------------------------------------
-- object : admission_enquiries.gender
-- need   : REQUIRED - Admissions board (GET /admission-enquiries) selects the column unguarded -> 500, and admission letters lose it.
ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS gender VARCHAR(10) NULL;

-- object : admission_enquiries.date_of_birth
-- need   : REQUIRED - Admissions board 500s; admission cannot carry a date of birth.
ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS date_of_birth DATE NULL;

-- object : admission_enquiries.admitted_student_id
-- need   : REQUIRED - Admissions board 500s; the admitted->student link is lost.
ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS admitted_student_id VARCHAR(64) NULL;

-- object : admission_enquiries.admitted_at
-- need   : REQUIRED - Admissions board 500s; admission timestamp is lost.
ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS admitted_at TIMESTAMP NULL DEFAULT NULL;

-- ----------------------------------------------------------------------------
-- boot task: subject active column
-- ----------------------------------------------------------------------------
-- object : subjects.is_active
-- need   : DEGRADED - Enable/disable subject is unavailable; every subject shows in dropdowns (explicit fallback).
ALTER TABLE subjects ADD COLUMN IF NOT EXISTS is_active SMALLINT NOT NULL DEFAULT 1;

-- ----------------------------------------------------------------------------
-- boot task: attendance schema
-- ----------------------------------------------------------------------------
-- object : attendance.student_id
-- need   : REQUIRED - Marking attendance fails; the register and reports cannot read the column.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS student_id CITEXT NOT NULL DEFAULT '';

-- object : attendance.class_name
-- need   : REQUIRED - Marking attendance fails; the register and reports cannot read the column.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS class_name CITEXT NOT NULL DEFAULT '';

-- object : attendance.att_date
-- need   : REQUIRED - Marking attendance fails; the register and reports cannot read the column.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS att_date DATE NULL;

-- object : attendance.status
-- need   : REQUIRED - Marking attendance fails; the register and reports cannot read the column.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'present';

-- object : attendance.marked_by
-- need   : REQUIRED - Marking attendance fails; the register and reports cannot read the column.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS marked_by VARCHAR(100) NULL;

-- object : unique:attendance(student_id,att_date)
-- need   : OPTIONAL - Without it a pupil could be marked twice on one day; the task deliberately refuses to add it when duplicates already exist.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
-- Only added when an equivalent unique index is absent AND the table has no
-- duplicate pupil/day rows. A duplicate pair must be reviewed by a human:
-- this file never deletes attendance rows.
DO $ams$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_index ix
        JOIN pg_class t ON t.oid = ix.indrelid
        WHERE t.relname = 'attendance' AND ix.indisunique
          AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
                 FROM unnest(ix.indkey) AS k(attnum)
                 JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum)
              = ARRAY['att_date', 'student_id']
    ) AND NOT EXISTS (
        SELECT 1 FROM attendance GROUP BY student_id, att_date HAVING count(*) > 1
    ) THEN
        EXECUTE 'ALTER TABLE attendance ADD CONSTRAINT uniq_student_day UNIQUE (student_id, att_date)';
    END IF;
END $ams$;

-- ----------------------------------------------------------------------------
-- boot task: tahfeedh schema
-- ----------------------------------------------------------------------------
-- object : tahfeedh.updated_by
-- need   : REQUIRED - Saving Qur'an (tahfeedh) progress fails with 500 — the upsert writes updated_by.
-- note   : the current CREATE TABLE statement already declares this column,
--          so it is only missing on a database older than that DDL.
ALTER TABLE tahfeedh ADD COLUMN IF NOT EXISTS updated_by VARCHAR(64) NULL;

-- ----------------------------------------------------------------------------
-- boot task: updated_at triggers
-- ----------------------------------------------------------------------------
-- object : function:set_updated_at
-- need   : OPTIONAL - No trigger function: updated_at columns are not maintained automatically.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                   WHERE p.proname = 'set_updated_at' AND n.nspname = current_schema()) THEN
        EXECUTE 'CREATE FUNCTION set_updated_at() RETURNS trigger AS $$ BEGIN NEW.updated_at = CURRENT_TIMESTAMP; RETURN NEW; END $$ LANGUAGE plpgsql';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_arabic_timetable_settings
-- need   : OPTIONAL - updated_at on arabic_timetable_settings is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_arabic_timetable_settings' AND c.relname = 'arabic_timetable_settings'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_arabic_timetable_settings BEFORE UPDATE ON "arabic_timetable_settings" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_calendars
-- need   : OPTIONAL - updated_at on calendars is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_calendars' AND c.relname = 'calendars'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_calendars BEFORE UPDATE ON "calendars" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_class_teacher_signatures
-- need   : OPTIONAL - updated_at on class_teacher_signatures is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_class_teacher_signatures' AND c.relname = 'class_teacher_signatures'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_class_teacher_signatures BEFORE UPDATE ON "class_teacher_signatures" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_exams
-- need   : OPTIONAL - updated_at on exams is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_exams' AND c.relname = 'exams'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_exams BEFORE UPDATE ON "exams" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_fee_structure
-- need   : OPTIONAL - updated_at on fee_structure is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_fee_structure' AND c.relname = 'fee_structure'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_fee_structure BEFORE UPDATE ON "fee_structure" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_fee_structure2
-- need   : OPTIONAL - updated_at on fee_structure2 is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_fee_structure2' AND c.relname = 'fee_structure2'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_fee_structure2 BEFORE UPDATE ON "fee_structure2" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_result_publish
-- need   : OPTIONAL - updated_at on result_publish is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_result_publish' AND c.relname = 'result_publish'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_result_publish BEFORE UPDATE ON "result_publish" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_school_settings
-- need   : OPTIONAL - updated_at on school_settings is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_school_settings' AND c.relname = 'school_settings'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_school_settings BEFORE UPDATE ON "school_settings" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_signatures
-- need   : OPTIONAL - updated_at on signatures is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_signatures' AND c.relname = 'signatures'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_signatures BEFORE UPDATE ON "signatures" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_student_health
-- need   : OPTIONAL - updated_at on student_health is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_student_health' AND c.relname = 'student_health'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_student_health BEFORE UPDATE ON "student_health" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_tahfeedh
-- need   : OPTIONAL - updated_at on tahfeedh is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_tahfeedh' AND c.relname = 'tahfeedh'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_tahfeedh BEFORE UPDATE ON "tahfeedh" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_term_remarks
-- need   : OPTIONAL - updated_at on term_remarks is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_term_remarks' AND c.relname = 'term_remarks'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_term_remarks BEFORE UPDATE ON "term_remarks" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- object : trigger:trg_set_updated_at_transport_assignments
-- need   : OPTIONAL - updated_at on transport_assignments is not refreshed on UPDATE; list ordering that relies on it shows the creation time instead.
DO $ams$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                   WHERE t.tgname = 'trg_set_updated_at_transport_assignments' AND c.relname = 'transport_assignments'
                     AND NOT t.tgisinternal) THEN
        EXECUTE 'CREATE TRIGGER trg_set_updated_at_transport_assignments BEFORE UPDATE ON "transport_assignments" FOR EACH ROW EXECUTE FUNCTION set_updated_at()';
    END IF;
END $ams$;

-- ----------------------------------------------------------------------------
-- Optional, not included above: web-push VAPID identity.
-- The app creates it on boot only when the legacy flag is on.  Either set
-- VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in the environment, or leave web push
-- disabled.  Do not invent keys here.
-- ----------------------------------------------------------------------------
