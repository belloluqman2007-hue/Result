require("dotenv").config();
/* ==================================================================
   PostgreSQL adapter (mysql2-compatible surface)
   ------------------------------------------------------------------
   There is exactly one pg.Pool in this process.  The old adapter could
   replace that pool after a disconnect and the boot migrations could
   open a new pg.Client for every task.  Both behaviours made a small
   Render Postgres instance exhaust its connection allowance.

   The public surface remains mysql2-shaped so the existing routes do
   not need to be rewritten:
     - query(sql, params, cb) -> rows for reads / OkPacket for writes
     - query(sql, params)     -> Promise (also useful to boot tasks)
     - getConnection(cb)      -> checked-out client with release()
     - createStandaloneConnection() -> compatibility name; this now
       leases a client from the SAME pool, never a new pg.Client
================================================================== */
const pg = require("pg");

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

// mysql2 returned bigint values as numbers.  Keep that behaviour for the
// existing session-expiry and COUNT(*) call sites.
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
// NUMERIC/DECIMAL deliberately remains a string, as it did with mysql2.

const DEFAULT_POOL_MAX = 5;
// A configurable safety ceiling, not a claim about the production plan.
// The actual Render database limit must be checked in its dashboard/logs.
const HARD_POOL_MAX = 20;
function positiveInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function getPoolConfig() {
    const requestedMax = positiveInt(process.env.DB_POOL_MAX || process.env.PGPOOL_MAX, DEFAULT_POOL_MAX);
    const max = Math.min(HARD_POOL_MAX, requestedMax);
    if (requestedMax > HARD_POOL_MAX) {
        console.warn("Database pool maximum reduced to " + HARD_POOL_MAX + " to preserve connection headroom (requested " + requestedMax + ").");
    }
    const base = {
        // A free Render web service is single-instance.  Five connections
        // are enough for normal requests and leave room for other services,
        // admin connections and transient pool checkouts.  DB_POOL_MAX can
        // be raised deliberately, but never above the safety cap above.
        max: max,
        min: 0,
        idleTimeoutMillis: positiveInt(process.env.DB_IDLE_TIMEOUT_MS, 10000),
        connectionTimeoutMillis: positiveInt(process.env.DB_CONNECT_TIMEOUT_MS, 5000),
        query_timeout: positiveInt(process.env.DB_QUERY_TIMEOUT_MS, 15000),
        statement_timeout: positiveInt(process.env.DB_STATEMENT_TIMEOUT_MS, 30000),
        keepAlive: true,
        keepAliveInitialDelay: 8000
    };
    const isLocal = (h) => h === "localhost" || h === "127.0.0.1" || h === "::1";
    if (dbUrl) {
        let host = "unknown";
        try { host = new URL(dbUrl).hostname; } catch (e) {}
        // Control TLS explicitly instead of letting sslmode=require in the
        // URL override the rejectUnauthorized setting below.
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
        port: positiveInt(process.env.PGPORT || process.env.DB_PORT, 5432),
        user: process.env.PGUSER || process.env.DB_USER || "postgres",
        password: dbPassword,
        database: process.env.PGDATABASE || process.env.DB_NAME || "school_result_db",
        ssl: ssl
    }, base);
}

// Never replace this object after an error.  pg.Pool removes broken
// clients itself; replacing the pool strands checked-out clients and can
// create a second set of physical connections.
const poolConfig = getPoolConfig();
const pool = new pg.Pool(poolConfig);
let poolEnded = false;
let extensionsReady = null;
let heartbeat = null;

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function poolStats() {
    return {
        max: poolConfig.max,
        total: Number(pool.totalCount) || 0,
        idle: Number(pool.idleCount) || 0,
        waiting: Number(pool.waitingCount) || 0
    };
}

function logConnectionError(err) {
    const stats = poolStats();
    console.warn("PostgreSQL connection error (" + ((err && (err.pgCode || err.code)) || "ERROR") +
        "); pool max=" + stats.max + ", total=" + stats.total + ", idle=" + stats.idle +
        ", waiting=" + stats.waiting + ". Check the database connection allowance and other clients; no credentials are logged.");
}

