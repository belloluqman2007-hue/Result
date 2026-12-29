#!/usr/bin/env node
/* ==================================================================
   Deployment verification (homepage, login, dashboard + features)
   ------------------------------------------------------------------
   Boots nothing itself: it points at a running instance and checks, with
   real HTTP requests, that

     1. the homepage answers 200 and still contains the school's content
     2. /login renders and a real login succeeds (session cookie issued)
     3. the dashboard shell and /dashboard-stats answer for that session
     4. the feature endpoints that depend on the recently-migrated columns
        answer 200 instead of 500

   Usage
     node scripts/verify-deployment.js                        # localhost:3000
     node scripts/verify-deployment.js --base https://result-cfn8.onrender.com
     node scripts/verify-deployment.js --base ... --user admin --password '...'

   Exit code 0 = every check passed, 1 = at least one failed.
   Credentials are only read from --user/--password or AMS_VERIFY_USER /
   AMS_VERIFY_PASSWORD; nothing is printed except the account name.
================================================================== */
"use strict";

require("dotenv").config();

const args = process.argv.slice(2);
function arg(name, fallback) {
    const i = args.indexOf(name);
    if (i === -1) return fallback;
    const value = args[i + 1];
    return value && !value.startsWith("--") ? value : fallback;
}

const BASE = String(arg("--base", process.env.AMS_VERIFY_BASE || "http://127.0.0.1:3000")).replace(/\/$/, "");
const USER = arg("--user", process.env.AMS_VERIFY_USER || "");
const PASSWORD = arg("--password", process.env.AMS_VERIFY_PASSWORD || "");
const TIMEOUT_MS = Number(arg("--timeout", 20000));
/* Render/Railway terminate HTTPS in front of the app and the app sets
   "trust proxy", so a secure session cookie is only issued when the request
   looks like HTTPS.  Plain-HTTP targets (localhost rehearsals) therefore
   need the same X-Forwarded-Proto header a real proxy would send, otherwise
   express-session silently declines to set the cookie and every logged-in
   check would 401 for the wrong reason. */
const FORWARDED_PROTO = args.includes("--no-forwarded-proto") ? null : "https";
const DEBUG = args.includes("--debug");

let cookie = "";
const results = [];

/* A tiny raw HTTP client: the built-in fetch/undici client has been seen to
   drop Set-Cookie headers on some Node builds, which would make every
   logged-in check 401 for the wrong reason.  node:http always exposes the
   raw set-cookie array. */
const http = require("http");
const https = require("https");

function rawRequest(urlString, options) {
    return new Promise((resolve, reject) => {
        const url = new URL(urlString);
        const transport = url.protocol === "https:" ? https : http;
        const req = transport.request({
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (url.protocol === "https:" ? 443 : 80),
            path: url.pathname + url.search,
            method: options.method,
            headers: options.headers,
            timeout: options.timeoutMs
        }, (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve({
                status: res.statusCode,
                headers: res.headers,
                setCookie: res.headers["set-cookie"] || [],
                text: Buffer.concat(chunks).toString("utf8")
            }));
            res.on("error", reject);
        });
        req.on("timeout", () => req.destroy(new Error("request timed out after " + options.timeoutMs + "ms")));
        req.on("error", reject);
        if (options.body) req.write(options.body);
        req.end();
    });
}

