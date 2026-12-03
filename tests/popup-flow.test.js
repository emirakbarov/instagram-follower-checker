// End-to-end-ish test of the popup -> injected script -> storage -> results page hand-off,
// using a fake `chrome` API and a tiny fake DOM. Run with: node --test tests/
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
        id, value: "", checked: false, textContent: "", innerHTML: "", style: {}, children: [],
        classList: { add() {}, remove() {}, toggle() {} }, dataset: {},
        addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
        dispatch: async (t, ev) => { for (const fn of listeners[t] || []) await fn(ev || { preventDefault() {} }); },
        appendChild(c) { this.children.push(c); },
        querySelectorAll: () => [],
    };
}

function fakeDocument() {
    const els = {};
    const docListeners = {};
    return {
        els,
        getElementById: (id) => (els[id] = els[id] || fakeElement(id)),
        createElement: () => fakeElement(),
        querySelectorAll: () => [],
        addEventListener: (t, fn) => { docListeners[t] = fn; },
        fire: (t) => docListeners[t] && docListeners[t](),
    };
}

function fakeChrome(tabUrl, pageScope) {
    const store = {};
    const created = [];
    const chrome = {
        storage: { local: {
            clear: async () => { for (const k of Object.keys(store)) delete store[k]; },
            set: async (o) => Object.assign(store, o),
            get: (keys, cb) => { const r = {}; for (const k of keys) if (k in store) r[k] = store[k]; cb(r); },
        } },
        tabs: {
            query: async () => [{ id: 7, url: tabUrl }],
            create: (o) => created.push(o.url),
        },
        runtime: { getURL: (p) => "chrome-extension://x/" + p },
        scripting: {
            // emulate injection into the tab's isolated world (shared across calls)
            executeScript: async ({ files, func, args }) => {
                if (files) for (const f of files) vm.runInContext(read(f), pageScope);
                if (func) {
                    const fn = vm.runInContext("(" + func.toString() + ")", pageScope);
                    return [{ result: await fn(...args) }];
                }
                return [{}];
            },
        },
    };
    return { chrome, store, created };
}

async function runPopup({ tabUrl, fetchImpl, username = "emir" }) {
    const pageScope = vm.createContext({ console: { log() {} }, setTimeout, URL });
    const { chrome, store, created } = fakeChrome(tabUrl, pageScope);
    pageScope.chrome = chrome;
    pageScope.fetch = fetchImpl;
    const doc = fakeDocument();
    doc.getElementById("username").value = username;
    vm.runInNewContext(read("content.js"), { document: doc, chrome, console });
    await doc.getElementById("username-form").dispatch("submit");
    return { store: { ...store }, created, chrome };
}

const okFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/info/")) return { ok: true, status: 200, json: async () => ({ user: { username: "emir", follower_count: 2, following_count: 2 } }) };
    if (u.pathname.includes("web_profile_info")) return { ok: true, status: 200, json: async () => ({ data: { user: { id: "1" } } }) };
    if (u.pathname.endsWith("/followers/")) return { ok: true, status: 200, json: async () => ({ users: [{ username: "a", full_name: "A" }, { username: "b", full_name: "B" }] }) };
    return { ok: true, status: 200, json: async () => ({ users: [{ username: "b", full_name: "B" }, { username: "c", full_name: "C" }] }) };
};

test("popup stores results and opens results page", async () => {
    const { store, created } = await runPopup({ tabUrl: "https://www.instagram.com/", fetchImpl: okFetch });
    assert.deepStrictEqual(JSON.parse(store.dontFollowMeBack).map((x) => x.username), ["c"]);
    assert.deepStrictEqual(JSON.parse(store.iDontFollowBack).map((x) => x.username), ["a"]);
    assert.strictEqual(store.error, undefined);
    assert.deepStrictEqual(created, ["chrome-extension://x/results.html"]);
});

test("popup reports an error when not on instagram.com", async () => {
    const { store, created } = await runPopup({ tabUrl: "https://example.com/", fetchImpl: okFetch });
    assert.match(store.error, /instagram\.com/);
    assert.strictEqual(created.length, 1);
});

test("popup surfaces API errors instead of empty lists", async () => {
    const { store } = await runPopup({
        tabUrl: "https://www.instagram.com/",
        fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({}) }),
    });
    assert.match(store.error, /logged in/);
});

test("results page renders lists, counts and errors, then clears storage", async () => {
    const store = {
        followers: JSON.stringify([{ username: "a", full_name: "A" }]),
        followings: "[]", dontFollowMeBack: "[]",
        iDontFollowBack: JSON.stringify([{ username: "a", full_name: "A" }]),
        error: "boom",
    };
    let cleared = false;
    const chrome = { storage: { local: {
        get: (keys, cb) => cb(Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]]))),
        clear: () => { cleared = true; },
    } } };
    const doc = fakeDocument();
    vm.runInNewContext(read("results.js"), { document: doc, chrome, console, navigator: {} });
    doc.fire("DOMContentLoaded");
    assert.strictEqual(doc.els["followers-list"].children.length, 1);
    assert.strictEqual(doc.els["followers-count"].textContent, "(1)");
    assert.strictEqual(doc.els["followings-count"].textContent, "(0)");
    assert.match(doc.els["errorBox"].textContent, /boom/);
    assert.strictEqual(doc.els["errorBox"].style.display, "block");
    assert.ok(cleared);
});
