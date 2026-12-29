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
const CACHE_NAME = "ameenullah-shell-v76" // CHANGED (stay-signed-in pack): one sign-in per device - login.html / js/login.js / portal-login.html / js/portal-login.js / settings.html / mobile splash now auto-continue a signed-in device instead of showing a login form (server: auth-remember.js + /app-start). Bump so phones drop the old login pages // PREVIOUS: v74 // CHANGED (mobile app pack): Android APK + /api/app-config + /download/app.apk + website Download Android App button + native WebView guard in js/pwa.js // PREVIOUS (pack 114 - exam save icon + per-page font/spacing + selected words): a floating Save icon now sits on the exam space (plus Ctrl/Cmd+S and a Save in Step 1, Step 2 and the Exam Space panel) - a blank title is auto-filled, a missing detail opens Step 1, and an empty paper still saves; font size and spacing are stored PER PAGE (data-page-font-pt / data-page-spacing inside the saved HTML) so changing one page never restyles the other pages or another exam in the booklet; and highlighting words and pressing A+ / A- (or picking a word size) resizes ONLY those words, with the enlargement surviving later page-size changes. Bump so phones drop the old js/exam.js + css/exam.css // PREVIOUS (pack 113 - exam question order): typing inside an earlier question no longer throws it to the bottom of the page (the "jumping up and down" from the third question on), and "Duplicate" now copies the questions + cover instead of producing a blank paper. Bump so phones drop the old js/exam.js // PREVIOUS (pack 112): picking a student on the scores page now puts the score entered BEFORE back on the form (and lists it in the table), saving UPDATEs that row instead of adding a duplicate, the batch tab opens with the remembered class already filled with its saved scores, and /save-result / /search-result never keep two rows for the same student/term/session/subject - bump so phones drop the old scores.html / js/app.js / js/scores-batch.js / server responses // PREVIOUS (pack 111): the batch entry Save bar is no longer covered by the bottom quick-nav and the student/subject pickers are no longer rebuilt on top of themselves // PREVIOUS (pack 111 base = timetable signature fix): the الجدول الدراسي sheet now stamps the school's saved Principal + Head Teacher signatures. Bump so phones drop the old timetable js/css and the stale signature images // PREVIOUS (pack 108): the Mark Register never 500s any more - every attendance query now reads the real schema first (missing attendance table / missing class_name, att_date, status or marked_by column / mixed collations all handled), the register route no longer needs attendance.class_name at all, saved marks merge in JS, and if the marks half still fails the class list is drawn with everyone Present; the page now shows the database's own sentence instead of "status 500" and recovers from the class list on any failure; csrf.js names the failing URL in the console and retries idempotent GETs on 500/502/503/504 too. Bump so phones drop the old register code // const PRECACHE = ["offline.html", "images/LOGO.JPG", "icons/icon-192.png"];

/* FIX (report-search repair): this PRECACHE definition had been swallowed
   into the one-line CACHE_NAME comment above (it sits after "//" on that
   line), so precache() referenced an undefined name, the install event
   rejected, and NO service-worker update has installed since - phones
   kept an older worker and its cache alive, which is how a stale
   student-result.html could pair with fresh js/result.js. Restored as
   its own line, with the v71 bump, so updates flow and old caches are
   dropped on activate again. */
const PRECACHE = ["offline.html", "js/http.js", "images/LOGO.JPG", "icons/icon-192.png"];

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

  // Page navigations: always try the live server first. Show the
  // offline page ONLY if the network itself is unreachable.
  if (req.mode === "navigate") {
    event.respondWith(fetch(req).catch(() => caches.match("offline.html")));
    return;
  }

  // Everything else (API calls, login, results...): straight to network.
});

/* ------------------------- helpers ------------------------- */

async function precache() {
  const cache = await caches.open(CACHE_NAME);
  // Cache each file independently so one missing file can't
  // prevent the whole service worker from installing.
  await Promise.all(
    PRECACHE.map((file) =>
      cache.add(file).catch((err) => console.warn("PWA: could not precache", file, err))
    )
  );
}

// pack 24: fresh copy wins immediately; the cache silently backs up offline.
async function networkFirst(req) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const fresh = await fetch(req);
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
  const freshFetch = fetch(req)
    .then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() => cached); // offline? fall back to the cached copy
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
