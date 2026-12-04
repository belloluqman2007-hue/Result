require("dotenv").config();
/* ==================================================================
   PostgreSQL adapter (mysql2-compatible surface)
   ------------------------------------------------------------------
   The app was migrated from MySQL (Aiven free tier retirement) to
   PostgreSQL. To keep 470+ call sites in server.js unchanged, this
   module keeps the OLD mysql2-style API:
     - query(sql, params, cb)          -> rows array for SELECTs
     - results.insertId / affectedRows -> for INSERT/UPDATE/DELETE
     - err.code like "ER_NO_SUCH_TABLE" -> same MySQL error names,
       translated from PostgreSQL SQLSTATEs
   ...while speaking PostgreSQL through the `pg` driver underneath:
     - "?" placeholders are renumbered to "$1, $2, ..." here
     - INSERTs get "RETURNING *" appended so insertId still works
     - bigint columns come back as JS numbers like mysql2 gave
================================================================== */
const pg = require("pg");

// SECURITY: never fall back to a hardcoded DB password. If we are not using a
// full connection URL (which carries its own credentials) and no password is
// provided via the environment, refuse to start rather than silently
// connecting with a baked-in default.
const dbUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRESQL_URL;
const dbPassword = process.env.PGPASSWORD || process.env.DB_PASSWORD || process.env.POSTGRES_PASSWORD;
if (!dbUrl && !dbPassword) {
    console.error(
        "FATAL: No database password configured. Set DB_PASSWORD (or PGPASSWORD / " +
        "POSTGRES_PASSWORD), or provide a full DATABASE_URL (postgres://...). Refusing to start " +
        "with a default password."
    );
    process.exit(1);
}

// bigint (int8) columns: node-postgres returns strings by default; mysql2
// returned numbers. Keep the old behaviour (session expiry, COUNT(*) etc).
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
// DECIMAL/NUMERIC stays a string, exactly like mysql2 (code wraps Number()).

function getPoolConfig() {
    const base = {
        max: 15,
        min: 0,
        idleTimeoutMillis: 15000,
        connectionTimeoutMillis: 30000,
        keepAlive: true,
        keepAliveInitialDelay: 8000
    };
    const isLocal = (h) => h === "localhost" || h === "127.0.0.1" || h === "::1";
    if (dbUrl) {
        let host = "unknown";
        try { host = new URL(dbUrl).hostname; } catch (e) {}
        /* pg-connection-string treats sslmode=require as CERTIFICATE-VERIFYING
           TLS, and its parsed ssl object overrides the explicit one below -
           Aiven's certificate chain is not in Node's trust store, so that
           fails with "self-signed certificate in certificate chain". Strip
           the flag from the URL and control TLS purely through the explicit
           ssl object: encrypted, but not chain-verified (what Aiven's own
           Node.js examples do). */
        let cs = dbUrl;
        try {
            const u = new URL(dbUrl);
            u.searchParams.delete("sslmode");
            u.searchParams.delete("ssl_mode");
            cs = u.toString();
        } catch (e) {}
        const tlsOff = process.env.PGSSL === "false" || /sslmode=disable/i.test(dbUrl) || isLocal(host);
        const ssl = tlsOff ? false : { rejectUnauthorized: false };
        return Object.assign({ connectionString: cs, ssl: ssl }, base);
    }
    const host = process.env.PGHOST || process.env.DB_HOST || "localhost";
    const ssl = (process.env.PGSSL === "false" || isLocal(host)) ? false : { rejectUnauthorized: false };
    return Object.assign({
        host: host,
        port: Number(process.env.PGPORT || process.env.DB_PORT || 5432),
        user: process.env.PGUSER || process.env.DB_USER || "postgres",
        password: dbPassword,
        database: process.env.PGDATABASE || process.env.DB_NAME || "school_result_db",
        ssl: ssl
    }, base);
}

let pool = new pg.Pool(getPoolConfig());

/* ---------- one-time extension bootstrap ----------------------------- */
/* The schema uses CITEXT (case-insensitive identifiers, the MySQL
   utf8mb4_unicode_ci story). Nothing else guarantees the extension exists
   on a fresh database, so EVERY query path below waits once for this.
   Failure is never fatal here: if the database is still warming up the
   gate resets itself and retries on the next query; if the user truly
   lacks CREATE rights the DDL fails with its own clear error afterwards. */
