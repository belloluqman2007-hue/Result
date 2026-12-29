# Production migration audit — Render log warnings

**Date:** 2026-12-29 · **Branch:** `arena/a782c9c5-result`
**Scope:** every boot migration that production is skipping, whether it is already applied, what is genuinely missing, the safe plan to close the gap, the PostgreSQL 53300 connection question, and homepage/login/dashboard verification.

---

## 1. Verdict at a glance

| Question | Answer |
|---|---|
| How many migrations does production skip? | **65 statements** across **17 boot tasks** (they expand to **70 auditable objects**) |
| Are they all skipped for the same reason? | No. See §4 — two very different groups |
| How many are already satisfied by the schema? | **53 of 70** objects are guaranteed by the current `CREATE TABLE` DDL, so on any database whose tables were created by this code they already exist and the `ALTER` is a no-op |
| Genuinely additive (not provided by any `CREATE`) | **17 columns** + **1 function** + **13 triggers** |
| Of the genuinely additive ones, how many break a route today? | **11 columns** (3 unguarded features → HTTP 500, proven in §8) |
| Must `ALLOW_LEGACY_SCHEMA_MIGRATIONS` be turned on? | **No — and it should not be.** A reviewed, additive, backup-gated migration is provided instead (§6) |
| Is a backup available? | **No verified backup exists yet.** The gate refuses to migrate without one; §7 shows the two accepted ways to satisfy it |
| Was 53300 (connection exhaustion) fixed? | **Yes for a single instance** — measured: the app never opens more than its 5-connection pool, boot uses exactly 1 connection, and everything returns to 0 when idle (§9). Residual risk is a *second* deployment (Render + Railway) sharing the same database |
| Is the app fully operational? | **Locally: yes** — homepage, login and dashboard pass 18/18 checks after the additive migration. **Production: cannot be asserted from this environment** (no DATABASE_URL, no access to Render or the live site). §8 gives the three commands that confirm it in ~2 minutes |

> **Honest scope note.** This sandbox has no production credentials and no network route to Render or to the database host (only github/npm/pypi are reachable). Everything below that says "production" is therefore *derived* from the code, the repository history in `CHANGES.md`, and a **real PostgreSQL 16 database** in which I rebuilt both the current schema and a faithful pre-migration copy. The tooling in §7–§8 is what turns those derivations into confirmed facts — run it with the production `DATABASE_URL` and it will print the same tables, filled with production's own answers.

---

## 2. Why the warnings appear at all

`migration-policy.js` is deliberately strict in production:

```js
if (e.NODE_ENV !== "production" || e.ALLOW_LEGACY_SCHEMA_MIGRATIONS === "true") return true;
return !/^\s*(ALTER|DROP|TRUNCATE|UPDATE|DELETE|INSERT)\b/i.test(statement) &&
       !/^\s*CREATE\s+OR\s+REPLACE\b/i.test(statement) &&
       !/^\s*CREATE\s+(FUNCTION|TRIGGER)\b/i.test(statement);
```

So `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS` … run, and everything else is refused and logged once per statement, per boot. That is intended behaviour, not an error: the policy exists so a deploy cannot rewrite school data.

Two consequences worth knowing before reading the log:

1. **`CREATE TABLE IF NOT EXISTS` never adds a column.** Once a table exists, the DDL above it is a no-op, so for an *existing* database the skipped `ALTER`s are the only mechanism that can add a column.
2. **The log line is truncated to 120 characters** (`String(sql).replace(/\s+/g," ").slice(0,120)`), and the log does not name the owning boot task. Twelve of the 65 statements are cut off mid-statement in the Render log, and the union/trigger statements look identical to each other. The inventory below is therefore captured from the running code (`scripts/lib/boot-capture.js`), not scraped from the log.

---

## 3. How the inventory was produced (and why it can be trusted)

`scripts/lib/boot-capture.js` boots the **real `server.js`** with

