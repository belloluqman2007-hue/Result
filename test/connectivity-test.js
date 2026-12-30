/* ==========================================================================
   Connectivity / degraded-mode tests (no real database, no school data).

   Reproduces the reported production behaviour — a long blank loading
   screen, then the offline page saying "No internet connection" while the
   phone's internet was fine — and pins the fixes:

   1. Service worker (sw.js): navigations are time-bounded and classify
      the failure. A server that is waking / unreachable / answering
      502-504 gets an auto-retry page that polls /api/readiness; the
      cached offline page is served ONLY when the device itself reports
      offline. Code (JS/CSS) fetches fall back to cache on timeout
      instead of blocking first paint forever.
   2. Browser fetch stack (js/http.js + js/csrf.js): errors are
      classified (timeout / offline / network / server-error) and a
      logical GET has ONE deadline across its retries.
   3. Real server.js with a database that hangs, is healthy, and
      recovers: /api/readiness and /api/health answer immediately from
      the in-memory startup state (never behind a session/database
      lookup), static assets skip the session store, login says
      "database not ready" (503) instead of hanging or blaming the
      user's connection, and readiness flips to ready by itself once
      the database answers again (background recovery, no restart).
   4. Android shell (mobile-app/www/index.html + MainActivity.java):
      one overall probe deadline, accurate failure wording, and the
      native WebView only shows the offline page when the device is
      genuinely offline.

   Run:  node test/connectivity-test.js
   ========================================================================== */
"use strict";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const path = require("path");
const vm = require("vm");
const { spawn } = require("child_process");

const REPO = path.resolve(__dirname, "..");

/* ------------------------------------------------------------------ */
/* Child server modes (this same file, --serve <port> <mode>)          */
/* ------------------------------------------------------------------ */
if (process.argv[2] === "--serve") {
  const port = Number(process.argv[3]);
  const mode = process.argv[4] || "healthy";
  process.env.PORT = String(port);
  process.env.NODE_ENV = "development";
  process.env.SESSION_SECRET = "connectivity-test-secret";
  process.env.DB_PASSWORD = "connectivity-test-db";
  process.env.ADMIN_DEFAULT_PASSWORD = "testpassword123";
  const recoverAt = Date.now() + 2500;

  function fakeQuery(sql, params, cb) {
    if (typeof params === "function") { cb = params; params = []; }
    if (mode === "hang") return;                                   // never answers
    if (mode === "recover" && Date.now() < recoverAt) {
      /* A database that is down *refuses* connections: queries fail fast
         with ECONNREFUSED, the startup runner retries, and its
         background recovery succeeds once the database answers again. */
      const err = new Error("connect ECONNREFUSED 127.0.0.1:59999");
      err.code = "ECONNREFUSED";
      if (cb) { setImmediate(() => cb(err)); return; }
      return Promise.reject(err);
    }
    const rows = /^\s*(SELECT|SHOW)/i.test(String(sql)) ? [] : { affectedRows: 0, insertId: 1 };
    if (cb) { setImmediate(() => cb(null, rows)); return; }
    return Promise.resolve(rows);
  }
  const conn = {
    query: fakeQuery,
    connect(cb) { if (cb) setImmediate(() => cb(null)); },
    end(cb) { if (cb) setImmediate(() => cb()); },
    release() {}
  };
  const dbStub = {
    query: fakeQuery,
    getConnection(cb) { if (cb) setImmediate(() => cb(null, conn)); return Promise.resolve(conn); },
    withConnection(fn) { return Promise.resolve().then(() => fn(conn)); },
    createStandaloneConnection() { return conn; },
    ping() { return Promise.resolve([{ "?column?": 1 }]); },
    on() {},
    end(cb) { if (cb) cb(); return Promise.resolve(); },
    isDisconnectError() { return false; }
  };
  const dbPath = fs.realpathSync(path.join(REPO, "db.js"));
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: dbStub };
  require(path.join(REPO, "server.js"));
  setTimeout(() => console.log("READY " + port), 700);
  return;
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */
function read(rel) { return fs.readFileSync(path.join(REPO, rel), "utf8"); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function bootChild(port, mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, "--serve", String(port), mode], {
      cwd: REPO,
      env: Object.assign({}, process.env),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("child (" + mode + ") did not start. Output:\n" + out.slice(-2000)));
    }, 15000);
    child.stdout.on("data", (d) => {
      out += String(d);
      if (out.includes("READY " + port)) { clearTimeout(timer); resolve(child); }
    });
    child.stderr.on("data", (d) => { out += String(d); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("child (" + mode + ") exited early with " + code + "\n" + out.slice(-2000)));
    });
  });
}