let extensionsReady = null;
function ensureExtensions() {
    if (extensionsReady) return extensionsReady;
    extensionsReady = (async function () {
        try {
            await pool.query("CREATE EXTENSION IF NOT EXISTS citext");
            await pool.query("CREATE EXTENSION IF NOT EXISTS pg_trgm").catch(function () {});
            return true;
        } catch (e) {
            if (isDisconnectError(e)) {
                extensionsReady = null; // database not ready yet - retry on next query
            } else {
                console.warn("Extension bootstrap notice:", (e && (e.code || e.message)) || e);
                console.warn("  -> citext is required for table creation. Run this once on your PostgreSQL service:");
                console.warn("     CREATE EXTENSION citext;");
            }
            return false;
        }
    })();
    return extensionsReady;
}

/* ---------- SQL translation helpers -------------------------------- */

// "?" -> "$1, $2, ..." (the final assembled string is translated, so
// query fragments concatenated in JS keep working unchanged).
// An ARRAY parameter is expanded into a list of placeholders, exactly like
// mysql2's "WHERE id IN (?)" magic, and flattened into the bind values.
function translate(sql, params) {
    const values = [];
    const out = [];
    let pi = 0;
    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        if (ch === "?") {
            const p = params[pi++];
            if (Array.isArray(p)) {
                if (!p.length) { out.push("NULL"); continue; }
                for (const item of p) {
                    values.push(item === undefined ? null : item);
                    out.push("$" + values.length);
                }
            } else {
                values.push(p === undefined ? null : p);
                out.push("$" + values.length);
            }
        } else {
            out.push(ch);
        }
    }
    return { text: out.join(""), values: values };
}

