// Popup -> injected job -> storage -> results page, with a fake `chrome` API and a
// tiny fake DOM. Run with: npm test
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

function fakeElement(id) {
    const listeners = {};
    return {
        id, value: "", checked: false, disabled: false, textContent: "", innerHTML: "", style: {}, children: [],
        classList: { add() {}, remove() {}, toggle() {} }, dataset: {},
        addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
        dispatch: async (t, ev) => { for (const fn of listeners[t] || []) await fn(ev || { preventDefault() {} }); },
        appendChild(c) { this.children.push(c); },
        querySelectorAll: () => [],
    };
}
function fakeDocument() {
    const els = {}, docListeners = {};
    return {
        els,
        getElementById: (id) => (els[id] = els[id] || fakeElement(id)),
        createElement: () => fakeElement(),
        querySelectorAll: () => [],
        addEventListener: (t, fn) => { docListeners[t] = fn; },
        fire: (t) => docListeners[t] && docListeners[t](),
    };
}

function fakeStorage() {
    const store = {}, listeners = [];
    const local = {
        clear: async () => { for (const k of Object.keys(store)) delete store[k]; },
        set: async (o) => {
            Object.assign(store, o);
            const changes = Object.fromEntries(Object.keys(o).map((k) => [k, { newValue: o[k] }]));
            listeners.forEach((fn) => fn(changes, "local"));
        },
        get: (keys, cb) => {
            const ks = typeof keys === "string" ? [keys] : keys;
            const r = {}; for (const k of ks) if (k in store) r[k] = store[k];
            if (cb) cb(r); return Promise.resolve(r);
        },
    };
    return { store, local, onChanged: { addListener: (fn) => listeners.push(fn) } };
}

function makeTab(storage, fetchImpl, jobs) {
    const page = vm.createContext({ console: { log() {} }, setTimeout, URL, Math, document: { cookie: "ds_user_id=1" } });
    page.window = page;
    page.fetch = fetchImpl;
    page.chrome = { storage: { local: storage.local } };
    // like Chrome: resolves once the files are evaluated, not when async work inside finishes
    return async ({ files }) => {
        for (const f of files) {
            const ret = vm.runInContext(read(f), page);
            if (ret && typeof ret.then === "function") jobs.push(ret);
        }
        return [{}];
    };
}

async function runPopup({ tabUrl, fetchImpl, username = "emir" }) {
    const storage = fakeStorage();
    const created = [], jobs = [];
    const chrome = {
        storage: { local: storage.local, onChanged: storage.onChanged },
        tabs: { query: async () => [{ id: 7, url: tabUrl }], create: (o) => created.push(o.url + (o.active ? "" : " (background)")) },
        runtime: { getURL: (p) => "chrome-extension://x/" + p },
        scripting: { executeScript: makeTab(storage, fetchImpl, jobs) },
    };
    const doc = fakeDocument();
    doc.getElementById("username").value = username;
    vm.runInNewContext(read("content.js"), { document: doc, chrome, console });
    await doc.getElementById("username-form").dispatch("submit");
    return { storage, created, jobs, chrome, doc };
}

const okFetch = async (url) => {
    const p = new URL(url).pathname;
    const ok = (b) => ({ ok: true, status: 200, json: async () => b });
    if (p === "/api/v1/users/1/info/") return ok({ user: { username: "emir", follower_count: 2, following_count: 2 } });
    if (p.endsWith("/followers/")) return ok({ users: [{ username: "a", full_name: "A" }, { username: "b", full_name: "B" }] });
    return ok({ users: [{ username: "b", full_name: "B" }, { username: "c", full_name: "C" }] });
};