function request(port, method, urlPath, options) {
  const opts = options || {};
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const body = opts.body ? JSON.stringify(opts.body) : null;
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: urlPath,
      method,
      headers: Object.assign(
        {},
        opts.cookie ? { Cookie: opts.cookie } : {},
        body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {},
        opts.headers || {}
      ),
      timeout: opts.timeoutMs || 15000
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        elapsedMs: Date.now() - started
      }));
    });
    req.on("timeout", () => req.destroy(new Error("request to " + urlPath + " timed out (client deadline)")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/* 1. service worker                                                   */
/* ------------------------------------------------------------------ */
function loadServiceWorker(fetchImpl, opts) {
  const options = opts || {};
  const handlers = {};
  const cachesByName = new Map();
  const keyOf = (x) => (typeof x === "string"
    ? new URL(x, "https://school.example/").href
    : String(x && x.url));
  function cacheFor(name) {
    if (!cachesByName.has(name)) cachesByName.set(name, new Map());
    const m = cachesByName.get(name);
    return {
      match(req) { return Promise.resolve(m.get(keyOf(req))); },
      put(req, res) { m.set(keyOf(req), res); return Promise.resolve(); },
      add() { return Promise.reject(new Error("not used in tests")); }
    };
  }
  const ctx = {
    console,
    URL, Promise, Error, TypeError,
    setTimeout, clearTimeout, AbortController, Response,
    navigator: { onLine: options.onLine !== false },
    caches: {
      open(name) { return Promise.resolve(cacheFor(name)); },
      match(req) {
        const k = keyOf(req);
        for (const m of cachesByName.values()) if (m.has(k)) return Promise.resolve(m.get(k));
        return Promise.resolve(undefined);
      },
      keys() { return Promise.resolve(Array.from(cachesByName.keys())); },
      delete(k) { return Promise.resolve(cachesByName.delete(k)); }
    },
    fetch: fetchImpl
  };
  ctx.self = ctx;
  ctx.location = { origin: "https://school.example", href: "https://school.example/sw.js" };
  ctx.addEventListener = (type, fn) => { handlers[type] = fn; };
  if (options.navTimeout) ctx.__AMS_SW_NAV_TIMEOUT_MS = options.navTimeout;
  if (options.navRetryTimeout) ctx.__AMS_SW_NAV_RETRY_TIMEOUT_MS = options.navRetryTimeout;
  if (options.probeTimeout) ctx.__AMS_SW_PROBE_TIMEOUT_MS = options.probeTimeout;
  if (options.codeTimeout) ctx.__AMS_SW_CODE_TIMEOUT_MS = options.codeTimeout;
  if (options.staticTimeout) ctx.__AMS_SW_STATIC_TIMEOUT_MS = options.staticTimeout;
  vm.createContext(ctx);
  vm.runInContext(read("sw.js"), ctx, { filename: "sw.js" });
  return {
    ctx,
    invoke(req) {
      return new Promise((resolve, reject) => {
        let promise = null;
        handlers.fetch({
          request: req,
          respondWith(p) { promise = Promise.resolve(p); },
          waitUntil() {}
        });
        if (!promise) return resolve(null);
        promise.then(resolve, reject);
      });
    }
  };
}

const navReq = () => ({ url: "https://school.example/index.html", method: "GET", mode: "navigate" });
const codeReq = () => ({ url: "https://school.example/js/http.js", method: "GET", mode: "cors" });
const imgReq = () => ({ url: "https://school.example/images/LOGO.JPG", method: "GET", mode: "cors" });

async function withDeadline(promise, ms, label) {
  return Promise.race([
    promise,
    sleep(ms).then(() => { throw new Error(label + " did not settle within " + ms + "ms (hang)"); })
  ]);
}

async function serviceWorkerTests() {
  console.log("\n[1] service worker (sw.js) — bounded, correctly classified navigations");

  // online + server answers 200 -> real response passes through untouched
  {
    const sw = loadServiceWorker(() => Promise.resolve(new Response("<html>live homepage</html>", { status: 200 })));
    const res = await sw.invoke(navReq());
    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /live homepage/);
    console.log("  ok - online navigation passes the live page through");
  }

  // online + fetch rejects (server down/restarting) -> waking page, NOT offline page
  {
    const sw = loadServiceWorker(() => Promise.reject(new TypeError("Failed to fetch")));
    const res = await sw.invoke(navReq());
    const body = await res.text();
    assert.strictEqual(res.status, 503);
    assert.match(body, /\/api\/readiness/, "waking page polls readiness");
    assert.match(body, /school server is taking a little while/i);
    assert.doesNotMatch(body, /No internet connection detected/i, "must not blame the user's internet");
    assert.doesNotMatch(body, /You are Offline/);
    console.log("  ok - online but server unreachable: auto-retry page, no false 'no internet'");
  }

  // online + gateway 503 (Render still waking) -> waking page, raw body hidden
  {
    const sw = loadServiceWorker(() => Promise.resolve(new Response("raw gateway page", { status: 503 })));
    const res = await sw.invoke(navReq());
    const body = await res.text();
    assert.match(body, /\/api\/readiness/);
    assert.doesNotMatch(body, /raw gateway page/);
    console.log("  ok - online navigation answering 503 becomes the auto-retry page");
  }

  // device genuinely offline + fetch rejects -> cached offline page
  {
    const sw = loadServiceWorker(() => Promise.reject(new TypeError("Failed to fetch")), { onLine: false });
    // seed the precache exactly as install() would
    const cache = await sw.ctx.caches.open("whatever");
    await cache.put("offline.html", new Response("OFFLINE-CACHED-PAGE", { status: 200 }));
    const res = await sw.invoke(navReq());
    assert.match(await res.text(), /OFFLINE-CACHED-PAGE/);
    console.log("  ok - device offline: genuine cached offline fallback");
  }

  // online + fetch HANGS forever -> bounded wait, then waking page (not a hang)
  {
    const sw = loadServiceWorker(() => new Promise(() => {}),
      { navTimeout: 40, probeTimeout: 40, navRetryTimeout: 40 });
    const res = await withDeadline(sw.invoke(navReq()), 3000, "hanging navigation");
    const body = await res.text();
    assert.match(body, /\/api\/readiness/);
    console.log("  ok - hanging navigation times out into the auto-retry page");
  }

  // online + first page fetch hangs but the server IS ready (slow link):
  // the readiness probe succeeds and the page is retried once with a
  // longer allowance instead of bouncing off the auto-retry page
  {
    let navCalls = 0;
    const sw = loadServiceWorker((input) => {
      const u = String((input && input.url) || input);
      if (u.includes("/api/readiness")) return Promise.resolve(new Response("{}", { status: 200 }));
      navCalls += 1;
      return navCalls === 1
        ? new Promise(() => {})
        : Promise.resolve(new Response("<html>slow homepage</html>", { status: 200 }));
    }, { navTimeout: 40, probeTimeout: 40, navRetryTimeout: 500 });
    const res = await withDeadline(sw.invoke(navReq()), 3000, "slow navigation retry");
    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /slow homepage/);
    assert.strictEqual(navCalls, 2, "page fetched twice: bounded wait, then one longer retry");
    console.log("  ok - slow-but-awake server: readiness probe passes, page retried once and delivered");
  }

  // online + page hangs and readiness says not-ready (still waking):
  // no retry storm — the auto-retry page takes over
  {
    let navCalls = 0;
    const sw = loadServiceWorker((input) => {
      const u = String((input && input.url) || input);
      if (u.includes("/api/readiness")) return Promise.resolve(new Response("{}", { status: 503 }));
      navCalls += 1;
      return new Promise(() => {});
    }, { navTimeout: 40, probeTimeout: 40, navRetryTimeout: 40 });
    const res = await withDeadline(sw.invoke(navReq()), 3000, "waking navigation");
    const body = await res.text();
    assert.match(body, /school server is taking a little while/i);
    assert.strictEqual(navCalls, 1, "no page retry while the server reports not-ready");
    console.log("  ok - still-waking server: single bounded wait, then the auto-retry page (no retry loop)");
  }

  // offline + fetch hangs -> bounded wait, then offline page
  {
    const sw = loadServiceWorker(() => new Promise(() => {}), { onLine: false, navTimeout: 40 });
    const cache = await sw.ctx.caches.open("whatever");
    await cache.put("offline.html", new Response("OFFLINE-CACHED-PAGE", { status: 200 }));
    const res = await withDeadline(sw.invoke(navReq()), 3000, "hanging offline navigation");
    assert.match(await res.text(), /OFFLINE-CACHED-PAGE/);
    console.log("  ok - hanging navigation while offline times out into the offline page");
  }

  // code (JS) fetch hangs -> cached copy instead of blocking the page
  {
    let mode = "ok";
    const sw = loadServiceWorker(
      () => (mode === "ok" ? Promise.resolve(new Response("fresh-code", { status: 200 })) : new Promise(() => {})),
      { codeTimeout: 40 }
    );
    const first = await sw.invoke(codeReq());
    assert.match(await first.text(), /fresh-code/);
    mode = "hang";
    const second = await withDeadline(sw.invoke(codeReq()), 3000, "hanging code fetch");
    assert.match(await second.text(), /fresh-code/, "cached code is the fallback, not a hang");
    console.log("  ok - hung JS/CSS fetch falls back to the cached copy within the deadline");
  }

  // static asset, no cache, network fails -> honest 504 response, never undefined/hang
  {
    const sw = loadServiceWorker(() => Promise.reject(new TypeError("Failed to fetch")));
    const res = await withDeadline(sw.invoke(imgReq()), 3000, "failing image fetch");
    assert.strictEqual(res.status, 504);
    console.log("  ok - uncached image with network down answers 504 instead of hanging");
  }

  const offlineHtml = read("offline.html");
  assert.match(offlineHtml, /addEventListener\("online"/, "offline page auto-reloads on reconnect");
  console.log("  ok - offline page reloads itself when the connection returns");

  // the auto-retry (waking) page's inline script actually runs: it polls
  // readiness and reloads the requested page by itself once ready
  {
    const sw = loadServiceWorker(() => Promise.reject(new TypeError("Failed to fetch")));
    const res = await sw.invoke(navReq());
    const body = await res.text();
    const m = body.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, "waking page carries its polling script");
    let calls = 0;
    let reloaded = false;
    const listeners = {};
    const wctx = {
      navigator: { onLine: true },
      document: { getElementById: () => ({ textContent: "" }) },
      setTimeout: (fn) => { fn(); return 0; },
      clearTimeout: () => {},
      AbortController: class { constructor() { this.signal = {}; } abort() {} },
      fetch: () => { calls += 1; return Promise.resolve({ ok: calls >= 2, status: calls >= 2 ? 200 : 503 }); }
    };
    wctx.window = wctx;
    wctx.location = { reload: () => { reloaded = true; } };
    wctx.addEventListener = (ev, fn) => { listeners[ev] = fn; };
    vm.createContext(wctx);
    vm.runInContext(m[1], wctx, { filename: "waking-page.js" });
    await sleep(60);
    assert.ok(calls >= 2, "waking page keeps polling readiness (calls=" + calls + ")");
    assert.strictEqual(reloaded, true, "waking page reloads itself once readiness is ok");
    assert.strictEqual(typeof listeners.online, "function", "waking page reloads on reconnect");
    console.log("  ok - auto-retry page script executes: polls readiness and reloads itself when ready");
  }
}

