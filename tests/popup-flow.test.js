// Popup -> job in the Instagram tab -> storage -> results page, end to end, with a
// fake `chrome` API and the real HTML files (tests/fake-dom.js). Run with: npm test
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { loadDocument } = require("./fake-dom.js");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

function fakeStorage(initial = {}) {
    const store = { ...initial }, listeners = [];
    const notify = (changes) => listeners.forEach((fn) => fn(changes, "local"));
    const pick = (keys) => {
        const ks = typeof keys === "string" ? [keys] : keys;
        const r = {}; for (const k of ks) if (k in store) r[k] = store[k];
        return r;
    };
    return {
        store,
        local: {
            get: (keys, cb) => { const r = pick(keys); if (cb) cb(r); return Promise.resolve(r); },
            set: async (o) => { Object.assign(store, o); notify(Object.fromEntries(Object.keys(o).map((k) => [k, { newValue: o[k] }]))); },
            remove: async (keys) => { const ch = {}; for (const k of [].concat(keys)) if (k in store) { ch[k] = { oldValue: store[k] }; delete store[k]; } if (Object.keys(ch).length) notify(ch); },
            clear: async () => { for (const k of Object.keys(store)) delete store[k]; },
        },
        onChanged: { addListener: (fn) => listeners.push(fn) },
    };
}

// The browser: one Instagram tab (isolated world shared across injections) + storage.
function makeBrowser({ tabUrl = "https://www.instagram.com/", fetchImpl, storage = fakeStorage() } = {}) {
    const created = [], injections = [], jobs = [];
    const page = vm.createContext({ console: { log() {} }, setTimeout, URL, Math, Date, JSON, Promise, document: { cookie: "ds_user_id=1" } });
    page.window = page;
    page.fetch = (...a) => b.fetch(...a);
    page.chrome = { storage: { local: storage.local, onChanged: storage.onChanged } };
    const b = {
        storage, created, injections, jobs, fetch: fetchImpl,
        chrome: {
            storage: { local: storage.local, onChanged: storage.onChanged },
            tabs: {
                query: async () => [{ id: 7, url: tabUrl }],
                create: (o) => created.push({ url: o.url, active: o.active !== false }),
                getCurrent: (cb) => cb({ id: 5, active: false }),
                update: (id, o) => { b.focused = o.active; },
            },
            runtime: { getURL: (p) => "chrome-extension://x/" + p },
            scripting: {
                // like Chrome: resolves once files are evaluated, not when async work inside ends
                executeScript: async ({ files }) => {
                    injections.push(files);
                    for (const f of files) {
                        const ret = vm.runInContext(read(f), page);
                        if (ret && typeof ret.then === "function") jobs.push(ret);
                    }
                    return [{}];
                },
            },
        },
    };
    return b;
}

async function openPopup(b) {
    const doc = loadDocument("popup.html");
    vm.runInNewContext(read("popup.js"), { document: doc, chrome: b.chrome, console, Date, Math, JSON, setTimeout, window: { matchMedia: () => ({ matches: false }) } });
    await doc.fire("DOMContentLoaded");
    await tick();
    return doc;
}
function openResults(b) {
    const doc = loadDocument("results.html");
    vm.runInNewContext(read("results.js"), { document: doc, chrome: b.chrome, console, Date, JSON, setTimeout, navigator: { clipboard: { writeText: async (t) => { b.copied = t; } } }, window: { matchMedia: () => ({ matches: false }) } });
    doc.fire("DOMContentLoaded");
    return doc;
}
const visible = (doc) => ["notInstagram", "username-form", "runningBox", "doneBox"].filter((v) => !doc.els[v].hidden);
const rows = (doc, key) => doc.els[key + "-list"].children.map((li) => li.dataset.username).filter(Boolean);

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const igFetch = (overrides = {}) => async (url) => {
    const p = new URL(url).pathname;
    if (overrides[p]) return overrides[p](url);
    if (p === "/api/v1/users/1/info/") return ok({ user: { username: "emir", follower_count: 3, following_count: 3 } });
    if (p.endsWith("/followers/")) return ok({ users: [{ username: "a", full_name: "Alice" }, { username: "b", full_name: "Bob" }, { username: "fan", full_name: "Fan" }] });
    return ok({ users: [{ username: "b", full_name: "Bob" }, { username: "celeb", full_name: "Celeb", is_verified: true }, { username: "c", full_name: "Cara" }] });
};
const gated = (inner) => { let release; const gate = new Promise((r) => (release = r)); const f = async (u) => { await gate; return inner(u); }; f.release = release; return f; };