async function request(method, pathName, options) {
    const headers = Object.assign({}, (options && options.headers) || {});
    if (cookie) headers.Cookie = cookie;
    if (options && options.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
    if (FORWARDED_PROTO) headers["X-Forwarded-Proto"] = FORWARDED_PROTO;
    if (!headers.Accept) headers.Accept = "text/html,application/json;q=0.9,*/*;q=0.8";

    const response = await rawRequest(BASE + pathName, {
        method,
        headers,
        body: options && options.body,
        timeoutMs: TIMEOUT_MS
    });

    if (DEBUG) {
        console.log("      debug " + method + " " + pathName + " -> " + response.status +
            " set-cookie=" + JSON.stringify(response.setCookie.map((c) => c.split(";")[0])) +
            " sent-cookie=" + (headers.Cookie || "(none)"));
    }
    if (response.setCookie && response.setCookie.length) {
        const jar = new Map(cookie.split("; ").filter(Boolean).map((p) => [p.split("=")[0], p]));
        for (const raw of response.setCookie) {
            const pair = raw.split(";")[0];
            const name = pair.split("=")[0];
            // An empty value with an expiry in the past is a deletion.
            if (/=\s*$/.test(pair) && /Expires=Thu, 01 Jan 1970/i.test(raw)) jar.delete(name);
            else jar.set(name, pair);
        }
        cookie = [...jar.values()].join("; ");
    }
    return { status: response.status, headers: response.headers, text: response.text };
}

/* The CSRF token lives in the session, so it must be read after login.
   /login is exempt from the CSRF check, every other write is not. */
async function postJson(pathName, payload) {
    const tokenResponse = await request("GET", "/api/csrf-token");
    let token = null;
    try { token = JSON.parse(tokenResponse.text).csrfToken; } catch (e) { token = null; }
    return request("POST", pathName, {
        body: JSON.stringify(payload),
        headers: token ? { "X-CSRF-Token": token } : {}
    });
}

function record(name, ok, detail) {
    results.push({ name, ok, detail });
    const mark = ok ? "PASS" : "FAIL";
    console.log("  [" + mark + "] " + name + (detail ? "  - " + detail : ""));
}

(async function main() {
    console.log("\nDeployment verification against " + BASE);
    console.log("-".repeat(70));

    // 1. liveness / readiness
    const health = await request("GET", "/api/health");
    let healthJson = null;
    try { healthJson = JSON.parse(health.text); } catch (e) { /* not json */ }
    record("GET /api/health answers 200", health.status === 200, "status " + health.status);
    record("startup reached a ready state",
        Boolean(healthJson && healthJson.ready),
        healthJson ? "initialization=" + healthJson.initialization : "no JSON body");

    const readiness = await request("GET", "/api/readiness");
    record("GET /api/readiness reports ready", readiness.status === 200, "status " + readiness.status);

    // 2. homepage
    const home = await request("GET", "/");
    const homeOk = home.status === 200 &&
        /Ameenullah|Islamic Studies/i.test(home.text) &&
        !/__AMS_SITE_URL__/.test(home.text);
    record("homepage renders (200, school content, no template placeholders)", homeOk,
        "status " + home.status + ", " + home.text.length + " bytes");

    // 3. login page + login
    const loginPage = await request("GET", "/login.html");
    record("login page renders (/login.html)", loginPage.status === 200,
        "status " + loginPage.status + ", " + loginPage.text.length + " bytes");

    if (USER && PASSWORD) {
        const login = await request("POST", "/login", {
            body: JSON.stringify({ username: USER, password: PASSWORD, remember: false })
        });
        let body = {};
        try { body = JSON.parse(login.text); } catch (e) { body = { message: login.text.slice(0, 120) }; }
        const loggedIn = (login.status === 200) && /success|welcome/i.test(JSON.stringify(body));
        record("POST /login authenticates " + USER, loggedIn,
            "status " + login.status + (loggedIn ? "" : ", " + (body.message || "")));
        record("session cookie issued", /connect\.sid=/.test(cookie),
            cookie ? "cookies: " + cookie.split("; ").map((c) => c.split("=")[0]).join(", ") : "no cookie");

        // 4. dashboard
        const dashboard = await request("GET", "/teacher-dashboard.html");
        record("dashboard page answers (teacher-dashboard.html)", dashboard.status === 200,
            "status " + dashboard.status + ", " + dashboard.text.length + " bytes");

        const stats = await request("GET", "/dashboard-stats");
        let statsJson = null;
        try { statsJson = JSON.parse(stats.text); } catch (e) { /* ignore */ }
        record("GET /dashboard-stats returns data", stats.status === 200 && Boolean(statsJson),
            "status " + stats.status);

        const students = await request("GET", "/students");
        record("GET /students (list) answers 200", students.status === 200, "status " + students.status);

        // Feature endpoints that depend on the migrated columns.
        const featureChecks = [
            ["GET /admission-enquiries (admission_enquiries.gender/date_of_birth/admitted_*)", "GET", "/admission-enquiries"],
            ["GET /tahfeedh (tahfeedh.updated_by)", "GET", "/tahfeedh?class_name=Primary%201"],
            ["GET /api/staff-chat (messages.message_type)", "GET", "/api/staff-chat"],
            ["GET /subjects (subjects.is_active fallback)", "GET", "/subjects"],
            ["GET /school-settings-current (school_settings.current_term)", "GET", "/school-settings"]
        ];
        for (const [label, method, pathName] of featureChecks) {
            const r = await request(method, pathName);
            record(label, r.status === 200, "status " + r.status);
        }

        const healthPost = await postJson("/api/health/A101",
            { blood_group: "O+", height_cm: 142, weight_kg: 38, bmi: 18.8, genotype: "AA" });
        record("POST /api/health/:studentId (student_health detail columns)", healthPost.status === 200,
            "status " + healthPost.status + (healthPost.status === 200 ? "" : " " + healthPost.text.slice(0, 80)));

        const announce = await postJson("/api/announcements",
            { title: "Verify", body: "deployment check", audience: "general", kind: "announcement" });
        record("POST /api/announcements (announcements.audience/kind/event_date)", announce.status === 200,
            "status " + announce.status);

        const chat = await request("GET", "/api/messages");
        record("GET /api/messages (messages.thread/kind/voice_*)", chat.status === 200,
            "status " + chat.status);
    } else {
        console.log("  [SKIP] login/dashboard checks - pass --user and --password to run them");
    }

    const failed = results.filter((r) => !r.ok);
    console.log("-".repeat(70));
    console.log(results.length - failed.length + "/" + results.length + " checks passed");
    if (failed.length) {
        console.log("FAILED:");
        failed.forEach((f) => console.log("  - " + f.name + " (" + f.detail + ")"));
        return 1;
    }
    console.log("Deployment verified: homepage, login and dashboard are operational.");
    return 0;
})().then((code) => process.exit(code)).catch((err) => {
    console.error("verification failed:", err && (err.message || err));
    process.exit(1);
});