/* ------------------------------------------------------------------ */
/* 2. http.js + csrf.js fetch stack                                    */
/* ------------------------------------------------------------------ */
function loadFetchStack(handler) {
  const documentMock = {
    getElementById() { return null; },
    createElement() { return { style: {}, setAttribute() {}, addEventListener() {} }; },
    body: { appendChild() {} },
    documentElement: { appendChild() {} },
    addEventListener() {}
  };
  const ctx = {
    console, setTimeout, clearTimeout, Promise, AbortController,
    Number, Object, Error, String, TypeError, URL,
    navigator: { onLine: true },
    document: documentMock
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.fetch = (url, options) => handler(url, options);
  ctx.addEventListener = () => {};
  ctx.setInterval = () => ({});
  ctx.AMS_REQUEST_TIMEOUT_MS = 70; // keep the test fast; logic is identical
  vm.createContext(ctx);
  vm.runInContext(read("js/http.js"), ctx, { filename: "js/http.js" });
  vm.runInContext(read("js/csrf.js"), ctx, { filename: "js/csrf.js" });
  return ctx;
}

function fakeResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: null,
    json() { return Promise.resolve(data); }
  };
}

async function fetchStackTests() {
  console.log("\n[2] browser fetch stack (js/http.js + js/csrf.js) — one logical deadline");
  let calls = 0;
  let phase = "hang";
  const ctx = loadFetchStack((url, options) => {
    calls++;
    const u = String(url && url.url || url);
    if (phase === "hang") return new Promise(() => {});
    if (phase === "retry500") {
      return Promise.resolve(u.includes("/flaky") && calls % 3 !== 0
        ? fakeResponse(503, { message: "database unavailable" })
        : fakeResponse(200, { ok: true }));
    }
    if (phase === "post") {
      if (u.includes("/api/csrf-token")) return Promise.resolve(fakeResponse(200, { csrfToken: "tok" }));
      return Promise.resolve(fakeResponse(500, { message: "Database error" }));
    }
    return Promise.resolve(fakeResponse(200, { ok: true }));
  });

  // classification
  ctx.navigator.onLine = true;
  const netErr = new TypeError("Failed to fetch");
  let c = ctx.window.amsClassifyError(netErr);
  assert.strictEqual(c.kind, "network");
  assert.match(c.message, /server could not be reached/i);
  assert.doesNotMatch(c.message, /^No internet/i);
  ctx.navigator.onLine = false;
  c = ctx.window.amsClassifyError(new TypeError("Failed to fetch"));
  assert.strictEqual(c.kind, "offline");
  assert.match(c.message, /^No internet connection/i);
  ctx.navigator.onLine = true;
  const timeoutErr = new Error("took too long");
  timeoutErr.name = "TimeoutError";
  timeoutErr.code = "AMS_REQUEST_TIMEOUT";
  c = ctx.window.amsClassifyError(timeoutErr);
  assert.strictEqual(c.kind, "timeout");
  assert.match(c.message, /took too long/i);
  c = ctx.window.amsClassifyError(new Error("Invalid username or password"));
  assert.strictEqual(c.kind, "unknown");
  assert.strictEqual(c.message, "Invalid username or password", "server messages are kept verbatim");
  console.log("  ok - errors classify as timeout / offline / network, server wording preserved");

  // fast 503s still retry to success inside the one budget
  ctx.AMS_REQUEST_TIMEOUT_MS = 8000;
  phase = "retry500";
  calls = 0;
  const flaky = await withDeadline(ctx.window.fetch("/flaky-thing", { method: "GET" }), 8000, "fast-503 retries");
  assert.strictEqual(flaky.status, 200);
  assert.strictEqual(calls, 3, "two fast failures then success (calls=" + calls + ")");
  console.log("  ok - fast 500/503 answers still retry to success (cold-start case)");

  // POST is sent exactly once, with the CSRF token attached
  phase = "post";
  const seen = [];
  const ctx2 = loadFetchStack((url, options) => {
    const u = String(url && url.url || url);
    seen.push({ u, options });
    if (u.includes("/api/csrf-token")) return Promise.resolve(fakeResponse(200, { csrfToken: "tok-9" }));
    return Promise.resolve(fakeResponse(500, { message: "Database error" }));
  });
  ctx2.AMS_REQUEST_TIMEOUT_MS = 5000;
  const postRes = await ctx2.window.fetch("/save-thing", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.strictEqual(postRes.status, 500, "a failed write is handed to the page untouched");
  assert.strictEqual(seen.filter((s) => s.u.includes("/save-thing")).length, 1, "POST sent once");
  assert.strictEqual(seen.filter((s) => s.u.includes("/save-thing"))[0].options.headers["x-csrf-token"], "tok-9");
  console.log("  ok - writes are never retried and carry the CSRF token");

  // hanging GET: ONE logical deadline (not one per attempt)
  ctx.AMS_REQUEST_TIMEOUT_MS = 70;
  phase = "hang";
  calls = 0;
  const started = Date.now();
  await assert.rejects(
    withDeadline(ctx.window.fetch("/hanging-thing", { method: "GET" }), 5000, "hanging logical GET"),
    (err) => err.name === "TimeoutError" && err.code === "AMS_REQUEST_TIMEOUT" && err.kind === "timeout"
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 2500, "logical GET gave up promptly (took " + elapsed + "ms)");
  assert.strictEqual(calls, 1, "a hung attempt consumes the budget instead of multiplying it (calls=" + calls + ")");
  console.log("  ok - hanging GET stops at the single logical deadline (" + elapsed + "ms, 1 attempt)");
}

/* ------------------------------------------------------------------ */
/* 3. real server.js — healthy / hanging database / recovery           */
/* ------------------------------------------------------------------ */
/* A properly signed session cookie (same scheme express-session uses:
   HMAC-SHA256, base64, padding stripped) plus a valid-format device
   token, so requests really do take the session-store and
   remembered-device paths — exactly like a returning phone. */
const crypto = require("crypto");
function signedSessionCookie(sid) {
  const sig = crypto.createHmac("sha256", "connectivity-test-secret").update(sid).digest("base64").replace(/=+$/, "");
  return "s:" + sid + "." + sig;
}
const COOKIES = "connect.sid=" + encodeURIComponent(signedSessionCookie("connectivity-fake-session")) +
  "; ams_device=0123456789abcdef01234567." + "a".repeat(64);

async function healthyServerTests() {
  console.log("\n[3a] server with a healthy (stub) database");
  const port = 3471;
  const child = await bootChild(port, "healthy");
  try {
    let readiness = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      readiness = await request(port, "GET", "/api/readiness", { timeoutMs: 3000 });
      if (readiness.status === 200) break;
      await sleep(300);
    }
    assert.strictEqual(readiness.status, 200, "readiness becomes 200 when healthy: " + readiness.body);
    const rj = JSON.parse(readiness.body);
    assert.strictEqual(rj.ok, true);
    assert.strictEqual(rj.ready, true);
    assert.strictEqual(rj.database, "ready");
    console.log("  ok - /api/readiness 200 {database:\"ready\"} when healthy");

    const health = await request(port, "GET", "/api/health");
    assert.strictEqual(health.status, 200);
    assert.strictEqual(JSON.parse(health.body).database, "ready");
    console.log("  ok - /api/health 200 liveness agrees");

    const home = await request(port, "GET", "/");
    assert.strictEqual(home.status, 200);
    assert.match(home.body, /Ameenullah/);
    console.log("  ok - homepage renders (" + home.body.length + " bytes)");

    for (const p of ["/login.html", "/portal-login.html"]) {
      const page = await request(port, "GET", p);
      assert.strictEqual(page.status, 200, p + " renders");
    }
    console.log("  ok - staff login and student/parent login pages render");

    const me = await request(port, "GET", "/me");
    assert.strictEqual(me.status, 200);
    assert.strictEqual(JSON.parse(me.body).loggedIn, false);
    console.log("  ok - /me answers logged-out cleanly");

    const login = await request(port, "POST", "/login", { body: { username: "nobody", password: "wrong" } });
    assert.strictEqual(login.status, 401, "unknown user is a prompt 401, got " + login.status + " " + login.body);
    assert.ok(login.elapsedMs < 5000, "login answered promptly (" + login.elapsedMs + "ms)");
    console.log("  ok - POST /login reaches the database-backed check and answers 401 promptly");

    const portalLogin = await request(port, "POST", "/portal-login", { body: { student_id: "NOPE", password: "wrong" } });
    assert.strictEqual(portalLogin.status, 401, "unknown student is a prompt 401, got " + portalLogin.status);
    console.log("  ok - POST /portal-login answers 401 promptly");

    const appConfig = await request(port, "GET", "/api/app-config");
    assert.strictEqual(appConfig.status, 200);
    console.log("  ok - /api/app-config (mobile probe) answers 200");
  } finally {
    child.kill("SIGKILL");
  }
}

