/* ====================================================================
   NEW FILE (PWA conversion): Service Worker
   --------------------------------------------------------------------
   What this does:
     1. Makes the website installable as a phone / desktop app.
     2. Speeds up loading by caching ONLY static files (css, js,
        images, icons) using "stale-while-revalidate".
     3. Shows a friendly offline page when there is no internet
        (instead of the browser's dinosaur error page).

   SAFETY (result-system protection):
     - HTML pages and ALL server data (results, scores, students,
       dashboards, login, etc.) ALWAYS come from the live network.
       They are NEVER served from cache, so results can never be stale.
     - This worker touches nothing in the database and changes no
       route, query, or calculation. It is 100% additive.
   ==================================================================== */

// FIX (pack 106): refresh the shared full sidebars and quick navigation on every role section.
const CACHE_NAME = "ameenullah-shell-v78" // CHANGED (stay-signed-in pack): one sign-in per device - login.html / js/login.js / portal-login.html / js/portal-login.js / settings.html / mobile splash now auto-continue a signed-in device instead of showing a login form (server: auth-remember.js + /app-start). Bump so phones drop the old login pages // PREVIOUS: v74 // CHANGED (mobile app pack): Android APK + /api/app-config + /download/app.apk + website Download Android App button + native WebView guard in js/pwa.js // PREVIOUS (pack 114 - exam save icon + per-page font/spacing + selected words): a floating Save icon now sits on the exam space (plus Ctrl/Cmd+S and a Save in Step 1, Step 2 and the Exam Space panel) - a blank title is auto-filled, a missing detail opens Step 1, and an empty paper still saves; font size and spacing are stored PER PAGE (data-page-font-pt / data-page-spacing inside the saved HTML) so changing one page never restyles the other pages or another exam in the booklet; and highlighting words and pressing A+ / A- (or picking a word size) resizes ONLY those words, with the enlargement surviving later page-size changes. Bump so phones drop the old js/exam.js + css/exam.css // PREVIOUS (pack 113 - exam question order): typing inside an earlier question no longer throws it to the bottom of the page (the "jumping up and down" from the third question on), and "Duplicate" now copies the questions + cover instead of producing a blank paper. Bump so phones drop the old js/exam.js // PREVIOUS (pack 112): picking a student on the scores page now puts the score entered BEFORE back on the form (and lists it in the table), saving UPDATEs that row instead of adding a duplicate, the batch tab opens with the remembered class already filled with its saved scores, and /save-result / /search-result never keep two rows for the same student/term/session/subject - bump so phones drop the old scores.html / js/app.js / js/scores-batch.js / server responses // PREVIOUS (pack 111): the batch entry Save bar is no longer covered by the bottom quick-nav and the student/subject pickers are no longer rebuilt on top of themselves // PREVIOUS (pack 111 base = timetable signature fix): the الجدول الدراسي sheet now stamps the school's saved Principal + Head Teacher signatures. Bump so phones drop the old timetable js/css and the stale signature images // PREVIOUS (pack 108): the Mark Register never 500s any more - every attendance query now reads the real schema first (missing attendance table / missing class_name, att_date, status or marked_by column / mixed collations all handled), the register route no longer needs attendance.class_name at all, saved marks merge in JS, and if the marks half still fails the class list is drawn with everyone Present; the page now shows the database's own sentence instead of "status 500" and recovers from the class list on any failure; csrf.js names the failing URL in the console and retries idempotent GETs on 500/502/503/504 too. Bump so phones drop the old register code // const PRECACHE = ["offline.html", "images/LOGO.JPG", "icons/icon-192.png"];

/* FIX (report-search repair): this PRECACHE definition had been swallowed
   into the one-line CACHE_NAME comment above (it sits after "//" on that
   line), so precache() referenced an undefined name, the install event
   rejected, and NO service-worker update has installed since - phones
   kept an older worker and its cache alive, which is how a stale
   student-result.html could pair with fresh js/result.js. Restored as
   its own line, with the v71 bump, so updates flow and old caches are
   dropped on activate again. */
const PRECACHE = ["offline.html", "js/http.js", "images/LOGO.JPG", "icons/icon-192.png"];