/* ---------- one-time extension bootstrap ----------------------------- */
function ensureExtensions() {
    if (extensionsReady) return extensionsReady;
    extensionsReady = (async function () {
        try {
            await pool.query("CREATE EXTENSION IF NOT EXISTS citext");
            // pg_trgm is used by some optional searches, but is not required
            // for the core school records.  Do not make the whole app fail
            // merely because that optional extension is not permitted.
            await pool.query("CREATE EXTENSION IF NOT EXISTS pg_trgm").catch(function () {});
            return true;
        } catch (e) {
            if (isDisconnectError(e) || e.code === "53300") {
                logConnectionError(e);
                // A later query may retry after the database has recovered.
                extensionsReady = null;
            } else {
                console.warn("Extension bootstrap notice:", (e && (e.code || e.message)) || e);
                console.warn("  -> citext is required for the school's text columns. Run CREATE EXTENSION citext once if this persists.");
            }
            return false;
        }
    })();
    return extensionsReady;
}

/* ---------- SQL translation helpers ---------------------------------- */
function quoteIdentifier(identifier) {
    return String(identifier == null ? "" : identifier).split(".").map(function (part) {
        return '"' + String(part).replace(/"/g, '""') + '"';
    }).join(".");
}

// "?" -> "$1, $2, ..." and mysql2's "??" identifier form.  The scanner
// leaves quoted strings and comments alone, which matters for SQL containing
// JSON or literal question marks.
function translate(sql, params) {
    const values = [];
    const out = [];
    let pi = 0;
    let quote = null;
    let lineComment = false;
    let blockComment = false;
    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        const next = sql[i + 1];
        if (lineComment) {
            out.push(ch);
            if (ch === "\n") lineComment = false;
            continue;
        }
        if (blockComment) {
            out.push(ch);
            if (ch === "*" && next === "/") { out.push(next); i++; blockComment = false; }
            continue;
        }
        if (quote) {
            out.push(ch);
            if (ch === quote) {
                if (next === quote) { out.push(next); i++; }
                else quote = null;
            } else if (ch === "\\" && quote === "'" && next) {
                out.push(next); i++;
            }
            continue;
        }
        if (ch === "-" && next === "-") {
            out.push(ch, next); i++; lineComment = true; continue;
        }
        if (ch === "/" && next === "*") {
            out.push(ch, next); i++; blockComment = true; continue;
        }
        if (ch === "'" || ch === '"') { quote = ch; out.push(ch); continue; }
        if (ch === "?" && next === "?") {
            if (pi >= params.length) { out.push(ch, next); i++; continue; }
            out.push(quoteIdentifier(params[pi++])); i++; continue;
        }
        if (ch === "?") {
            // A question mark can be a PostgreSQL JSONB operator.  Only
            // translate it when the caller supplied a corresponding value.
            if (pi >= params.length) { out.push(ch); continue; }
            const p = params[pi++];
            if (Array.isArray(p)) {
                if (!p.length) { out.push("NULL"); continue; }
                for (let itemIndex = 0; itemIndex < p.length; itemIndex++) {
                    const item = p[itemIndex];
                    values.push(item === undefined ? null : item);
                    out.push("$" + values.length);
                    if (itemIndex < p.length - 1) out.push(", ");
                }
            } else {
                values.push(p === undefined ? null : p);
                out.push("$" + values.length);
            }
            continue;
        }
        out.push(ch);
    }
    return { text: out.join(""), values: values };
}

