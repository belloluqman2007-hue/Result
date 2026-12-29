/* Central policy for legacy schema/data changes during application boot.
   Safe idempotent CREATE statements are allowed; production alterations,
   destructive statements and backfills require an explicit reviewed opt-in. */
"use strict";

function legacySchemaMigrationAllowed(sql, env) {
    const e = env || process.env;
    if (e.NODE_ENV !== "production" || e.ALLOW_LEGACY_SCHEMA_MIGRATIONS === "true") return true;
    const statement = String(sql || "");
    return !/^\s*(ALTER|DROP|TRUNCATE|UPDATE|DELETE|INSERT)\b/i.test(statement) &&
        !/^\s*CREATE\s+OR\s+REPLACE\b/i.test(statement) &&
        // Function/trigger creation is schema changes too.  Unlike
        // CREATE TABLE IF NOT EXISTS, these are not treated as routine
        // bootstrap work in production; require the same reviewed opt-in.
        !/^\s*CREATE\s+(FUNCTION|TRIGGER)\b/i.test(statement);
}

module.exports = { legacySchemaMigrationAllowed };