test("popup on Instagram: form is ready, nothing says 'Starting' before you click", async () => {
    const b = makeBrowser({ fetchImpl: igFetch(), storage: fakeStorage({ lastUsername: "emir", hideVerified: true }) });
    const doc = await openPopup(b);
    assert.deepStrictEqual(visible(doc), ["username-form"]);
    assert.strictEqual(doc.els.username.value, "emir");
    assert.strictEqual(doc.els["verified-bool"].checked, true);
    assert.strictEqual(doc.els.runLabel.textContent, "Check followers");
    assert.strictEqual(doc.els.loadingSpinner.hidden, true);
});

test("popup elsewhere: offers to open Instagram instead of the form", async () => {
    const b = makeBrowser({ tabUrl: "https://example.com/", fetchImpl: igFetch() });
    const doc = await openPopup(b);
    assert.deepStrictEqual(visible(doc), ["notInstagram"]);
    await doc.els.openInstagramBtn.dispatch("click");
    assert.deepStrictEqual(b.created, [{ url: "https://www.instagram.com/", active: true }]);
});

test("full run: progress in popup + results, then lists, counts, clickable rows, focus", async () => {
    const f = gated(igFetch());
    const b = makeBrowser({ fetchImpl: f });
    const popup = await openPopup(b);
    popup.els.username.value = "@emir";
    await popup.els["username-form"].dispatch("submit");
    await tick();

    assert.deepStrictEqual(b.created, [{ url: "chrome-extension://x/results.html", active: false }]);
    assert.deepStrictEqual(visible(popup), ["runningBox"]);
    assert.strictEqual(b.storage.store.lastUsername, "emir");
    const results = openResults(b);
    assert.strictEqual(results.els.progressBox.hidden, false);
    assert.strictEqual(results.els.resultsArea.hidden, true);

    f.release();
    await Promise.all(b.jobs);
    await tick();
    assert.strictEqual(results.els.progressBox.hidden, true);
    assert.strictEqual(results.els.resultsArea.hidden, false);
    assert.strictEqual(b.focused, true);
    assert.deepStrictEqual(rows(results, "dontFollowMeBack"), ["celeb", "c"]);
    assert.strictEqual(results.els["iDontFollowBack-count"].textContent, "2");
    assert.strictEqual(results.els.showing.textContent, "2 accounts");
    assert.strictEqual(results.els.listTitle.textContent, "Don't follow you back");
    const link = results.els["dontFollowMeBack-list"].children[0].children[0];
    assert.strictEqual(link.className, "row");
    assert.strictEqual(link.href, "https://www.instagram.com/celeb/");
    assert.strictEqual(link.target, "_blank");
    assert.match(results.els.accountLine.textContent, /^@emir · checked /);
    assert.strictEqual(results.els.warnBox.hidden, true);
    assert.strictEqual(results.els.errorBox.hidden, true);
    assert.match(results.els.statsLine.textContent, /requests/);

    // tabs + search
    await results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "iDontFollowBack").dispatch("click");
    assert.deepStrictEqual(rows(results, "iDontFollowBack"), ["a", "fan"]);
    results.els.search.value = "ali";
    await results.els.search.dispatch("input");
    assert.deepStrictEqual(rows(results, "iDontFollowBack"), ["a"]);
    assert.strictEqual(results.els.showing.textContent, "1 of 2");
    await results.els.copyBtn.dispatch("click");
    await tick();
    assert.strictEqual(b.copied, "@a");

    // popup now offers the last results
    const again = await openPopup(b);
    assert.deepStrictEqual(visible(again), ["doneBox"]);
    assert.match(again.els.doneTitle.textContent, /@emir/);
});