function statementKind(sql) {
    const s = sql.trim().replace(/^\(+/, "");
    if (/^(SELECT|SHOW|EXPLAIN)\b/i.test(s)) return "read";
    if (/^WITH\b/i.test(s)) {
        // A CTE can contain INSERT/UPDATE/DELETE as well as SELECT.  Be
        // conservative: only retry a WITH statement when it is plainly a
        // read, never risk repeating a write after an uncertain disconnect.
        return /\b(INSERT|UPDATE|DELETE)\b/i.test(s) ? "write" : "read";
    }
    if (/^INSERT\b/i.test(s)) return "insert";
    if (/^(UPDATE|DELETE)\b/i.test(s)) return "write";
    return "ddl";
}

function maybeAddReturning(sql) {
    const s = sql.trim();
    if (!/^INSERT\b/i.test(s) || /\bRETURNING\b/i.test(s)) return sql;
    // Do not append RETURNING to a multi-statement string.
    if (/;\s*[^;\s]/.test(s)) return sql;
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
    if (err.code && !err.pgCode) err.pgCode = err.code;
    const mapped = PG_ERROR_CODES[err.code];
    if (mapped && !/^ER_/.test(String(err.code))) err.code = mapped;
    if (!err.sqlMessage) err.sqlMessage = err.message;
    return err;
}

function isDisconnectError(err) {
    if (!err) return false;
    const code = err.code || err.pgCode || "";
    const msg = String(err.message || "").toLowerCase();
    return (
        code === "ECONNRESET" || code === "ECONNREFUSED" || code === "ETIMEDOUT" ||
        code === "EPIPE" || code === "57P01" || code === "57P02" || code === "57P03" ||
        /^08/.test(String(code)) || msg.includes("connection terminated") ||
        msg.includes("connection lost") || msg.includes("server closed the connection") ||
        msg.includes("closed the connection") || msg.includes("terminating connection") ||
        msg.includes("query timeout") || msg.includes("connection timeout")
    );
}

function shapeResult(kind, result, wantReturning) {
    // node-postgres returns an array for a simple-query string containing
    // multiple statements.  The application's legacy multi-statement DDL
    // expects the final statement's result shape, not an array of pg Results.
    if (Array.isArray(result)) result = result[result.length - 1] || { rows: [], rowCount: 0 };
    result = result || { rows: [], rowCount: 0 };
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

function translatedQuery(sql, params, kind) {
    let wantReturning = false;
    if (kind === "insert") {
        const withReturning = maybeAddReturning(sql);
        if (withReturning !== sql) { sql = withReturning; wantReturning = true; }
    }
    const t = translate(sql, params || []);
    return { text: t.text, values: t.values, wantReturning: wantReturning };
}

async function executeOn(client, sql, params) {
    const kind = statementKind(sql);
    const q = translatedQuery(sql, params, kind);
    const result = q.values.length ? await client.query(q.text, q.values) : await client.query(q.text);
    return shapeResult(kind, result, q.wantReturning);
}

/* ---------- core query runner --------------------------------------- */
async function runQueryAsync(sql, params) {
    params = params || [];
    const kind = statementKind(sql);
    await ensureExtensions();
    // Only reads are retried automatically.  Retrying an INSERT/UPDATE
    // after an uncertain disconnect could duplicate a school record.
    const retries = kind === "read" ? 2 : 0;
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await executeOn(pool, sql, params);
        } catch (e) {
            lastError = mapError(e);
            if (lastError.code === "53300" || isDisconnectError(lastError)) logConnectionError(lastError);
            if (attempt < retries && isDisconnectError(lastError)) {
                const wait = 250 * Math.pow(2, attempt);
                console.warn("PostgreSQL read interrupted (" + (lastError.code || lastError.message) + "); retrying in " + wait + "ms...");
                await delay(wait);
                continue;
            }
            throw lastError;
        }
    }
    throw lastError;
}

function runQuery(sql, params, cb) {
    if (typeof params === "function") { cb = params; params = []; }
    const promise = runQueryAsync(sql, params || []);
    if (typeof cb === "function") {
        promise.then((rows) => cb(null, rows), (err) => cb(mapError(err)));
        return;
    }
    return promise;
}