/* FIX (connectivity): every network wait in this worker is bounded.
   Previously a navigation fetch had NO timeout at all, so when Render was
   still waking the server (or the server accepted the connection and then
   stalled on a busy database) the browser simply sat on a blank loading
   screen. When the pending fetch eventually failed, the catch below
   served offline.html — whose text says there is no internet connection —
   even though the phone's internet was fine and the *server* was the
   thing that had not answered. The worker now distinguishes:
     - device reports itself offline  -> the real cached offline page;
     - server unreachable / slow / 502-504, device online -> a self
       contained "server is waking up" page that polls /api/readiness
       and reloads the requested page by itself once the server (and
       its database) is ready. It never claims the internet is down.
   The timeouts can be shortened by tests via self.__AMS_SW_*_TIMEOUT_MS. */
const NAV_TIMEOUT_MS = (typeof self.__AMS_SW_NAV_TIMEOUT_MS === "number" && self.__AMS_SW_NAV_TIMEOUT_MS > 0)
  ? self.__AMS_SW_NAV_TIMEOUT_MS : 10000;
const CODE_TIMEOUT_MS = (typeof self.__AMS_SW_CODE_TIMEOUT_MS === "number" && self.__AMS_SW_CODE_TIMEOUT_MS > 0)
  ? self.__AMS_SW_CODE_TIMEOUT_MS : 8000;
const STATIC_TIMEOUT_MS = (typeof self.__AMS_SW_STATIC_TIMEOUT_MS === "number" && self.__AMS_SW_STATIC_TIMEOUT_MS > 0)
  ? self.__AMS_SW_STATIC_TIMEOUT_MS : 8000;
/* FIX (connectivity v78): after the first navigation wait times out
   while the device is online, one quick /api/readiness probe tells a
   slow-but-awake server (poor mobile link) apart from a still-waking
   one. Awake -> retry the page once with the longer allowance; still
   waking -> the auto-retry page, which keeps polling by itself. */
const NAV_RETRY_TIMEOUT_MS = (typeof self.__AMS_SW_NAV_RETRY_TIMEOUT_MS === "number" && self.__AMS_SW_NAV_RETRY_TIMEOUT_MS > 0)
  ? self.__AMS_SW_NAV_RETRY_TIMEOUT_MS : 30000;
const PROBE_TIMEOUT_MS = (typeof self.__AMS_SW_PROBE_TIMEOUT_MS === "number" && self.__AMS_SW_PROBE_TIMEOUT_MS > 0)
  ? self.__AMS_SW_PROBE_TIMEOUT_MS : 5000;

// Only these file types are ever cached (static assets only).
const STATIC_EXT = /\.(css|js|png|jpe?g|gif|svg|webp|ico|woff2?|webmanifest)$/i;
// FIX (pack 24 - owner: "the exam only shows the cover"): JS and CSS are
// CODE - serving a stale cached copy first (old behaviour) meant phones
// could run weeks-old exam/result logic after an update. Code now goes
// NETWORK-FIRST (fresh the very next load; cache is only the offline
// fallback). Images/fonts keep the fast stale-while-revalidate path.
const CODE_EXT = /\.(css|js)$/i;

self.addEventListener("install", (event) => {
  event.waitUntil(precache());
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  // Remove old cache versions from previous deployments.
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;

  // Only GET requests within our own site are handled.
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Static files: CODE network-first (pack 24), images/fonts cache-first.
  if (CODE_EXT.test(url.pathname)) {
    event.respondWith(networkFirst(req));
    return;
  }
  if (STATIC_EXT.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(req));
    return;
  }

  // Page navigations: always try the live server first, but only for a
  // bounded time. Show the offline page ONLY when this device itself
  // reports that it is offline; a server that is waking up, unreachable
  // or answering 502/503/504 gets the auto-retry page instead (see
  // handleNavigation below) so the user is never told their internet is
  // down because our server was slow.
  if (req.mode === "navigate") {
    event.respondWith(handleNavigation(req));
    return;
  }

  // Everything else (API calls, login, results...): straight to network.
});

/* ------------------------- helpers ------------------------- */

/* Bounded fetch: races the network against a deadline. For ordinary
   subresource requests the underlying fetch is also aborted on timeout;
   for navigations we only stop *waiting* (some browsers reject an
   AbortSignal combined with a navigate-mode request, and the synthetic
   retry page takes over either way). A late rejection of the abandoned
   fetch is swallowed so it can never surface as an unhandled error. */