test("hiding verified accounts is explained on the results page", async () => {
    const b = makeBrowser({ fetchImpl: igFetch() });
    const popup = await openPopup(b);
    popup.els.username.value = "emir";
    popup.els["verified-bool"].checked = true;
    await popup.els["username-form"].dispatch("submit");
    await Promise.all(b.jobs);
    const results = openResults(b);
    assert.deepStrictEqual(rows(results, "dontFollowMeBack"), ["c"]);
    assert.strictEqual(results.els.infoLine.hidden, false);
    assert.match(results.els.infoLine.textContent, /Verified accounts hidden: 1 you follow, 0 following you/);
});

test("rate-limited lookup: no scary warning, just 'Your account'", async () => {
    const b = makeBrowser({ fetchImpl: igFetch({
        "/api/v1/users/1/info/": () => ({ ok: false, status: 429, json: async () => ({}) }),
        "/api/v1/users/web_profile_info/": () => ({ ok: false, status: 404, json: async () => ({}) }),
    }) });
    const popup = await openPopup(b);
    popup.els.username.value = "emir";
    await popup.els["username-form"].dispatch("submit");
    await Promise.all(b.jobs);
    const results = openResults(b);
    assert.strictEqual(results.els.warnBox.hidden, true);
    assert.strictEqual(results.els.errorBox.hidden, true);
    assert.match(results.els.accountLine.textContent, /^Your account · checked/);
});

test("cancel stops the run: no results written, popup back to the form", async () => {
    const f = gated(igFetch());
    const b = makeBrowser({ fetchImpl: f });
    const popup = await openPopup(b);
    popup.els.username.value = "emir";
    await popup.els["username-form"].dispatch("submit");
    await tick();
    await popup.els.cancelBtn.dispatch("click");
    await tick();
    assert.deepStrictEqual(visible(popup), ["username-form"]);
    f.release();
    await Promise.all(b.jobs);
    await tick();
    assert.strictEqual(b.storage.store.status, undefined);
    assert.strictEqual(b.storage.store.followers, undefined);
    assert.strictEqual(b.storage.store.lastUsername, "emir"); // prefs survive
});

test("a new check after cancelling runs even while the old one is still winding down", async () => {
    const f = gated(igFetch());
    const b = makeBrowser({ fetchImpl: f });
    const popup = await openPopup(b);
    popup.els.username.value = "emir";
    await popup.els["username-form"].dispatch("submit");
    await tick();
    await popup.els.cancelBtn.dispatch("click");
    await tick();
    b.fetch = igFetch(); // second run isn't gated
    await popup.els["username-form"].dispatch("submit");
    await tick();
    await Promise.all(b.jobs.slice(1));
    await tick();
    assert.strictEqual(b.storage.store.status, "done");
    f.release();
    await Promise.all(b.jobs);
    await tick();
    assert.strictEqual(b.storage.store.status, "done"); // old run didn't overwrite anything
});

test("pressing Check while a run is live doesn't start a second one", async () => {
    const f = gated(igFetch());
    const b = makeBrowser({ fetchImpl: f });
    const popup = await openPopup(b);
    popup.els.username.value = "emir";
    await popup.els["username-form"].dispatch("submit");
    const jobBefore = b.storage.store.job;
    const popup2 = await openPopup(b);
    assert.deepStrictEqual(visible(popup2), ["runningBox"]);
    await popup2.els["username-form"].dispatch("submit");
    assert.strictEqual(b.injections.length, 1);
    assert.deepStrictEqual(b.storage.store.job, jobBefore);
    f.release();
    await Promise.all(b.jobs);
});

