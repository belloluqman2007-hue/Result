/* Browser request deadline tests using a small VM, not a real browser. */
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "..", "js", "http.js"), "utf8");

function sandbox(nativeFetch) {
    const document = {
        getElementById() { return null; },
        createElement() { return { style: {}, setAttribute() {}, addEventListener() {} }; },
        body: { appendChild() {} },
        documentElement: { appendChild() {} }
    };
    const window = {
        fetch: nativeFetch,
        document,
        location: { reload() {} }
    };
    const context = {
        window,
        document,
        console,
        setTimeout,
        clearTimeout,
        Promise,
        AbortController,
        Number,
        Object,
        Error,
        String
    };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(source, context, { filename: "js/http.js" });
    return { window, context };
}

(async function () {
    let calls = 0;
    let receivedOptions;
    const slow = sandbox(function (url, options) {
        calls++;
        receivedOptions = options;
        return new Promise(() => {});
    });
    await assert.rejects(
        slow.window.fetch("/slow", { amsTimeout: 20 }),
        (err) => err.name === "TimeoutError" && err.code === "AMS_REQUEST_TIMEOUT"
    );
    assert.strictEqual(calls, 1, "the deadline does not hide an automatic retry");
    assert.strictEqual(receivedOptions.amsTimeout, undefined, "custom timeout is not sent to fetch");
    assert.ok(receivedOptions.signal, "caller receives an abortable signal");

    const body = sandbox(function () {
        return Promise.resolve({ json() { return new Promise(() => {}); } });
    });
    const response = await body.window.fetch("/body", { amsTimeout: 20 });
    await assert.rejects(response.json(), (err) => err.name === "TimeoutError");

    const invalid = sandbox(function () {
        return Promise.resolve({ json() { return Promise.reject(new SyntaxError("not json")); } });
    });
    const badResponse = await invalid.window.fetch("/invalid");
    await assert.rejects(invalid.window.amsParseJSON(badResponse), (err) => err.name === "InvalidResponseError");

    const good = sandbox(function () {
        return Promise.resolve({ ok: true, json() { return Promise.resolve({ loggedIn: true }); } });
    });
    const goodResponse = await good.window.fetch("/me");
    assert.strictEqual(goodResponse.ok, true);
    assert.deepStrictEqual(await good.window.amsParseJSON(goodResponse), { loggedIn: true });

    const htmlDir = path.join(__dirname, "..");
    const pages = fs.readdirSync(htmlDir).filter((name) => name.endsWith(".html"));
    for (const name of pages) {
        const html = fs.readFileSync(path.join(htmlDir, name), "utf8");
        if (!html.includes("fetch(")) continue;
        const httpAt = html.indexOf("js/http.js");
        const fetchAt = html.indexOf("fetch(");
        assert.ok(httpAt !== -1 && httpAt < fetchAt, name + " loads the deadline before its first fetch");
        const csrfAt = html.indexOf("js/csrf.js");
        if (csrfAt !== -1) assert.ok(httpAt < csrfAt, name + " loads the deadline before csrf.js");
    }

    console.log("http timeout tests: 5 groups passed");
})().catch((err) => { console.error(err); process.exitCode = 1; });