async function hangingDatabaseTests() {
  console.log("\n[3b] server with a database that never answers (the reported outage)");
  const port = 3472;
  const child = await bootChild(port, "hang");
  try {
    const readiness = await request(port, "GET", "/api/readiness", { cookie: COOKIES, timeoutMs: 5000 });
    assert.ok(readiness.elapsedMs < 2500, "readiness answered promptly despite hanging DB (" + readiness.elapsedMs + "ms)");
    assert.strictEqual(readiness.status, 503);
    const rj = JSON.parse(readiness.body);
    assert.strictEqual(rj.ok, false);
    assert.strictEqual(rj.ready, false);
    assert.ok(rj.database === "initializing" || rj.database === "unavailable", "database state named: " + rj.database);
    console.log("  ok - /api/readiness with cookies: instant 503 {database:\"" + rj.database + "\"}, no hang");

    const health = await request(port, "GET", "/api/health", { cookie: COOKIES, timeoutMs: 5000 });
    assert.strictEqual(health.status, 200);
    assert.ok(health.elapsedMs < 2500, "health answered promptly (" + health.elapsedMs + "ms)");
    console.log("  ok - /api/health with cookies: instant 200 liveness");

    const js = await request(port, "GET", "/js/http.js", { cookie: COOKIES, timeoutMs: 5000 });
    assert.strictEqual(js.status, 200);
    assert.ok(js.elapsedMs < 1500, "static asset skipped the session lookup (" + js.elapsedMs + "ms)");
    console.log("  ok - static JS with a session cookie does not wait on the session store");

    const appConfig = await request(port, "GET", "/api/app-config", { timeoutMs: 5000 });
    assert.strictEqual(appConfig.status, 200);
    console.log("  ok - /api/app-config (mobile probe) still answers while the database hangs");

    const login = await request(port, "POST", "/login", { body: { username: "x", password: "y" }, timeoutMs: 5000 });
    assert.strictEqual(login.status, 503, "login refuses honestly while the database is not ready, got " + login.status);
    assert.match(login.body, /database initialization is not ready/i);
    assert.doesNotMatch(login.body, /no internet/i);
    console.log("  ok - POST /login: prompt 503 naming the database, not the user's internet");

    const homeStart = Date.now();
    const home = await request(port, "GET", "/", { cookie: COOKIES, timeoutMs: 15000 });
    assert.strictEqual(home.status, 200);
    assert.match(home.body, /Ameenullah/);
    assert.ok(Date.now() - homeStart < 12000, "homepage bounded despite hangs (" + (Date.now() - homeStart) + "ms)");
    console.log("  ok - homepage still renders (bounded session/device fallbacks, " + (Date.now() - homeStart) + "ms)");
  } finally {
    child.kill("SIGKILL");
  }
}