* `NODE_ENV=production`, `ALLOW_LEGACY_SCHEMA_MIGRATIONS` unset,
* `./db` replaced by an in-memory stub (no database is touched),
* `express` replaced by a no-op app (no port is opened),
* `./migration-policy` wrapped so the **full** SQL of every refused statement is recorded (the log's 120-character excerpt is not enough).

Result: `startupState: "ready"`, 25 boot tasks, **65 refusals**, 67 permitted statements. `test/prod-migration-tools-test.js` pins this (65 / 17 tasks / 70 objects / 0 unparsed) so the inventory cannot silently drift.

The "already provided by DDL" column is computed by parsing the `CREATE TABLE` statements the same boot *did* run, and it was cross-checked against a real database: a database built only from the permitted `CREATE`s, compared with one where every migration ran, differs by **exactly the 17 columns** in §4.2 — no more, no less.

---

## 4. The complete inventory

### 4.1 Summary by category

| Category | Count | Meaning |
|---|---|---|
| Columns also declared in the current `CREATE TABLE` DDL | 34 | Exist on any database created/updated by this code; the `ALTER` is a harmless no-op |
| Columns **not** declared anywhere (`ALTER`-only) | 17 | Must exist for the app; 11 are REQUIRED, 6 DEGRADED |
| Column default change (`exams.status` → `'draft'`) | 1 | Affects new rows only |
| `updated_at` trigger function | 1 | PostgreSQL-era only — cannot have come from the MySQL schema |
| `updated_at` triggers | 13 | PostgreSQL-era only |
| Attendance unique key `(student_id, att_date)` | 1 | Guarded: the app refuses to add it if duplicates exist |
| Data seeds (`fee_types`, `fee_structure2` copy, VAPID identity) | 3 | `ON CONFLICT DO NOTHING`; never overwrite existing rows |

Requirement labels used below:

* **REQUIRED** — an unguarded SQL statement in a route fails (HTTP 500) without the object. Each label cites the exact line.
* **DEGRADED** — the code has an explicit fallback (`ER_BAD_FIELD_ERROR` retry, readiness flag, or 503), so the feature degrades instead of erroring.
* **OPTIONAL** — correctness/cosmetic only (trigger-maintained `updated_at`, seed rows).

### 4.2 The 17 columns that `CREATE TABLE` alone does not provide

These are the objects that matter. If production is missing anything, it is here.

| object | app needs it | what breaks without it | evidence |
|---|---|---|---|
| `admission_enquiries.gender` | REQUIRED | `GET /admission-enquiries` → **500** (whole admissions board) | `server.js:7233` |
| `admission_enquiries.date_of_birth` | REQUIRED | same 500; admission letters lose DOB | `server.js:7233`, `7335` |
| `admission_enquiries.admitted_student_id` | REQUIRED | same 500; admitted→student link lost | `server.js:7233`, `7308-7330` |
| `admission_enquiries.admitted_at` | REQUIRED | same 500; admission timestamp lost | `server.js:7233`, `7330` |
| `messages.thread` | REQUIRED | `GET /api/messages` → **500** (parent/teacher chat) | `server.js:4087-4094` |
| `messages.kind` | REQUIRED | same 500; voice vs text indistinguishable | `server.js:4094`, `4351` |
| `messages.duration` | REQUIRED | same 500; voice duration unreadable | `server.js:4094` |
| `messages.voice_data` | REQUIRED | voice-note send → 500 | `server.js:4308` |
| `messages.voice_mime` | REQUIRED | voice-note send/play → 500 | `server.js:4308`, `4351` |
| `messages.message_type` | REQUIRED | `GET/POST /api/staff-chat` → **500**; unread badge breaks | `server.js:12178`, `12250`, `12269` |
| `students.portal_password` | REQUIRED | setting a parent portal password → 500 (login falls back to surname) | `server.js:3906` |
| `students.city` | DEGRADED | add/edit student silently drops city | `server.js:6158` (guarded upsert) |
| `students.state` | DEGRADED | drops state | `server.js:6159` |
| `students.country` | DEGRADED | drops country | `server.js:6160` |
| `payment_submissions.evidence_data` | DEGRADED | payment proof has no DB copy (lost when Render's ephemeral disk is wiped) | `server.js:10108` via `queryImageSave` |
| `school_settings.current_term` | DEGRADED | "current term" banner/alert falls back to a default | `server.js:8789` |
| `subjects.is_active` | DEGRADED | enable/disable subjects unavailable (explicit fallback) | `server.js:5907-5918` |

### 4.3 Full statement list, grouped by boot task

Status column **"in CREATE DDL = yes"** means: the current `CREATE TABLE IF NOT EXISTS` for that table already declares the column, so the `ALTER` can only matter for a database older than that DDL.

### student profile columns (3)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 1 | `students.parent_name` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_name VARCHAR(255) NULL` | yes | REQUIRED |
| 2 | `students.parent_phone` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS parent_phone VARCHAR(50) NULL` | yes | REQUIRED |
| 3 | `students.address` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS address VARCHAR(255) NULL` | yes | REQUIRED |

### student status columns (2)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 4 | `students.status` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'active'` | yes | REQUIRED |
| 5 | `students.status_date` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS status_date DATE NULL` | yes | DEGRADED |

### pack 15 finance schema (5)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 6 | `fee_payments.fee_type` | `ALTER TABLE fee_payments ADD COLUMN IF NOT EXISTS fee_type CITEXT NOT NULL DEFAULT 'School Fee'` | yes | DEGRADED |
| 7 | `school_settings.due_day` | `ALTER TABLE school_settings ADD COLUMN IF NOT EXISTS due_day INT NOT NULL DEFAULT 10` | yes | DEGRADED |
| 8 | `school_settings.current_term` | `ALTER TABLE school_settings ADD COLUMN IF NOT EXISTS current_term VARCHAR(50) NOT NULL DEFAULT '1st Term'` | **no** | DEGRADED |
| 9 | `data:fee_types` | `INSERT INTO fee_types (name) VALUES ('School Fee'), ('Developmental Fee'), ('Exam Fee') ON CONFLICT DO NOTHING` | yes | OPTIONAL |
| 10 | `data:fee_structure2` | `INSERT INTO fee_structure2 (fee_type, class_name, term, session, amount) SELECT 'School Fee', class_name, term` | yes | OPTIONAL |

### pack 17 receipt schema (1)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 11 | `fee_payments.receipt_path` | `ALTER TABLE fee_payments ADD COLUMN IF NOT EXISTS receipt_path VARCHAR(255) NULL` | yes | DEGRADED |

### pack 20 upload schema (8)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 12 | `signatures.signature_data` | `ALTER TABLE signatures ADD COLUMN IF NOT EXISTS signature_data BYTEA NULL` | yes | DEGRADED |
| 13 | `class_teacher_signatures.signature_data` | `ALTER TABLE class_teacher_signatures ADD COLUMN IF NOT EXISTS signature_data BYTEA NULL` | yes | DEGRADED |
| 14 | `students.photo_data` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS photo_data BYTEA NULL` | yes | DEGRADED |
| 15 | `students.city` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS city VARCHAR(120) NULL` | **no** | DEGRADED |
| 16 | `students.state` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS state VARCHAR(120) NULL` | **no** | DEGRADED |
| 17 | `students.country` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS country VARCHAR(120) NULL` | **no** | DEGRADED |
| 18 | `payment_submissions.evidence_data` | `ALTER TABLE payment_submissions ADD COLUMN IF NOT EXISTS evidence_data BYTEA NULL` | **no** | DEGRADED |
| 19 | `fee_payments.receipt_data` | `ALTER TABLE fee_payments ADD COLUMN IF NOT EXISTS receipt_data BYTEA NULL` | yes | DEGRADED |

### pack 85 health schema (10)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 20 | `student_health.height_cm` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS height_cm DECIMAL(5,2) NULL` | yes | REQUIRED |
| 21 | `student_health.weight_kg` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS weight_kg DECIMAL(5,2) NULL` | yes | REQUIRED |
| 22 | `student_health.bmi` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS bmi DECIMAL(4,1) NULL` | yes | REQUIRED |
| 23 | `student_health.genotype` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS genotype VARCHAR(10) DEFAULT ''` | yes | REQUIRED |
| 24 | `student_health.doctor_name` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS doctor_name VARCHAR(160) DEFAULT ''` | yes | REQUIRED |
| 25 | `student_health.doctor_phone` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS doctor_phone VARCHAR(60) DEFAULT ''` | yes | REQUIRED |
| 26 | `student_health.insurance_no` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS insurance_no VARCHAR(120) DEFAULT ''` | yes | REQUIRED |
| 27 | `student_health.current_medications` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS current_medications TEXT` | yes | REQUIRED |
| 28 | `student_health.last_checkup` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS last_checkup DATE NULL` | yes | REQUIRED |
| 29 | `student_health.special_needs` | `ALTER TABLE student_health ADD COLUMN IF NOT EXISTS special_needs TEXT` | yes | REQUIRED |

### web push identity (1)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 30 | `data:push_keys` | `INSERT INTO push_keys (id, public_key, private_key) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING` | yes | OPTIONAL |

### exam space schema (3)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 31 | `exams.status` | `ALTER TABLE exams ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'published'` | yes | DEGRADED |
| 32 | `exams.status.default` | `ALTER TABLE exams ALTER COLUMN status SET DEFAULT 'draft'` | yes | OPTIONAL |
| 33 | `exams.updated_at` | `ALTER TABLE exams ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP` | yes | DEGRADED |

### pack 22 announcement schema (4)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 34 | `announcements.audience` | `ALTER TABLE announcements ADD COLUMN IF NOT EXISTS audience VARCHAR(16) NOT NULL DEFAULT 'general'` | yes | REQUIRED |
| 35 | `announcements.kind` | `ALTER TABLE announcements ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'announcement'` | yes | REQUIRED |
| 36 | `announcements.event_date` | `ALTER TABLE announcements ADD COLUMN IF NOT EXISTS event_date DATE NULL` | yes | REQUIRED |
| 37 | `exams.exam_date` | `ALTER TABLE exams ADD COLUMN IF NOT EXISTS exam_date DATE NULL` | yes | DEGRADED |

### pack 23 messaging schema (1)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 38 | `students.portal_password` | `ALTER TABLE students ADD COLUMN IF NOT EXISTS portal_password VARCHAR(255) NULL` | **no** | REQUIRED |

### pack 28 messaging schema (5)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 39 | `messages.thread` | `ALTER TABLE messages ADD COLUMN IF NOT EXISTS thread VARCHAR(8) NOT NULL DEFAULT 'admin'` | **no** | REQUIRED |
| 40 | `messages.kind` | `ALTER TABLE messages ADD COLUMN IF NOT EXISTS kind VARCHAR(8) NOT NULL DEFAULT 'text'` | **no** | REQUIRED |
| 41 | `messages.duration` | `ALTER TABLE messages ADD COLUMN IF NOT EXISTS duration INT NULL` | **no** | REQUIRED |
| 42 | `messages.voice_data` | `ALTER TABLE messages ADD COLUMN IF NOT EXISTS voice_data BYTEA NULL` | **no** | REQUIRED |
| 43 | `messages.voice_mime` | `ALTER TABLE messages ADD COLUMN IF NOT EXISTS voice_mime VARCHAR(64) NULL` | **no** | REQUIRED |

### pack 86 staff message schema (1)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 44 | `messages.message_type` | `ALTER TABLE messages ADD COLUMN IF NOT EXISTS message_type VARCHAR(20) NOT NULL DEFAULT 'parent'` | **no** | REQUIRED |

### pack 37 admission schema (4)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 45 | `admission_enquiries.gender` | `ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS gender VARCHAR(10) NULL` | **no** | REQUIRED |
| 46 | `admission_enquiries.date_of_birth` | `ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS date_of_birth DATE NULL` | **no** | REQUIRED |
| 47 | `admission_enquiries.admitted_student_id` | `ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS admitted_student_id VARCHAR(64) NULL` | **no** | REQUIRED |
| 48 | `admission_enquiries.admitted_at` | `ALTER TABLE admission_enquiries ADD COLUMN IF NOT EXISTS admitted_at TIMESTAMP NULL DEFAULT NULL` | **no** | REQUIRED |

### subject active column (1)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 49 | `subjects.is_active` | `ALTER TABLE subjects ADD COLUMN IF NOT EXISTS is_active SMALLINT NOT NULL DEFAULT 1` | **no** | DEGRADED |

### attendance schema (6)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 50 | `attendance.student_id` | `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS student_id CITEXT NOT NULL DEFAULT ''` | yes | REQUIRED |
| 51 | `attendance.class_name` | `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS class_name CITEXT NOT NULL DEFAULT ''` | yes | REQUIRED |
| 52 | `attendance.att_date` | `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS att_date DATE NULL` | yes | REQUIRED |
| 53 | `attendance.status` | `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'present'` | yes | REQUIRED |
| 54 | `attendance.marked_by` | `ALTER TABLE attendance ADD COLUMN IF NOT EXISTS marked_by VARCHAR(100) NULL` | yes | REQUIRED |
| 55 | `unique:attendance(student_id,att_date)` | `ALTER TABLE attendance ADD CONSTRAINT uniq_student_day UNIQUE (student_id, att_date)` | yes | OPTIONAL |

### tahfeedh schema (1)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 56 | `tahfeedh.updated_by` | `ALTER TABLE tahfeedh ADD COLUMN IF NOT EXISTS updated_by VARCHAR(64) NULL` | yes | REQUIRED |

### updated_at triggers (14)
| # | object | statement | in current CREATE DDL | app needs it |
|---|--------|-----------|----------------------|--------------|
| 57 | `function:set_updated_at` | `CREATE FUNCTION set_updated_at() RETURNS trigger AS $$ BEGIN NEW.updated_at = CURRENT_TIMESTAMP; RETURN NEW; E` | **no** | OPTIONAL |
| 58 | `trigger:trg_set_updated_at_arabic_timetable_settings` | `CREATE TRIGGER trg_set_updated_at_arabic_timetable_settings BEFORE UPDATE ON "arabic_timetable_settings" FOR E` | **no** | OPTIONAL |
| 59 | `trigger:trg_set_updated_at_calendars` | `CREATE TRIGGER trg_set_updated_at_calendars BEFORE UPDATE ON "calendars" FOR EACH ROW EXECUTE FUNCTION set_upd` | **no** | OPTIONAL |
| 60 | `trigger:trg_set_updated_at_class_teacher_signatures` | `CREATE TRIGGER trg_set_updated_at_class_teacher_signatures BEFORE UPDATE ON "class_teacher_signatures" FOR EAC` | **no** | OPTIONAL |
| 61 | `trigger:trg_set_updated_at_exams` | `CREATE TRIGGER trg_set_updated_at_exams BEFORE UPDATE ON "exams" FOR EACH ROW EXECUTE FUNCTION set_updated_at(` | **no** | OPTIONAL |
| 62 | `trigger:trg_set_updated_at_fee_structure` | `CREATE TRIGGER trg_set_updated_at_fee_structure BEFORE UPDATE ON "fee_structure" FOR EACH ROW EXECUTE FUNCTION` | **no** | OPTIONAL |
| 63 | `trigger:trg_set_updated_at_fee_structure2` | `CREATE TRIGGER trg_set_updated_at_fee_structure2 BEFORE UPDATE ON "fee_structure2" FOR EACH ROW EXECUTE FUNCTI` | **no** | OPTIONAL |
| 64 | `trigger:trg_set_updated_at_result_publish` | `CREATE TRIGGER trg_set_updated_at_result_publish BEFORE UPDATE ON "result_publish" FOR EACH ROW EXECUTE FUNCTI` | **no** | OPTIONAL |
| 65 | `trigger:trg_set_updated_at_school_settings` | `CREATE TRIGGER trg_set_updated_at_school_settings BEFORE UPDATE ON "school_settings" FOR EACH ROW EXECUTE FUNC` | **no** | OPTIONAL |
| 66 | `trigger:trg_set_updated_at_signatures` | `CREATE TRIGGER trg_set_updated_at_signatures BEFORE UPDATE ON "signatures" FOR EACH ROW EXECUTE FUNCTION set_u` | **no** | OPTIONAL |
| 67 | `trigger:trg_set_updated_at_student_health` | `CREATE TRIGGER trg_set_updated_at_student_health BEFORE UPDATE ON "student_health" FOR EACH ROW EXECUTE FUNCTI` | **no** | OPTIONAL |
| 68 | `trigger:trg_set_updated_at_tahfeedh` | `CREATE TRIGGER trg_set_updated_at_tahfeedh BEFORE UPDATE ON "tahfeedh" FOR EACH ROW EXECUTE FUNCTION set_updat` | **no** | OPTIONAL |
| 69 | `trigger:trg_set_updated_at_term_remarks` | `CREATE TRIGGER trg_set_updated_at_term_remarks BEFORE UPDATE ON "term_remarks" FOR EACH ROW EXECUTE FUNCTION s` | **no** | OPTIONAL |
| 70 | `trigger:trg_set_updated_at_transport_assignments` | `CREATE TRIGGER trg_set_updated_at_transport_assignments BEFORE UPDATE ON "transport_assignments" FOR EACH ROW ` | **no** | OPTIONAL |


---

## 5. Already applied vs genuinely missing

### 5.1 The evidence chain

1. **Every schema change in this inventory is old.** The packs that introduced these objects are all in `CHANGES.md` and all predate the PostgreSQL move: `subjects.is_active` (pack ~40s), `school_settings.current_term` (pack 15), `students.portal_password` (pack 23), `admission_enquiries.*` (pack 37/38), `messages.message_type` (pack 86), `students.city/state/country` + `payment_submissions.evidence_data` (pack 20), `student_health.*` (pack 85), `tahfeedh.updated_by` (its own `CREATE` already has it). The latest documented pack is 113 (2026-11-15); the PostgreSQL adapter is **not** documented in `CHANGES.md` at all, so the cutover happened after pack 113.
2. **Those packs ran against MySQL in production**, where this policy file did not exist yet, so every `ALTER` was applied (duplicate-column errors were swallowed by `isDuplicateSchemaError`).
3. **`scripts/migrate-mysql-to-pg.js` clones the live MySQL schema verbatim** — `information_schema.COLUMNS` per table, plus primary keys, uniques and secondary indexes, then all rows. So the PostgreSQL database started life with every column MySQL had.
4. **Therefore** the 34 DDL-backed columns *and* the 17 `ALTER`-only columns should already be present in production, and the seed rows (`fee_types`, `fee_structure2` copy, VAPID keys) should already exist.
5. **The exception is the trigger task.** `CREATE FUNCTION set_updated_at()` and the 13 `CREATE TRIGGER`s are PostgreSQL-only code written *after* the cutover, and the policy has refused them on every boot since. Nothing else in the repository can have created them, so **they are almost certainly the only genuinely missing objects** — which also means `updated_at` is not being refreshed on `UPDATE` in production (e.g. "recently edited exams" sorts by creation time).

### 5.2 What must be confirmed, and how

The one thing the repository cannot prove is production's actual column set. `scripts/prod-schema-audit.js` answers it per object, read-only:

```
DATABASE_URL=postgres://... node scripts/prod-schema-audit.js
```

It prints, for each of the 70 objects: present/absent, where it comes from, what breaks if absent, plus server version, database size, connection usage and (with `--fingerprint`) the row count of all 51 school tables. Exit codes: `0` nothing missing · `10` only optional · `20` degraded · `30` required missing.

**Expected outcome if §5.1 is right:** `53–56 present`, `13–14 triggers + function missing` (exit `10`). **If it reports required columns missing** (exit `30`), production is in the state I reproduced in §8 and the plan in §6 is exactly what is needed.

---

## 6. The safe, non-destructive migration plan

Nothing here needs `ALLOW_LEGACY_SCHEMA_MIGRATIONS`.

### Step 0 — freeze writes for the duration (optional, ~1 minute)
The migration is metadata-only (`ADD COLUMN` with a constant default does not rewrite rows on PostgreSQL 11+), so a full maintenance window is not required. If you want a belt-and-braces window, put the Render service in maintenance/scale-to-zero for the minute it takes.

### Step 1 — see what is missing (read-only)
```bash
DATABASE_URL=... node scripts/prod-schema-audit.js
```

### Step 2 — create *and verify* a backup
```bash
DATABASE_URL=... node scripts/verify-backup.js
```
Writes `backups/<db>-<timestamp>.dump` (custom format), proves it is readable by listing its `TABLE DATA` entries with `pg_restore`, records sha256 + per-table row counts, and writes a manifest. The migration refuses to run without a manifest younger than `AMS_BACKUP_MAX_AGE_HOURS` (default 24) whose checksum still matches. If the runtime has no `pg_dump`, see §7.

### Step 3 — dry run (default)
```bash
DATABASE_URL=... node scripts/apply-prod-migrations.js
```
Prints the exact statements that *would* run, the deferred ones, and the review result. No writes.

### Step 4 — apply
```bash
DATABASE_URL=... node scripts/apply-prod-migrations.js --apply --confirm <database-name>
```
One transaction, `pg_advisory_xact_lock` (two deploys cannot migrate at once), `lock_timeout 5s`, `statement_timeout 60s`, one statement at a time, and only for objects the audit reported missing. Before/after row counts of all 51 school tables are compared; any change outside the two documented seed inserts aborts. Finally it re-runs the audit and reports what remains.

### Step 5 — restart and verify
```bash
node scripts/verify-deployment.js --base https://result-cfn8.onrender.com \
     --user <admin> --password '<password>'
```

### What is applied, in plain terms

| Applied | Not applied | Why |
|---|---|---|
| `ADD COLUMN IF NOT EXISTS` for the missing columns (51 possible, only missing ones run) | No `DROP`, `TRUNCATE`, `DELETE`, `UPDATE` | not needed; the allow-list rejects them |
| `SET DEFAULT 'draft'` for `exams.status` | No `SET NOT NULL`, no type change | would rewrite/possibly fail on legacy rows |
| `CREATE FUNCTION set_updated_at()` + 13 `CREATE TRIGGER`, each guarded by an existence check | Attendance unique key **only if** no duplicate pupil/day rows exist | deleting duplicates would destroy records |
| `INSERT … ON CONFLICT DO NOTHING` for `fee_types` + the `fee_structure2` copy | VAPID identity (`push_keys`) | requires generated keys — set `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` instead |

### Rollback
* Schema-only additive changes need no rollback: the old code ignores the new columns. If you truly need to revert, `ALTER TABLE ... DROP COLUMN` only after restoring the dump.
* If a *data* problem is ever suspected: `pg_restore --clean --if-exists --no-owner -d "$DATABASE_URL" backups/<file>.dump` (the exact command is printed by every backup run, and the restore path was rehearsed in §8).
* Application rollback is independent: redeploying the previous build works with the migrated schema.

---

## 7. Backup gate — how to satisfy it when `pg_dump` is unavailable

Render's Node runtime does not ship the PostgreSQL client tools. Two accepted proofs, both recorded by `scripts/verify-backup.js`:

1. **Run the script where `pg_dump` exists** (your laptop or a workstation with the PostgreSQL client), pointing at production, then copy `backups/*.manifest.json` (+ the `.dump`) into the deployment/workspace. The apply step reads only the manifest.
2. **Attest a provider snapshot** created in the dashboard:
   ```bash
   DATABASE_URL=... node scripts/verify-backup.js \
     --attest-provider "Aiven PostgreSQL backup <id>, taken 2026-12-29 09:30 UTC, restore-tested by <who> on <when>"
   ```
   The gate requires a substantive note (≥10 chars) and records database identity, size and per-table row counts alongside it.

Either way the manifest binds *this database* to *this backup*: name, server version, size and row counts of all school tables. A stale or mismatched manifest fails the gate (`--max-age-hours`, default 24).

---

## 8. The PostgreSQL 53300 connection-exhaustion question

### 8.1 What the previous failure looked like

`CHANGES.md` (packs 63–69) documents the old behaviour: the adapter **replaced the whole pool** whenever a query hit `PROTOCOL_CONNECTION_LOST`, and the boot sequence could open **a new `pg.Client` per migration task**. On a small instance that means many short-lived backends plus stranded clients, and eventually `53300 too many clients already`. The startup manager would then retry the failing task, making it worse.

### 8.2 What the current code does — verified by measurement

| Property | Code | Measured |
|---|---|---|
| One pool per process, never replaced | `db.js:98` `const pool = new pg.Pool(poolConfig)`; `pool.on("error")` only logs | no pool churn under load |
| Bounded size | default 5, hard cap 20 (`DB_POOL_MAX`) | peak **6** backends (5 pool + 1 sampler) during 400 requests |
| Idle clients closed | `idleTimeoutMillis 10000`, `min: 0` | back to **0** backends after the idle timeout |
| Timeouts instead of hangs | `connectionTimeoutMillis 5000`, `query_timeout 15000`, `statement_timeout 30000` | no hung requests in the load test |
| Boot leases **one** connection at a time | `startup.js` runs tasks sequentially through `withConnection` → `pool.connect()` + `finally release` | **peak 1** backend for the whole boot (116/120 samples) |
| Skipped migrations open **no** connection at all | `runBootStatements` filters by policy *before* `withConnection` | 65 skips, 0 connections |
| No per-task `pg.Client` | `createStandaloneConnection()` leases from the pool | grep: no `new pg.Client` in app code |
| No leaked clients | `getConnection()` has no call sites in `server.js`; all boot work uses `withConnection` (released in `finally`, and `closeConnection` has a 2s guard) | test suite: "checked-out client is released on task failure" |
| 53300 is not retried | `isRetryable()` lists `53300`/`53400` and "too many clients" as non-retryable | `test/startup-test.js` asserts exactly one attempt |
| Graceful shutdown | `SIGTERM` → close HTTP → `connection.end()` | observed in every rehearsal run |

Load test (`node scripts/connection-budget-check.js --load`, 400 requests, 60 in flight, route `/school-settings`): 400×200, 0 errors, peak 6 backends, settles to 0. Crash-restart rehearsal: boot peak 1 backend.

### 8.3 Verdict on 53300

**Resolved for a single instance.** The app can no longer create an unbounded number of connections, cannot replace its pool, and cannot retry a connection-limit error into a storm.

Remaining risks, in order:

1. **Two deployments, one database.** `server.js` and `.env.example` say the same code runs on Render *and* Railway, with a 301 redirect from the non-primary host. If Railway also points at the production database, its pool (5) plus its heartbeat count against the same allowance, and *neither* process can see the other's usage. `connection-budget-check.js` reports connections grouped by `application_name`, so this is visible immediately. Recommendation: keep one deployment connected, or lower `DB_POOL_MAX` on the secondary.
2. **Plan allowance.** Budget: `max_connections − superuser_reserved − (instances × DB_POOL_MAX) − 1 heartbeat − migration/audit clients (2)`. On a 20-connection plan with one instance that is `20 − 3 − 5 − 1 − 2 = 9` spare.
3. **The heartbeat** (`SELECT 1` every 30s) keeps one connection warm; with a 10s idle timeout it re-opens rather than holds. Harmless, but it is one slot on a very small plan — raise `DB_IDLE_TIMEOUT_MS` if the provider charges by connection.

---

## 9. Homepage, login and dashboard verification

`scripts/verify-deployment.js` performs real HTTP checks (homepage content, `/api/health`, `/api/readiness`, `/login.html`, a real `POST /login`, the dashboard page, `/dashboard-stats`, `/students`, then the feature endpoints that depend on the migrated columns). `X-Forwarded-Proto: https` is sent so the secure session cookie behaves exactly as it does behind Render's proxy.

### 9.1 The rehearsal (real PostgreSQL 16, restored from the backup)

The whole runbook was executed against a **restore of the verified backup**, so the measurement includes the backup itself:

| Step | Result |
|---|---|
| `pg_restore` the rehearsal dump into a fresh database | exit 0, **57 tables, 3 students**, no errors — the backup is genuinely restorable |
| Boot the real `server.js` in production mode (no flag) | `ready`, 65 skips logged, `/api/readiness` → `{"ready":true,"optionalPending":0}` |
| `verify-deployment.js` **before** migrating | **15/18**, three 500s: `/admission-enquiries`, `/api/staff-chat`, `/api/messages` |
| `verify-backup.js` on that database | backup verified, 57 table-data entries, sha256 recorded |
| `apply-prod-migrations.js --apply --confirm …` | **32 statements, one transaction**, commits, `required 0 / degraded 0 / optional 1` (VAPID identity deferred to env vars) |
| Row-count comparison across all 51 school tables | **unchanged** (the applier aborts otherwise) |
| Restart and `verify-deployment.js` **after** migrating | **18/18 PASS, exit 0** |

The three 500s are the same three that a pre-migration database produces with the same build, and they disappear with no application change — that is the proof that they are caused by the missing columns and by nothing else.

Two things worth knowing when you look at the production log afterwards:

* All 65 "skipped production schema/data migration" lines **keep appearing on every boot even after the migration has run**, because the policy filters those statements before it looks at the schema. After the migration they are unconditionally harmless: the audit proves the objects exist. Treat `/api/readiness` (`ready`, `optionalPending:0`) and the audit as the source of truth, not the absence of log lines.
* The boot line `Server running on port … (degraded mode)` only means "legacy migrations are switched off in production", not "the app is broken". `/api/readiness` answers `ready: true`.

### 9.2 What "operational" will look like in production

| Surface | Local evidence | Production check |
|---|---|---|
| Homepage | 200, 32.9 KB, school content present, no `__AMS_SITE_URL__` placeholder | `verify-deployment.js` check 4 |
| Login page + real login | `/login.html` 200, `POST /login` 200, `connect.sid` cookie issued | checks 5–7 |
| Dashboard | `/teacher-dashboard.html` 200, 60.2 KB; `/dashboard-stats` 200; `/students` 200 | checks 8–10 |
| Feature routes that depend on the migrated columns | `/admission-enquiries`, `/api/staff-chat`, `/api/messages`, `/tahfeedh`, `/subjects`, `/school-settings-current`, `POST /api/health/:id`, `POST /api/announcements` → all 200 | checks 11–18 |

### 9.3 Running it against production

```bash
node scripts/verify-deployment.js --base https://result-cfn8.onrender.com \
     --user admin --password '<password>'
```
Same 18 checks. Production must be reached over HTTPS (do not pass `--no-forwarded-proto`).

---

## 10. Defects found while investigating (all fixed, all additive)

| # | Defect | Effect | Fix |
|---|---|---|---|
| 1 | `pack 28 messaging schema` was registered **before** `pack 23` creates the `messages` table | On a brand-new database the first boot's `ALTER TABLE messages` fails with `42P01`; chat columns only appear after a restart (with the legacy flag on, this is a real "chat 500s after deploy" bug) | Moved the task after `pack 23`; a fresh database is now complete after one boot |
| 2 | `isDuplicateSchemaError()` did not list `42723` (duplicate_function) | After the function exists, `CREATE FUNCTION set_updated_at()` aborts the whole trigger task before any trigger is created — so enabling the flag later would never create the triggers | Added `42723`; re-boot with the flag on now logs `idempotent schema notice: 42723` and proceeds |
| 3 | `registerBootStatements()` dropped its `options`, so `{ ignoreMissingTable: true }` never reached `runBootStatements()` | A task that runs before its table exists could not be made tolerant of that | Options are forwarded |
| 4 | `verify-backup.js` passed `--dbname` to `pg_dump` **only** when `PGDATABASE`/`DB_NAME` was set | With the documented `DATABASE_URL=… node scripts/verify-backup.js` invocation, `pg_dump` dumped the default database instead — it produced an empty archive of the *wrong* database (`"The dump contains no table data"`), and on a busier default database it could have produced a dump that looked valid while containing none of the school's tables | The dump target is now derived from the live connection (`current_database()`), with the archive's own `dbname:` header cross-checked and the presence of core tables (`students`, `users`, …) required before a backup counts as verified |
| 5 | After the refactor that moved statement review into `migration-manifest.js`, `apply-prod-migrations.js` lost its `audit()`, `runNode()` and `connectionConfig()` helpers | The applier crashed with `ReferenceError: audit is not defined` — i.e. the tool that performs the migration was broken while looking fine | Restored, and `test/prod-migration-tools-test.js` now runs both CLIs' failure paths so a missing helper or a silent success fails the suite |
| 6 | *(not fixed — by design)* The skip log truncates SQL to 120 characters and omits the boot task | The Render log cannot be used to reconstruct what was skipped | Documented; the tooling captures full statements from the live code |

`npm test` passes (18 existing suites + the new `test/prod-migration-tools-test.js`).

---

## 11. Answers to the specific questions

1. **Which skipped migrations are actually required?** 34 of the 70 objects are marked REQUIRED (unguarded route → 500) and 17 DEGRADED. The *genuinely additive* subset — the only ones that can be missing on a database this code created — is 17 columns, of which 11 are REQUIRED: the four `admission_enquiries.*` columns, the five `messages.*` columns, `messages.message_type`, and `students.portal_password`.
2. **Do the columns/tables/indexes/functions exist in production?** The tables exist (the app serves pages from them). Columns: 34 + (most of) 17 are almost certainly present because the PostgreSQL database was cloned from the MySQL schema after those packs shipped (§5). Function and triggers: **almost certainly absent** — PostgreSQL-era code that the policy has refused on every boot. `scripts/prod-schema-audit.js` confirms all 70 in one read-only run.
3. **Harmless vs genuinely missing.** Harmless: the 34 DDL-backed `ALTER`s, the `exams.status` default change, the attendance unique key (guarded, already present via the clone), the three seed statements. Genuinely missing: the trigger function + 13 triggers (cosmetic `updated_at`), and — only if production predates those packs — the 11 required columns above.
4. **Safe plan.** §6: audit → verified backup → dry run → single-transaction additive apply → re-audit → deployment verification.
5. **Backup before any schema change.** No verified backup exists yet; the gate enforces one and refuses to migrate without it (§7).
6. **Do not enable the flag globally.** Agreed and enforced: the flag stays unset. Enabling it would also run `INSERT INTO fee_types …`, the `fee_structure2` copy and the VAPID insert on every boot, on every instance — precisely what the policy prevents.
7. **Apply only necessary, backward-compatible changes.** The applier touches only objects the audit reports missing, uses `ADD COLUMN IF NOT EXISTS`, never drops/rewrites/updates, and aborts if any school table's row count changes.
8. **53300.** Resolved for one instance (measured, §8); residual multi-deployment risk documented with the command that exposes it.
9. **Homepage/login/dashboard.** Verified end-to-end locally in both schema states (§9); the same 18 checks run against production with one command.

---

## 12. Files added

| File | Purpose |
|---|---|
| `scripts/lib/boot-capture.js` | Boots the real `server.js` with a stubbed DB and records every permitted/refused statement (full SQL) |
| `scripts/lib/migration-manifest.js` | Parses those statements into 70 auditable objects, computes "already in the CREATE DDL", and holds the reviewed requirement level + evidence for each object |
| `scripts/prod-schema-audit.js` | Read-only audit of production against the manifest (columns, defaults, function, triggers, unique key, seeds) + row-count fingerprint |
| `scripts/verify-backup.js` | Creates and verifies a `pg_dump` of the *connected* database (archive header + core tables + checksum + restorability + row counts) or records a provider-snapshot attestation; `--check-only` is the gate |
| `scripts/apply-prod-migrations.js` | Backup-gated, dry-run-by-default, single-transaction additive applier with an allow-list and before/after row-count proof |
| `scripts/emit-migration-sql.js` | Generates the reviewed SQL file from the same manifest (this is what keeps the manual path honest) |
| `sql/prod-additive-schema-2026-12-29.sql` | The reviewed, idempotent SQL for DBAs / provider consoles |
| `scripts/connection-budget-check.js` | Connection budget + load test for the 53300 question |
| `scripts/verify-deployment.js` | Homepage / login / dashboard / feature verification |
| `test/prod-migration-tools-test.js` | Pins the inventory (65 statements, 70 objects, 17 DDL-external columns) and the safety rules |

`npm run audit:schema` · `backup:verify` · `migrate:prod` · `migrate:emit-sql` · `check:connections` · `verify:deployment` · `test:prod-migrations`