function fetchWithTimeout(input, ms, useSignal) {
  let fetchPromise = null;
  let controller = null;
  if (useSignal && typeof AbortController !== "undefined") {
    controller = new AbortController();
    try {
      fetchPromise = fetch(input, { signal: controller.signal });
    } catch (e) {
      fetchPromise = null;
      controller = null;
    }
  }
  if (!fetchPromise) {
    try {
      fetchPromise = fetch(input);
    } catch (e) {
      fetchPromise = Promise.reject(e);
    }
  }
  Promise.resolve(fetchPromise).catch(function () { /* late failure after a timeout */ });
  let timer = null;
  const timeout = new Promise(function (resolve, reject) {
    timer = setTimeout(function () {
      if (controller) {
        try { controller.abort(); } catch (e) { /* already settled */ }
      }
      const err = new Error("Network request timed out");
      err.name = "TimeoutError";
      err.code = "AMS_REQUEST_TIMEOUT";
      reject(err);
    }, ms);
  });
  return Promise.race([fetchPromise, timeout]).finally(function () {
    if (timer) clearTimeout(timer);
  });
}

function deviceReportsOffline() {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

/* Self-contained "server is waking up" page for navigations that could
   not be served because the SERVER did not answer in time (device is
   online). It polls /api/readiness — which the server answers from its
   in-memory startup state without touching the database — and reloads
   the original URL itself as soon as the server reports ready. While
   readiness says 503 it explains, accurately, that the server is
   reachable but its database is not ready yet. If the device later
   goes offline the wording updates to match. No external assets, so it
   renders even while the server is still down. */
function wakingPageResponse() {
  const html =
    "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"UTF-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">" +
    "<title>Connecting… | Ameenullah School of Arabic and Islamic Studies</title>" +
    "<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:'Segoe UI',system-ui,Arial,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;background:linear-gradient(160deg,#2f5021,#1d3514);color:#fff;text-align:center;padding:24px}.card{background:#fff;color:#2b2b2b;border-radius:20px;padding:36px 30px;max-width:440px;width:100%;box-shadow:0 20px 60px rgba(0,0,0,.35)}h1{font-size:1.3rem;color:#2f5021;margin:12px 0 8px}.school{font-size:.78rem;color:#7a8f6a;text-transform:uppercase;letter-spacing:1px;margin-bottom:14px}p{font-size:.95rem;line-height:1.55;color:#555;margin-bottom:20px}.spin{width:34px;height:34px;margin:0 auto;border-radius:50%;border:4px solid #dfe8d4;border-top-color:#2f5021;animation:s 1s linear infinite}@keyframes s{to{transform:rotate(360deg)}}button{background:#2f5021;color:#fff;border:none;border-radius:999px;padding:12px 34px;font-size:1rem;font-weight:600;cursor:pointer}button:hover{background:#3c6729}</style>" +
    "</head><body><div class=\"card\">" +
    "<div class=\"school\">Ameenullah School of Arabic &amp; Islamic Studies</div>" +
    "<div class=\"spin\" aria-hidden=\"true\"></div>" +
    "<h1>The school server is taking a little while</h1>" +
    "<p id=\"amsState\">This usually means the school server is waking up or busy, rather than a problem with your internet connection. This page keeps trying by itself and will open the school portal automatically as soon as the server is ready.</p>" +
    "<button type=\"button\" onclick=\"window.location.reload()\">Try Again Now</button>" +
    "</div><script>" +
    "(function(){var state=document.getElementById('amsState');" +
    "function setState(t){if(state)state.textContent=t;}" +
    "function schedule(){setTimeout(poll,3000);}" +
    "function poll(){var ctrl=typeof AbortController!=='undefined'?new AbortController():null;" +
    "var timer=setTimeout(function(){if(ctrl){try{ctrl.abort();}catch(e){}}},6000);" +
    "var opts={cache:'no-store',credentials:'same-origin'};if(ctrl)opts.signal=ctrl.signal;" +
    "fetch('/api/readiness',opts).then(function(res){clearTimeout(timer);" +
    "if(res.ok){window.location.reload();return;}" +
    "if(res.status===503){setState('The school server is reachable, but its database is not ready yet. This page will keep trying and will open automatically as soon as the database is ready.');}" +
    "schedule();}).catch(function(){clearTimeout(timer);" +
    "if(typeof navigator!=='undefined'&&navigator.onLine===false){setState('This device appears to be offline now. Turn on mobile data or Wi-Fi — this page will continue by itself as soon as a connection is available.');}" +
    "schedule();});}" +
    "window.addEventListener('online',function(){window.location.reload();});" +
    "poll();})();" +
    "<\/script></body></html>";
  return new Response(html, {
    status: 503,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
  });
}

/* Navigation policy (connectivity fix):
   - server answers (any status except a proxy wake-up 502/503/504):
     pass the real response through untouched;
   - server answers 502/503/504 (host waking / gateway): auto-retry page;
   - network failure or timeout AND device reports offline: the cached
     offline.html (the genuine no-internet fallback);
   - network failure or timeout AND device online: the server is
     unreachable or still waking — auto-retry page, never "no internet". */
async function handleNavigation(req) {
  try {
    const res = await fetchWithTimeout(req, NAV_TIMEOUT_MS, false);
    if (res && (res.status === 502 || res.status === 503 || res.status === 504)) {
      return wakingPageResponse();
    }
    return res;
  } catch (err) {
    if (deviceReportsOffline()) {
      const offline = await caches.match("offline.html").catch(function () { return null; });
      if (offline) return offline;
      return wakingPageResponse();
    }
    /* Device online: the server may be awake but this page fetch slow
       (cold-start tail or poor mobile link). Probe readiness once,
       quickly: if the server is actually ready, retry the page with a
       longer allowance instead of bouncing the user between the
       auto-retry page and reloads. If it is still waking (or the
       probe itself fails), the auto-retry page takes over and keeps
       polling until the server is ready. */
    try {
      const probe = await fetchWithTimeout("/api/readiness", PROBE_TIMEOUT_MS, true);
      if (probe && probe.ok) {
        const retry = await fetchWithTimeout(req, NAV_RETRY_TIMEOUT_MS, false);
        if (retry && retry.status !== 502 && retry.status !== 503 && retry.status !== 504) {
          return retry;
        }
      }
    } catch (probeErr) { /* still waking / unreachable: auto-retry page below */ }
    return wakingPageResponse();
  }
}

async function precache() {
  const cache = await caches.open(CACHE_NAME);
  // Cache each file independently so one missing file (or a server that
  // is still waking up) can't prevent the whole worker from installing.
  await Promise.all(
    PRECACHE.map((file) =>
      fetchWithTimeout(file, 15000, false)
        .then((res) => (res && res.ok ? cache.put(file, res) : null))
        .catch((err) => console.warn("PWA: could not precache", file, err))
    )
  );
}

// pack 24: fresh copy wins immediately; the cache silently backs up offline.
// FIX (connectivity): the wait is bounded — a hung server now falls back
// to the cached code within CODE_TIMEOUT_MS instead of blocking the
// page's <script>/<link> loading (and first paint) indefinitely.
async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const fresh = await fetchWithTimeout(req, CODE_TIMEOUT_MS, true);
    if (fresh.ok) cache.put(req, fresh.clone());
    return fresh;
  } catch (err) {
    const cached = await cache.match(req);
    if (cached) return cached;
    throw err;
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  const freshFetch = fetchWithTimeout(req, STATIC_TIMEOUT_MS, true)
    .then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() =>
      cached || new Response("", { status: 504, headers: { "Cache-Control": "no-store" } })
    );
  return cached || freshFetch;
}

/* ==========================================================================
   NEW (pack 32): WEB PUSH handlers. The server sends one JSON payload per
   alert; we ring with the school logo and open the right page on tap.
   Cached app-shell behaviour above is completely untouched by these.
   ========================================================================== */
self.addEventListener("push", function (event) {
    let d = {};
    try { d = event.data ? event.data.json() : {}; } catch (e) { /* empty payload */ }
    const opts = {
        body: d.body || "",
        icon: "icons/icon-192.png",
        badge: "icons/icon-192.png",
        tag: d.tag || ("ams-" + Date.now()),
        renotify: true,
        vibrate: [90, 40, 90],
        data: { url: d.url || "/" }
    };
    event.waitUntil(self.registration.showNotification(d.title || "Ameenullah School", opts));
});

self.addEventListener("notificationclick", function (event) {
    event.notification.close();
    const target = (event.notification.data && event.notification.data.url) || "/";
    event.waitUntil(
        clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (wins) {
            for (const w of wins) {
                if (w.url.indexOf(target.replace(/^\//, "")) !== -1 && "focus" in w) {
                    if (w.navigate) w.navigate(target);
                    return w.focus();
                }
            }
            return clients.openWindow(target);
        })
    );
});
