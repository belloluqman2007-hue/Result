/* ==========================================================================
   NEW FILE (pack 13) - js/portal-login.js
   Student/Parent login: Student ID + surname -> /portal-login.
   Mirrors the structure of js/login.js (staff login). Additive.
   ========================================================================== */
(function () {
  "use strict";

  var LAST_ID_KEY = "ams_last_portal_id";
  var REMEMBER_KEY = "ams_stay_signed_in";

  function safeStore(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* private mode */ }
  }
  function safeRead(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  // Already logged in? Go straight to the portal.
  // NEW (stay-signed-in): the server also restores a remembered phone before
  // this runs, so a parent never retypes the ID and surname on a device they
  // already trust.
  fetch("/portal/me", { credentials: "same-origin" })
    .then(function (r) { return window.amsParseJSON ? window.amsParseJSON(r) : r.json(); })
    .then(function (p) {
      if (p && p.loggedIn) window.location.replace("portal.html");
    })
    .catch(function () { /* offline - stay on the page */ });

  // Remember the last Student ID (never the surname) + the checkbox choice.
  var rememberBox = document.getElementById("portalRememberDevice");
  if (rememberBox) rememberBox.checked = safeRead(REMEMBER_KEY) !== "0";
  var idField = document.getElementById("portalStudentId");
  var lastId = safeRead(LAST_ID_KEY);
  if (idField && lastId && !idField.value) {
    idField.value = lastId;
    var surnameField = document.getElementById("portalSurname");
    if (surnameField) surnameField.focus();
  }

  document.getElementById("portalLoginForm").addEventListener("submit", function (e) {
    e.preventDefault();

    var studentId = document.getElementById("portalStudentId").value.trim();
    var password = document.getElementById("portalSurname").value;
    var errorBox = document.getElementById("portalLoginError");
    var btn = document.getElementById("portalLoginBtn");

    errorBox.style.display = "none";

    if (!studentId || !password) {
      errorBox.textContent = "Please enter the Student ID and surname.";
      errorBox.style.display = "block";
      return;
    }

    btn.disabled = true;
    btn.textContent = "Logging in...";

    var remember = rememberBox ? rememberBox.checked : true;

    window.amsClearError();
    fetch("/portal-login", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ student_id: studentId, password: password, remember: remember })
    })
      .then(function (response) {
        var parsing = window.amsParseJSON ? window.amsParseJSON(response) : response.json();
        return parsing.then(function (data) {
          if (!response.ok) throw new Error(data.message || "Login failed");
          return data;
        });
      })
      .then(function () {
        safeStore(LAST_ID_KEY, studentId);
        safeStore(REMEMBER_KEY, remember ? "1" : "0");
        window.location.href = "portal.html";
      })
      .catch(function (error) {
        /* FIX (connectivity): timeout / unreachable-server states are
           named as server problems, not as the parent's internet. A
           server-sent message (wrong surname etc.) is kept as-is. */
        var classified = window.amsClassifyError ? window.amsClassifyError(error) : null;
        var message = classified && classified.kind !== "unknown"
          ? classified.message
          : (error && error.name === "TimeoutError"
          ? "The school server is taking too long to respond. Your details were not lost; please try again."
          : (error && error.message) || "Invalid Student ID or surname. The server may be unavailable.");
        errorBox.textContent = message;
        errorBox.style.display = "block";
        // The form's inline error remains visible; the banner also explains
        // that this is a connectivity problem rather than a false success.
        window.amsShowError(message);
      })
      .finally(function () {
        btn.disabled = false;
        btn.textContent = "Login";
      });
  });
})();