/* ---------- checked-out client wrappers ------------------------------ */
function wrapClient(client) {
    let released = false;
    function release(err) {
        if (released) return;
        released = true;
        try { client.release(err || undefined); } catch (e) { /* already released */ }
    }
    const wrapped = {
        query: function (sql, params, cb) {
            if (typeof params === "function") { cb = params; params = []; }
            const promise = executeOn(client, sql, params || []);
            if (typeof cb === "function") {
                promise.then((rows) => cb(null, rows), (err) => cb(mapError(err)));
                return;
            }
            return promise;
        },
        release: function (err) { release(err); },
        beginTransaction: function (cb) { return wrapped.query("BEGIN", cb); },
        commit: function (cb) { return wrapped.query("COMMIT", cb); },
        rollback: function (cb) { return wrapped.query("ROLLBACK", cb); },
        end: function (cb) { release(); if (typeof cb === "function") cb(); }
    };
    return wrapped;
}

function connectPooled() {
    return ensureExtensions().then(() => pool.connect());
}

function getConnection(cb) {
    const promise = connectPooled().then((client) => wrapClient(client));
    if (typeof cb === "function") {
        promise.then((conn) => cb(null, conn), (err) => cb(mapError(err)));
        return;
    }
    return promise;
}

// Promise form with an explicit finally release.  Boot code and any future
// transaction code should use this instead of manually leaking a client.
function withConnection(fn) {
    return connectPooled().then(async (client) => {
        const wrapped = wrapClient(client);
        try {
            return await fn(wrapped);
        } finally {
            wrapped.release();
        }
    });
}

/* ---------- compatibility standalone connection ---------------------- */
/* server.js still uses connect/query/end/destroy for its legacy boot
   migrations.  Keep that surface, but lease from the central pool.  There
   is deliberately no `new pg.Client` in this file. */
function createStandaloneConnection() {
    let client = null;
    let wrapped = null;
    let released = false;
    let connecting = null;

    function release(err) {
        if (released) return;
        released = true;
        if (wrapped) wrapped.release(err);
        else if (client) {
            try { client.release(err || undefined); } catch (e) {}
        }
    }

    function connect(cb) {
        if (released) {
            const err = new Error("Pooled boot connection is already closed");
            if (typeof cb === "function") cb(err); else return Promise.reject(err);
            return;
        }
        if (!connecting) {
            connecting = connectPooled().then((c) => {
                client = c;
                wrapped = wrapClient(c);
                return wrapped;
            }).catch((e) => { connecting = null; throw mapError(e); });
        }
        const promise = connecting;
        if (typeof cb === "function") {
            promise.then(() => cb(null), (e) => cb(mapError(e)));
            return;
        }
        return promise;
    }

    const conn = {
        connect: connect,
        query: function (sql, params, cb) {
            if (typeof params === "function") { cb = params; params = []; }
            if (!wrapped || released) {
                const err = new Error("Pooled boot connection is not connected");
                if (typeof cb === "function") { cb(err); return; }
                return Promise.reject(err);
            }
            return wrapped.query(sql, params || [], cb);
        },
        end: function (cb) { release(); if (typeof cb === "function") cb(); },
        destroy: function (err) { release(err instanceof Error ? err : undefined); }
    };
    return conn;
}

/* ---------- public surface ------------------------------------------ */
const wrappedPool = {
    query: runQuery,
    getConnection: getConnection,
    withConnection: withConnection,
    createStandaloneConnection: createStandaloneConnection,
    ping: function () { return runQueryAsync("SELECT 1", []); },
    on: function (ev, handler) { return pool.on(ev, handler); },
    end: function (cb) {
        poolEnded = true;
        if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
        const promise = pool.end();
        if (typeof cb === "function") {
            promise.then(() => cb(), (err) => cb(err));
            return;
        }
        return promise;
    },
    getPoolConfig: getPoolConfig,
    getPoolStats: poolStats,
    isDisconnectError: isDisconnectError,
    config: { connectionLimit: poolConfig.max }
};
wrappedPool.close = wrappedPool.end;

pool.on("error", function (err) {
    console.warn("PostgreSQL pool error (idle client):", (err && (err.code || err.message)) || err);
});

// A single low-frequency heartbeat, unref'd so it cannot keep a test or a
// shutting-down process alive.  It never creates another pool.
heartbeat = setInterval(function () {
    if (poolEnded) return;
    pool.query("SELECT 1").catch(function () {});
}, 30000);
if (heartbeat.unref) heartbeat.unref();

module.exports = wrappedPool;