test("a run abandoned long ago doesn't block the popup", async () => {
    const b = makeBrowser({ fetchImpl: igFetch(), storage: fakeStorage({ status: "running", heartbeat: Date.now() - 10 * 60 * 1000 }) });
    const popup = await openPopup(b);
    assert.deepStrictEqual(visible(popup), ["username-form"]);
});

test("API failure is shown as a readable error, not empty lists", async () => {
    const b = makeBrowser({ fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) });
    const popup = await openPopup(b);
    popup.els.username.value = "nobody";
    await popup.els["username-form"].dispatch("submit");
    await Promise.all(b.jobs);
    const results = openResults(b);
    assert.strictEqual(results.els.errorBox.hidden, false);
    assert.strictEqual(results.els.resultsArea.hidden, true);
});

test("results page with nothing stored explains what to do", () => {
    const results = openResults(makeBrowser({ fetchImpl: igFetch() }));
    assert.match(results.els.errorBox.textContent, /No results yet/);
});

test("dark mode toggle is remembered", async () => {
    const b = makeBrowser({ fetchImpl: igFetch() });
    const results = openResults(b);
    await results.els.darkToggle.dispatch("click");
    assert.strictEqual(results.documentElement.classList.contains("dark"), true);
    assert.strictEqual(b.storage.store.darkMode, true);
    const popup = await openPopup(b);
    assert.strictEqual(popup.documentElement.classList.contains("dark"), true);
});

// ---------- follower history ----------
async function runCheck(b, { username = "emir", hideVerified = false } = {}) {
    const popup = await openPopup(b);
    {
        popup.els.username.value = username;
        popup.els["verified-bool"].checked = hideVerified;
        // a finished check leaves the popup on "Last check"; press New check first
        if (!popup.els.doneBox.hidden) await popup.els.newCheckBtn.dispatch("click");
        await popup.els["username-form"].dispatch("submit");
    }
    await Promise.all(b.jobs);
    await tick();
    return openResults(b);
}
const users = (...ns) => ns.map((n) => ({ pk: "id-" + n.split(":")[0], username: n.split(":").pop(), full_name: n.toUpperCase(), is_verified: n.startsWith("v") }));
const lists = (state) => async (url) => {
    const p = new URL(url).pathname;
    if (p === "/api/v1/users/1/info/") return ok({ user: { username: "emir", follower_count: state.followers.length, following_count: state.following.length } });
    if (p.endsWith("/followers/")) return ok({ users: users(...state.followers) });
    if (p.endsWith("/following/")) return ok({ users: users(...state.following) });
    return { ok: false, status: 404, json: async () => ({}) };
};

test("history: first check saves a baseline; second shows who followed and unfollowed", async () => {
    const state = { followers: ["a", "b", "c"], following: ["a", "x"] };
    const b = makeBrowser({ fetchImpl: lists(state) });
    let results = await runCheck(b);
    assert.match(results.els.historyNote.textContent, /First check saved/);
    assert.strictEqual(results.els.changesBox.hidden, true);
    assert.match(results.els.chartHint.textContent, /second check/);

    state.followers = ["a", "c", "d"];
    state.following = ["a", "x", "y"];
    results = await runCheck(b);
    assert.strictEqual(results.els.changesBox.hidden, false);
    assert.strictEqual(results.els.historyNote.hidden, true);
    assert.strictEqual(results.els["newFollowers-count"].textContent, "+1");
    assert.strictEqual(results.els["lostFollowers-count"].textContent, "−1");
    assert.match(results.els.changesNote.textContent, /you followed 1/);
    // opens straight onto "Unfollowed you"
    assert.ok(results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "lostFollowers").classList.contains("active"));
    assert.deepStrictEqual(rows(results, "lostFollowers"), ["b"]);
    assert.strictEqual(results.els.listTitle.textContent, "Unfollowed you");
    assert.strictEqual(results.els.showing.textContent, "1 account");
    await results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "newFollowers").dispatch("click");
    assert.deepStrictEqual(rows(results, "newFollowers"), ["d"]);
    // chart drawn with two points per line
    assert.match(results.els.chart._html, /<svg/);
    assert.strictEqual((results.els.chart._html.match(/<circle/g) || []).length, 4);
    assert.strictEqual(results.els.chartHint.hidden, true);
});