function openResults(storage) {
    const doc = fakeDocument();
    const chrome = { storage: { local: storage.local, onChanged: storage.onChanged },
        tabs: { getCurrent: (cb) => cb({ id: 5, active: false }), update: (id, o) => { doc.focused = o.active; } } };
    vm.runInNewContext(read("results.js"), { document: doc, chrome, console, navigator: {}, setTimeout });
    doc.fire("DOMContentLoaded");
    return doc;
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const rowText = (doc, id) => doc.els[id].children.map((li) => li.children[0].textContent);

test("results tab opens immediately, shows progress, then renders when the job finishes", async () => {
    let release; const gate = new Promise((r) => (release = r));
    const slow = async (url) => { await gate; return okFetch(url); };
    const { storage, created, jobs, doc: popup } = await runPopup({ tabUrl: "https://www.instagram.com/", fetchImpl: slow });

    assert.deepStrictEqual(created, ["chrome-extension://x/results.html (background)"]);
    assert.strictEqual(popup.els.run.disabled, true);
    const results = openResults(storage);
    assert.match(results.els.progressBox.textContent, /⏳/);
    assert.ok(!results.els["followers-list"] || results.els["followers-list"].children.length === 0);

    release();
    await Promise.all(jobs);
    await tick();
    assert.strictEqual(results.els.progressBox.style.display, "none");
    assert.strictEqual(results.focused, true); // came to the front when done
    assert.match(results.els.statsLine.textContent, /requests/);
    assert.deepStrictEqual(rowText(results, "dontFollowMeBack-list"), ["c - C"]);
    assert.deepStrictEqual(rowText(results, "iDontFollowBack-list"), ["a - A"]);
    assert.strictEqual(results.els["followers-count"].textContent, "(2)");
    assert.ok(!results.els.warnBox || results.els.warnBox.style.display !== "block");
    // a second results tab opened later shows the same results
    const again = openResults(storage);
    assert.deepStrictEqual(rowText(again, "iDontFollowBack-list"), ["a - A"]);
});

test("job finishes and saves results even if the popup is gone", async () => {
    const { storage, jobs } = await runPopup({ tabUrl: "https://www.instagram.com/", fetchImpl: okFetch });
    await Promise.all(jobs);
    assert.strictEqual(storage.store.status, "done");
    const results = openResults(storage);
    assert.strictEqual(results.els["followings-count"].textContent, "(2)");
});

test("a second injection while running is ignored", async () => {
    let release; const gate = new Promise((r) => (release = r));
    let infoCalls = 0;
    const f = async (url) => { if (url.includes("/info/")) infoCalls++; await gate; return okFetch(url); };
    const run = await runPopup({ tabUrl: "https://www.instagram.com/", fetchImpl: f });
    await run.chrome.scripting.executeScript({ target: { tabId: 7 }, files: ["follow-data.js", "run-job.js"] });
    release();
    await Promise.all(run.jobs);
    assert.strictEqual(infoCalls, 1);
});

test("not on instagram.com: error shown on results page, nothing injected", async () => {
    const { storage, jobs } = await runPopup({ tabUrl: "https://example.com/", fetchImpl: okFetch });
    assert.strictEqual(jobs.length, 0);
    const results = openResults(storage);
    assert.match(results.els.errorBox.textContent, /instagram\.com/);
});

test("API failure is shown as an error, not empty lists", async () => {
    const { storage, jobs } = await runPopup({ tabUrl: "https://www.instagram.com/", fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) });
    await Promise.all(jobs);
    const results = openResults(storage);
    assert.match(results.els.errorBox.textContent, /⚠/);
});

test("results page opened with nothing stored explains what to do", () => {
    const results = openResults(fakeStorage());
    assert.match(results.els.errorBox.textContent, /No results yet/);
});

test("pressing Check while a run is live does not restart or wipe it", async () => {
    let release; const gate = new Promise((r) => (release = r));
    const run = await runPopup({ tabUrl: "https://www.instagram.com/", fetchImpl: async (url) => { await gate; return okFetch(url); } });
    const before = { ...run.storage.store };
    // simulate a second popup submit against the same storage
    const doc = fakeDocument();
    doc.getElementById("username").value = "someoneelse";
    const created = [];
    const chrome = { ...run.chrome, tabs: { query: async () => [{ id: 7, url: "https://www.instagram.com/" }], create: (o) => created.push(o.url) } };
    let injected = false;
    chrome.scripting = { executeScript: async () => { injected = true; return [{}]; } };
    vm.runInNewContext(read("content.js"), { document: doc, chrome, console, Date });
    await doc.getElementById("username-form").dispatch("submit");
    assert.strictEqual(injected, false);
    assert.deepStrictEqual(created, ["chrome-extension://x/results.html"]);
    assert.deepStrictEqual(run.storage.store.job, before.job);
    release();
    await Promise.all(run.jobs);
    assert.strictEqual(run.storage.store.status, "done");
});

test("popup shows progress instead of the form while a run is live, and the form if stale", () => {
    for (const [heartbeat, live] of [[Date.now(), true], [Date.now() - 10 * 60 * 1000, false]]) {
        const storage = fakeStorage();
        storage.local.set({ status: "running", progress: "Fetching Following... 650 / 1298", heartbeat });
        const doc = fakeDocument();
        doc.querySelector = () => fakeElement();
        const chrome = { storage: { local: storage.local, onChanged: storage.onChanged }, tabs: { create() {} }, runtime: { getURL: (p) => p } };
        vm.runInNewContext(read("popup.js"), { document: doc, chrome, Date, console });
        doc.fire("DOMContentLoaded");
        assert.strictEqual(doc.els.runningBox.style.display, live ? "block" : "none");
        assert.strictEqual(doc.els["username-form"].style.display, live ? "none" : "block");
        if (live) assert.match(doc.els.runningText.textContent, /650 \/ 1298/);
    }
});