async function recoveryTests() {
  console.log("\n[3c] server recovers by itself when the database comes back");
  const port = 3473;
  const child = await bootChild(port, "recover");
  try {
    let sawNotReady = false;
    let recovered = null;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      const res = await request(port, "GET", "/api/readiness", { timeoutMs: 3000 });
      if (res.status === 503) sawNotReady = true;
      if (res.status === 200) { recovered = res; break; }
      await sleep(300);
    }
    assert.ok(sawNotReady, "readiness honestly reported not-ready while the database was down");
    assert.ok(recovered, "readiness recovered to 200 without a restart");
    assert.strictEqual(JSON.parse(recovered.body).database, "ready");
    console.log("  ok - readiness: 503 while database down -> 200 {database:\"ready\"} after recovery, same process");
  } finally {
    child.kill("SIGKILL");
  }
}

/* ------------------------------------------------------------------ */
/* 4. Android shell sources                                            */
/* ------------------------------------------------------------------ */
function androidShellTests() {
  console.log("\n[4] Android shell — bounded probe, honest wording");
  const splash = read("mobile-app/www/index.html");
  assert.match(splash, /OVERALL_MS = 55000/, "one overall probe deadline");
  assert.match(splash, /Your internet connection looks available, but the school server/, "online-but-server-down wording");
  const noInternetMentions = splash.split("No internet connection detected on this phone").length - 1;
  assert.strictEqual(noInternetMentions, 3, "\"no internet\" wording only for the device-offline branches (found " + noInternetMentions + ")");
  assert.doesNotMatch(splash, /Fallback opaque probe \(works even before/, "no wasteful second probe to a dead host");
  console.log("  ok - splash: single overall deadline, 'no internet' only when the phone reports offline");

  const java = read("android/app/src/main/java/com/ameenullah/school/MainActivity.java");
  const start = java.indexOf("onReceivedError");
  const end = java.indexOf("onReceivedHttpError", start);
  const block = java.slice(start, end);
  assert.match(block, /isDeviceOffline\(\)/, "native error handler checks real connectivity");
  assert.match(block, /LOCAL_OFFLINE_URL/, "offline page still used when genuinely offline");
  assert.match(block, /LOCAL_SPLASH_URL/, "server-unreachable goes to the probing splash");
  assert.match(java, /NET_CAPABILITY_INTERNET/, "connectivity check via ConnectivityManager");
  console.log("  ok - MainActivity: offline page only when the device is offline; otherwise the auto-retry splash");
}

/* ------------------------------------------------------------------ */
/* 5. service-worker update path (phones stuck on an old worker)       */
/* ------------------------------------------------------------------ */
function swUpdatePathTests() {
  console.log("\n[5] service-worker update path — stale workers escape on the next load");

  const server = read("server.js");
  const routeIdx = server.indexOf('app.get("/sw.js"');
  const staticIdx = server.indexOf("express.static(__dirname)");
  assert.ok(routeIdx !== -1, "server has a dedicated /sw.js route");
  assert.ok(staticIdx !== -1 && routeIdx < staticIdx, "/sw.js route is registered before express.static");
  const routeBlock = server.slice(routeIdx, staticIdx);
  assert.match(routeBlock, /Cache-Control", "no-cache"/, "/sw.js is served no-cache so update checks fetch fresh bytes");
  console.log("  ok - server.js: /sw.js served no-cache before static");

  assert.match(read("sw.js"), /ameenullah-shell-v78/, "worker cache bumped so installed workers replace their shell");
  console.log("  ok - sw.js: cache ameenullah-shell-v78");

  const pwa = read("js/pwa.js");
  assert.match(pwa, /registerSw\(\);/, "registration runs immediately, not gated on window load");
  assert.doesNotMatch(pwa, /addEventListener\("load"/, "no load-gated registration left");
  assert.match(pwa, /\.update\(\)/, "explicit update() check after registering");
  assert.match(pwa, /controllerchange/, "page reloads once when a new worker takes control");
  assert.match(pwa, /visibilitychange/, "update re-checked when the page becomes visible again");
  console.log("  ok - js/pwa.js: immediate register + forced update checks + reload on takeover");

  const offline = read("offline.html");
  assert.match(offline, /serviceWorker[\s\S]*?register\("sw\.js"/, "offline page registers the worker");
  assert.match(offline, /\.update\(\)/, "offline page forces an update check");
  assert.match(offline, /controllerchange/, "offline page reloads when a new worker takes control");
  assert.match(offline, /\/api\/readiness/, "offline page polls readiness to recover by itself");
  console.log("  ok - offline.html: self-updating, recovers without the user tapping anything");
}

/* ------------------------------------------------------------------ */
(async function main() {
  await serviceWorkerTests();
  await fetchStackTests();
  await healthyServerTests();
  await hangingDatabaseTests();
  await recoveryTests();
  androidShellTests();
  swUpdatePathTests();
  console.log("\nconnectivity tests: all groups passed");
})().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