test("history: hiding verified accounts never looks like unfollows", async () => {
    const state = { followers: ["a", "vip"], following: ["vstar", "a"] };
    const b = makeBrowser({ fetchImpl: lists(state) });
    await runCheck(b, { hideVerified: false });
    const results = await runCheck(b, { hideVerified: true });
    assert.strictEqual(results.els["lostFollowers-count"].textContent, "0");
    assert.strictEqual(results.els.changesNote.hidden, true); // no "you unfollowed" either
});

test("history: renamed follower is not reported", async () => {
    const state = { followers: ["1:old_name", "2:b"], following: [] };
    const b = makeBrowser({ fetchImpl: lists(state) });
    await runCheck(b);
    state.followers = ["1:new_name", "2:b"];
    const results = await runCheck(b);
    assert.strictEqual(results.els["newFollowers-count"].textContent, "+0");
    assert.strictEqual(results.els["lostFollowers-count"].textContent, "0");
});

test("history: an incomplete check isn't compared or saved", async () => {
    const state = { followers: ["a", "b"], following: [] };
    const b = makeBrowser({ fetchImpl: lists(state) });
    await runCheck(b);
    const saved = b.storage.store.history;
    // Instagram now repeats one account and hides another, and never settles
    b.fetch = async (url) => {
        const p = new URL(url).pathname;
        if (p === "/api/v1/users/1/info/") return ok({ user: { username: "emir", follower_count: 3, following_count: 0 } });
        if (p.endsWith("/followers/")) return ok({ users: users("a", "a") });
        return ok({ users: [] });
    };
    const results = await runCheck(b);
    assert.match(results.els.historyNote.textContent, /wasn't compared/);
    assert.strictEqual(results.els.changesBox.hidden, true);
    assert.strictEqual(b.storage.store.history, saved);
});

test("history: checking someone else's account doesn't touch your history", async () => {
    const b = makeBrowser({ fetchImpl: lists({ followers: ["a"], following: [] }) });
    await runCheck(b);
    const saved = b.storage.store.history;
    const inner = b.fetch;
    b.fetch = async (url) => {
        const p = new URL(url).pathname;
        if (p === "/api/v1/users/web_profile_info/") return ok({ data: { user: { id: "999", edge_followed_by: { count: 0 }, edge_follow: { count: 0 } } } });
        if (p.includes("/friendships/999/")) return ok({ users: [] });
        return inner(url);
    };
    const results = await runCheck(b, { username: "friend" });
    assert.strictEqual(b.storage.store.history, saved);
    assert.strictEqual(results.els.changesBox.hidden, true);
    assert.strictEqual(results.els.historyNote.hidden, true);
});

test("history: survives starting a new check, and Clear history removes it", async () => {
    const b = makeBrowser({ fetchImpl: lists({ followers: ["a"], following: [] }) });
    await runCheck(b);
    const results = await runCheck(b); // the new check's clean-up must not wipe history
    assert.strictEqual(results.els.changesBox.hidden, false);
    const g = global.confirm; global.confirm = () => true;
    await results.els.clearHistoryBtn.dispatch("click");
    global.confirm = g;
    assert.strictEqual(b.storage.store.history, undefined);
    assert.match(results.els.historyNote.textContent, /History cleared/);
});
