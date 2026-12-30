/* ====================================================================
   NEW FILE (PWA conversion): app installer
   --------------------------------------------------------------------
   Does two things, both 100% additive:
     1. Registers the service worker (sw.js) so the site becomes an
        installable app and static files load faster.
     2. When the browser says the site CAN be installed, shows a small
        floating "Install App" button so non-technical users can find
        it easily. Clicking it opens the browser's own install dialog.

   It does NOT modify any existing feature, style, script or route.
   On browsers without PWA support it silently does nothing.
   ==================================================================== */
(function () {
  "use strict";

  var isNativeAndroidApp = Boolean(
    window.AmeenullahAndroid ||
    window.AMS_IS_ANDROID_APP ||
    (window.Capacitor && typeof window.Capacitor.isNativePlatform === "function" && window.Capacitor.isNativePlatform()) ||
    /AmeenullahAndroidApp/i.test(navigator.userAgent || "")
  );

  if (isNativeAndroidApp) {
    document.documentElement.classList.add("ams-native-app");
    var dlBtn = document.getElementById("wb2DownloadAppBtn");
    if (dlBtn) dlBtn.style.display = "none";
    return;
  }

  // ---------- 1. Register the service worker + keep it fresh ----------
  if ("serviceWorker" in navigator) {
    /* FIX (connectivity v78): a phone still controlled by an OLD worker
       must escape it on the very next successful page load, not
       whenever the browser's throttled update schedule feels like it.
       So: register immediately (not on window load, which waits for
       every slow subresource), explicitly check for an update right
       away and whenever the page regains focus/connection, reload
       once when a new worker takes control, and re-check hourly while
       the page stays open. */
    var hadController = !!navigator.serviceWorker.controller;
    var reloadingForUpdate = false;
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (!hadController || reloadingForUpdate) return;
      reloadingForUpdate = true;
      window.location.reload();
    });

    var swRegistration = null;
    function checkForSwUpdate() {
      if (swRegistration && typeof swRegistration.update === "function") {
        swRegistration.update().catch(function () {
          /* offline or server still waking: the next check retries */
        });
      }
    }
    function registerSw() {
      return navigator.serviceWorker
        .register("sw.js", { scope: "./" })
        .then(function (reg) {
          swRegistration = reg;
          checkForSwUpdate();
          return reg;
        })
        .catch(function (err) {
          console.warn("PWA: service worker registration failed:", err);
          return null;
        });
    }
    registerSw();
    window.addEventListener("online", checkForSwUpdate);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) checkForSwUpdate();
    });
    setInterval(checkForSwUpdate, 60 * 60 * 1000);
  }

  // ---------- 2. Floating "Install App" button ----------
  var deferredPrompt = null;
  var btn = null;

  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault(); // stop the mini-infobar; we show our own button
    deferredPrompt = e;
    if (sessionStorage.getItem("amsInstallDismissed") !== "1") {
      showInstallButton();
    }
  });

  window.addEventListener("appinstalled", function () {
    deferredPrompt = null;
    removeButton();
  });

  function showInstallButton() {
    if (btn) return;
    btn = document.createElement("button");
    btn.id = "amsInstallBtn";
    btn.innerHTML = "\u{1F4F2} Install App";
    btn.setAttribute("aria-label", "Install this website as an app");
    // Inline styles so it looks right on every page without touching CSS files.
    btn.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:99999;" +
      "background:linear-gradient(135deg,#2f5021,#4a752f);color:#fff;" +
      "border:none;border-radius:999px;padding:12px 20px;" +
      "font:600 14px 'Segoe UI',system-ui,Arial,sans-serif;" +
      "box-shadow:0 8px 24px rgba(0,0,0,.35);cursor:pointer;" +
      "display:flex;align-items:center;gap:6px;";

    var close = document.createElement("span");
    close.textContent = "\u00D7";
    close.title = "Hide";
    close.style.cssText = "margin-left:6px;font-size:16px;opacity:.7;line-height:1;";
    close.addEventListener("click", function (e) {
      e.stopPropagation();
      sessionStorage.setItem("amsInstallDismissed", "1");
      removeButton();
    });
    btn.appendChild(close);

    btn.addEventListener("click", function () {
      if (!deferredPrompt) return;
      deferredPrompt.prompt(); // opens the browser's install dialog
      deferredPrompt.userChoice.finally(function () {
        deferredPrompt = null;
        removeButton();
      });
    });

    document.body.appendChild(btn);
  }

  function removeButton() {
    if (btn && btn.parentNode) btn.parentNode.removeChild(btn);
    btn = null;
  }
})();