function statementKind(sql) {
    const s = sql.trim().replace(/^\(+/, "");
    if (/^SELECT/i.test(s) || /^SHOW/i.test(s) || /^WITH\s+\w+\s+AS\s*\(/i.test(s)) return "read";
    if (/^INSERT/i.test(s)) return "insert";
    if (/^(UPDATE|DELETE)/i.test(s)) return "write";
    return "ddl";
}

// Appends RETURNING * to a single-statement INSERT so insertId works.
function maybeAddReturning(sql) {
    const s = sql.trim();
    if (!/^INSERT/i.test(s)) return sql;
    if (/\bRETURNING\b/i.test(s)) return sql;
    if (s.slice(0, -1).indexOf(";") !== -1) return sql; // multi-statement: leave alone
    return s.replace(/;\s*$/, "") + " RETURNING *";
}

const PG_ERROR_CODES = {
    "42P01": "ER_NO_SUCH_TABLE",
    "42703": "ER_BAD_FIELD_ERROR",
    "42701": "ER_DUP_FIELDNAME",
    "23505": "ER_DUP_ENTRY",
    "42P07": "ER_DUP_KEYNAME",
    "42710": "ER_DUP_KEYNAME",
    "42501": "ER_TABLEACCESS_DENIED_ERROR",
    "23503": "ER_NO_REFERENCED_ROW_2",
    "23502": "ER_BAD_NULL_VALUE",
    "22001": "ER_DATA_TOO_LONG",
    "22007": "ER_INVALID_DATETIME_FORMAT"
};

function mapError(err) {
    if (!err) return err;
    const mapped = PG_ERROR_CODES[err.code];
    if (mapped && !/^ER_/.test(String(err.code))) {
        err.code = mapped;
    }
    if (!err.sqlMessage) err.sqlMessage = err.message;
    return err;
}

function isDisconnectError(err) {
    if (!err) return false;
    const code = err.code || "";
    const msg = String(err.message || "").toLowerCase();
    return (
        code === "ECONNRESET" ||
        code === "ECONNREFUSED" ||
        code === "ETIMEDOUT" ||
        code === "EPIPE" ||
        code === "57P01" ||
        code === "57P02" ||
        code === "57P03" ||
        /^08/.test(String(code)) ||
        msg.includes("connection terminated") ||
        msg.includes("connection lost") ||
        msg.includes("server closed the connection") ||
        msg.includes("closed the connection") ||
        msg.includes("terminating connection")
    );
}

/* ---------- core query runner -------------------------------------- */

function runQuery(sql, params, cb) {
    if (typeof params === "function") { cb = params; params = []; }
    params = params || [];
    const hasParams = params.length > 0;
    const kind = statementKind(sql);
    let wantReturning = false;
    if (kind === "insert") {
        const withReturning = maybeAddReturning(sql);
        if (withReturning !== sql) { sql = withReturning; wantReturning = true; }
    }

    function attemptQuery(retriesLeft) {
        const t = translate(sql, params);
        const exec = hasParams
            ? pool.query(t.text, t.values)
            : pool.query(t.text);
        exec.then(function (result) {
            if (cb) cb(null, shapeResult(kind, result, wantReturning));
        }).catch(function (err) {
            err = mapError(err);
            if (isDisconnectError(err) && retriesLeft > 0) {
                console.warn("PostgreSQL connection dropped (" + (err.code || err.message) + "). Rebuilding pool and retrying (" + retriesLeft + " attempts left)...");
                try { pool.end(); } catch (e) {}
                pool = new pg.Pool(getPoolConfig());
                setTimeout(function () { attemptQuery(retriesLeft - 1); }, 300);
                return;
            }
            if (cb) cb(err);
        });
    }
    ensureExtensions().then(function () { attemptQuery(3); });
}

// mysql2 returned rows for reads and a single OkPacket for writes; keep that.
function shapeResult(kind, result, wantReturning) {
    if (kind === "read") return result.rows || [];
    const rowCount = result.rowCount || 0;
    if (wantReturning && result.rows && result.rows.length) {
        const first = result.rows[0] || {};
        return {
            affectedRows: result.rows.length,
            insertId: first.id != null ? Number(first.id) : undefined,
            warningStatus: 0
        };
    }
    return { affectedRows: rowCount, changedRows: rowCount, insertId: undefined, warningStatus: 0 };
}

/* ---------- public surface (mysql2-shaped) -------------------------- */

const wrappedPool = {
    query: function (sql, params, cb) { return runQuery(sql, params, cb); },
    getConnection: function (cb) {
        ensureExtensions().then(function () {
            pool.connect(function (err, client, done) {
            if (err) { err = mapError(err); return cb && cb(err); }
            const wrapped = {
                query: function (sql2, params2, cb2) {
                    if (typeof params2 === "function") { cb2 = params2; params2 = []; }
                    params2 = params2 || [];
                    const hasParams = params2.length > 0;
                    const kind = statementKind(sql2);
                    let sqlText = sql2;
                    if (kind === "insert") {
                        const withReturning = maybeAddReturning(sqlText);
                        if (withReturning !== sqlText) sqlText = withReturning;
                    }
                    const t = translate(sqlText, params2);
                    const exec = hasParams
                        ? client.query(t.text, t.values)
                        : client.query(t.text);
                    exec.then(function (result) {
                        if (cb2) cb2(null, shapeResult(kind, result, kind === "insert"));
                    }).catch(function (e2) {
                        if (cb2) cb2(mapError(e2));
                    });
                },
                release: function () { return done(); },
                beginTransaction: function (cb2) { wrapped.query("BEGIN", cb2); },
                commit: function (cb2) { wrapped.query("COMMIT", cb2); },
                rollback: function (cb2) { wrapped.query("ROLLBACK", cb2); },
                end: function () { return done(); }
            };
            if (cb) cb(null, wrapped);
        });
        });
    },
    on: function (ev, handler) { return pool.on(ev, handler); },
    end: function (cb) { return pool.end(cb); },
    config: { connectionLimit: 15 }
};

pool.on("error", function (err) {
    console.warn("PostgreSQL pool error (idle client):", err.code || err.message);
});

/* ---------- standalone connection (boot migrations) ----------------- */
/* server.js provisions extra tables at boot over its own short-lived
   connection, exactly like it did with mysql2.createConnection(). */

wrappedPool.createStandaloneConnection = function () {
    const cfg = getPoolConfig();
    const client = new pg.Client(cfg);
    const conn = {
        connect: function (cb) {
            ensureExtensions().then(function () {
                client.connect(function (err) {
                    if (err) return cb && cb(mapError(err));
                    if (cb) cb(null);
                });
            });
        },
        query: function (sql, params, cb) {
            if (typeof params === "function") { cb = params; params = []; }
            params = params || [];
            const hasParams = params.length > 0;
            const kind = statementKind(sql);
            let sqlText = sql;
            if (kind === "insert") {
                const withReturning = maybeAddReturning(sqlText);
                if (withReturning !== sqlText) sqlText = withReturning;
            }
            const t = translate(sqlText, params);
            const exec = hasParams
                ? client.query(t.text, t.values)
                : client.query(t.text);
            exec.then(function (result) {
                if (cb) cb(null, shapeResult(kind, result, kind === "insert"));
            }).catch(function (e) {
                if (cb) cb(mapError(e));
            });
        },
        end: function (cb) { client.end(function () { if (cb) cb(); }); },
        destroy: function () {
            try { client.end(); } catch (e) {}
        }
    };
    return conn;
};

/* ---------- heartbeat ---------------------------------------------- */
// Keeps idle proxy connections warm so they never trigger an idle timeout.
setInterval(function () {
    pool.query("SELECT 1").catch(function () {});
}, 10000);

wrappedPool.query("SELECT 1", (err) => {
    if (err) {
        console.error("Database boot connection notice:", err.message || err);
    } else {
        console.log("Connected to PostgreSQL successfully (10s Heartbeat Ping, 3-Retry Pool, SSL enabled)!");
    }
});

module.exports = wrappedPool;
