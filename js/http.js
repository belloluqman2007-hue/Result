/* Shared browser request deadline.
   Load this file before csrf.js and before any application script.  It adds
   a timeout, not an automatic retry: callers keep control of retries and can
   show their own error state. */
(function () {
    "use strict";
    if (window.__amsHttpWrapped) return;
    window.__amsHttpWrapped = true;

    var nativeFetch = window.__amsNativeFetch || window.fetch.bind(window);
    window.__amsNativeFetch = nativeFetch;
    var DEFAULT_TIMEOUT = 15000;

    function timeoutFor(options) {
        var value = options && (options.amsTimeout || options.timeout);
        var n = Number(value);
        if (Number.isFinite(n) && n > 0) return n;
        n = Number(window.AMS_REQUEST_TIMEOUT_MS);
        return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT;
    }

    function cleanOptions(options) {
        var out = Object.assign({}, options || {});
        delete out.amsTimeout;
        delete out.timeout;
        return out;
    }

    function requestLabel(url) {
        var text = String(url && url.url || url || "the server");
        return text.split("?")[0];
    }

    function timeoutError(url, ms) {
        var err = new Error("The request to " + requestLabel(url) + " took too long. Please try again.");
        err.name = "TimeoutError";
        err.code = "AMS_REQUEST_TIMEOUT";
        err.timeoutMs = ms;
        return err;
    }

    /* A promise deadline is also used for response-body parsing.  The race
       is intentional: a fetch polyfill that ignores AbortController must not
       be able to leave a page loading forever. */
    function withDeadline(promise, ms, label) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var timer = setTimeout(function () {
                if (done) return;
                done = true;
                var err = new Error((label || "Request") + " took too long. Please try again.");
                err.name = "TimeoutError";
                err.code = "AMS_REQUEST_TIMEOUT";
                reject(err);
            }, ms);
            Promise.resolve().then(function () { return promise; }).then(function (value) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(value);
            }, function (err) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                reject(err);
            });
        });
    }

    function boundResponse(response, ms) {
        if (!response) return response;
        // Native Response methods live on the prototype and are writable in
        // current browsers.  Keep the original response object so status,
        // headers, cookies and caller code continue to work unchanged.
        ["json", "text", "blob", "arrayBuffer"].forEach(function (method) {
            if (typeof response[method] !== "function") return;
            try {
                var original = response[method].bind(response);
                response[method] = function () {
                    return withDeadline(Promise.resolve().then(original), ms, "The server response");
                };
            } catch (e) { /* a frozen Response still has the fetch deadline */ }
        });
        return response;
    }

    function amsFetch(url, options) {
        var rawOptions = options || {};
        var ms = timeoutFor(rawOptions);
        var clean = cleanOptions(rawOptions);
        var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        var externalSignal = clean.signal;
        var timedOut = false;
        var timer;
        var timeout = new Promise(function (resolve, reject) {
            timer = setTimeout(function () {
                timedOut = true;
                if (controller) controller.abort();
                reject(timeoutError(url, ms));
            }, ms);
        });

        function onExternalAbort() { if (controller) controller.abort(); }
        if (controller) {
            if (externalSignal) {
                if (externalSignal.aborted) controller.abort();
                else if (externalSignal.addEventListener) externalSignal.addEventListener("abort", onExternalAbort, { once: true });
            }
            clean.signal = controller.signal;
        }
        function cleanup() {
            clearTimeout(timer);
            if (externalSignal && externalSignal.removeEventListener) externalSignal.removeEventListener("abort", onExternalAbort);
        }

        var request;
        try { request = nativeFetch(url, clean); }
        catch (e) { request = Promise.reject(e); }
        return Promise.race([Promise.resolve(request), timeout]).then(function (response) {
            cleanup();
            return boundResponse(response, ms);
        }, function (err) {
            cleanup();
            if (timedOut) throw timeoutError(url, ms);
            throw err;
        });
    }

    function amsParseJSON(response, ms) {
        var timeout = ms || timeoutFor(null);
        return withDeadline(Promise.resolve().then(function () { return response.json(); }), timeout, "The server response")
            .catch(function (err) {
                if (err && err.name === "TimeoutError") throw err;
                var parseError = new Error("The server returned an unreadable response. Please try again.");
                parseError.name = "InvalidResponseError";
                parseError.cause = err;
                throw parseError;
            });
    }

    var doc = window.document || (typeof document !== "undefined" ? document : null);
    window.amsShowError = function (message, retry) {
        if (!doc) return null;
        var banner = doc.getElementById("ams-request-error");
        if (!banner) {
            banner = doc.createElement("div");
            banner.id = "ams-request-error";
            banner.setAttribute("role", "alert");
            banner.style.cssText = "display:none;position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;width:calc(100% - 24px);max-width:760px;padding:12px 16px;border:1px solid #c05b4b;border-radius:10px;background:#fff4f1;color:#8c3b2e;box-shadow:0 8px 30px rgba(0,0,0,.18);font:600 14px/1.45 Cairo,Arial,sans-serif;";
            (doc.body || doc.documentElement).appendChild(banner);
        }
        banner.textContent = String(message || "Something went wrong. Please try again.") + " ";
        var button = doc.createElement("button");
        button.type = "button";
        button.textContent = "Try again";
        button.style.cssText = "margin-left:8px;padding:4px 10px;border:0;border-radius:6px;background:#8c3b2e;color:#fff;cursor:pointer;font:inherit;";
        button.addEventListener("click", function () {
            if (typeof retry === "function") retry();
            else window.location.reload();
        });
        banner.appendChild(button);
        banner.style.display = "block";
        return banner;
    };
    window.amsClearError = function () {
        if (!doc) return;
        var banner = doc.getElementById("ams-request-error");
        if (banner) banner.style.display = "none";
    };

    window.amsFetch = amsFetch;
    window.amsWithTimeout = withDeadline;
    window.amsParseJSON = amsParseJSON;
    window.amsFetchJSON = function (url, options) {
        var ms = timeoutFor(options);
        return amsFetch(url, options).then(function (response) {
            return amsParseJSON(response, ms).then(function (data) {
                return { response: response, data: data };
            });
        });
    };
    window.fetch = amsFetch;

    // Many older page scripts intentionally use a short .then(...) chain.
    // If one of those chains has no catch, a deadline must still produce a
    // visible, useful error instead of leaving a spinner and only a console
    // message.  Do not suppress the browser's normal unhandled-rejection log.
    if (window.addEventListener) {
        window.addEventListener("unhandledrejection", function (event) {
            var err = event && event.reason;
            if (!err || (err.code !== "AMS_REQUEST_TIMEOUT" && err.name !== "TimeoutError" && err.name !== "InvalidResponseError")) return;
            window.amsShowError("A school request could not be completed. Check your connection and try again.");
        });
    }
})();
