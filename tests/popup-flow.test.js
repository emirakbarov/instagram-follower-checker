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
            runtime: { id: "storeid123", getURL: (p) => "chrome-extension://x/" + p },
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
async function openResults(b) {
    const doc = loadDocument("results.html");
    vm.runInNewContext(read("results.js"), { document: doc, chrome: b.chrome, console, Date, JSON, setTimeout, navigator: { clipboard: { writeText: async (t) => { b.copied = t; } } }, window: { matchMedia: () => ({ matches: false }) } });
    doc.fire("DOMContentLoaded");
    await tick();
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
    const results = await openResults(b);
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
    // nobody is marked as "you" yet: neutral labels, plus a suggestion for the logged-in account
    assert.strictEqual(results.els.listTitle.textContent, "Don't follow @emir back");
    assert.strictEqual(results.els.meBtn.textContent, "Is this you? Mark as me");
    assert.ok(results.els.meBtn.classList.contains("suggest"));
    await results.els.meBtn.dispatch("click");
    await tick();
    assert.strictEqual(b.storage.store.meAccount, "1");
    assert.strictEqual(results.els.listTitle.textContent, "Don't follow you back");
    assert.strictEqual(results.els.meBtn.textContent, "This is you \u00b7 undo");
    await results.els.meBtn.dispatch("click");               // undo
    await tick();
    assert.strictEqual(b.storage.store.meAccount, undefined);
    assert.strictEqual(results.els.listTitle.textContent, "Don't follow @emir back");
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
    const results = await openResults(b);
    assert.deepStrictEqual(rows(results, "dontFollowMeBack"), ["c"]);
    assert.strictEqual(results.els.infoLine.hidden, false);
    assert.match(results.els.infoLine.textContent, /Verified accounts hidden: 1 they follow, 0 following them/);
});

test("rate-limited lookup after an earlier check: no scary warning, just 'Your account'", async () => {
    const b = makeBrowser({ fetchImpl: igFetch() });
    let popup = await openPopup(b);
    popup.els.username.value = "emir";
    await popup.els["username-form"].dispatch("submit");
    await Promise.all(b.jobs);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(b.storage.store.selfAccount)), { id: "1", username: "emir" });
    b.fetch = igFetch({
        "/api/v1/users/1/info/": () => ({ ok: false, status: 429, json: async () => ({}) }),
        "/api/v1/users/web_profile_info/": () => ({ ok: false, status: 404, json: async () => ({}) }),
    });
    popup = await openPopup(b);
    await popup.els.newCheckBtn.dispatch("click");
    popup.els.username.value = "emir";
    await popup.els["username-form"].dispatch("submit");
    await Promise.all(b.jobs);
    const results = await openResults(b);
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
    const results = await openResults(b);
    assert.strictEqual(results.els.errorBox.hidden, false);
    assert.strictEqual(results.els.resultsArea.hidden, true);
});

test("results page with nothing stored explains what to do", async () => {
    const results = await openResults(makeBrowser({ fetchImpl: igFetch() }));
    assert.match(results.els.errorBox.textContent, /No results yet/);
});

test("dark mode toggle is remembered", async () => {
    const b = makeBrowser({ fetchImpl: igFetch() });
    const results = await openResults(b);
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
const users = (...ns) => ns.map((n) => ({ pk: "id-" + n.split(":")[0], username: n.split(":").pop(), full_name: n.toUpperCase(), is_verified: n.startsWith("v"), profile_pic_url: "https://cdn.test/" + n.split(":").pop() + ".jpg" }));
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
    assert.match(results.els.changesNote.textContent, /@emir followed 1/);
    // still opens on "Don't follow you back"; the changes are one click away
    assert.ok(results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "dontFollowMeBack").classList.contains("active"));
    await results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "lostFollowers").dispatch("click");
    assert.deepStrictEqual(rows(results, "lostFollowers"), ["b"]);
    assert.strictEqual(results.els.listTitle.textContent, "Unfollowed @emir");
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

// Instagram as seen from your account (id 1) plus a friend (id 999)
const twoAccounts = (mine, friend) => async (url) => {
    const p = new URL(url).pathname;
    if (p === "/api/v1/users/1/info/") return ok({ user: { username: "emir", follower_count: mine.followers.length, following_count: mine.following.length } });
    if (p === "/api/v1/users/web_profile_info/") return ok({ data: { user: { id: "999", edge_followed_by: { count: friend.followers.length }, edge_follow: { count: friend.following.length } } } });
    const who = p.includes("/friendships/999/") ? friend : mine;
    if (p.endsWith("/followers/")) return ok({ users: users(...who.followers) });
    if (p.endsWith("/following/")) return ok({ users: users(...who.following) });
    return { ok: false, status: 404, json: async () => ({}) };
};
const chipNames = (doc) => doc.els.accountBar.children.filter((c) => c.dataset && c.dataset.account).map((c) => c.children[0].children[0].textContent);
const chip = (doc, name) => doc.els.accountBar.children.find((c) => c.dataset && c.dataset.account && c.children[0].children[0].textContent === name);

test("multi-account: each checked account is tracked separately, most recent first", async () => {
    const mine = { followers: ["a", "b"], following: ["a"] }, friend = { followers: ["f1"], following: ["f1", "f2"] };
    const b = makeBrowser({ fetchImpl: twoAccounts(mine, friend) });
    await runCheck(b);
    const results = await runCheck(b, { username: "friend" });
    assert.deepStrictEqual(chipNames(results), ["@friend", "@emir"]);
    assert.ok(chip(results, "@friend").classList.contains("active")); // shows the one just checked
    assert.strictEqual(results.els.meBtn.textContent, "This is me"); // not the logged-in account: no nudge
    assert.match(results.els.accountLine.textContent, /^@friend · checked/);
    assert.strictEqual(results.els["k-dontFollowMeBack"].textContent, "Don't follow @friend back");
    assert.deepStrictEqual(rows(results, "dontFollowMeBack"), ["f2"]);
    assert.match(results.els.historyNote.textContent, /First check saved for @friend/);
    // your own history is untouched by checking a friend
    assert.strictEqual(b.storage.store["acct:1"].history.points.length, 1);
    assert.strictEqual(b.storage.store["acct:999"].history.points.length, 1);
});

test("multi-account: clicking an account switches the whole page; marking 'me' moves it first", async () => {
    const mine = { followers: ["a", "b"], following: ["a", "x"] }, friend = { followers: ["f1"], following: ["f1", "f2"] };
    const b = makeBrowser({ fetchImpl: twoAccounts(mine, friend) });
    await runCheck(b);
    const results = await runCheck(b, { username: "friend" });
    await chip(results, "@emir").children[0].dispatch("click");
    await tick();
    assert.ok(chip(results, "@emir").classList.contains("active"));
    assert.deepStrictEqual(rows(results, "dontFollowMeBack"), ["x"]);
    assert.strictEqual(results.els["followers-count"].textContent, "2");
    assert.match(results.els.accountLine.textContent, /^@emir · checked/);
    // mark @emir as me: "you" wording, badge, and first in the row
    await results.els.meBtn.dispatch("click");
    await tick();
    assert.strictEqual(results.els["k-dontFollowMeBack"].textContent, "Don't follow you back");
    assert.deepStrictEqual(chipNames(results), ["@emir", "@friend"]);
    assert.strictEqual(chip(results, "@emir").children[0].children[1].textContent, "You");
    // a friend can be marked instead: only one "me" at a time
    await chip(results, "@friend").children[0].dispatch("click");
    await tick();
    await results.els.meBtn.dispatch("click");
    await tick();
    assert.strictEqual(b.storage.store.meAccount, "999");
    assert.deepStrictEqual(chipNames(results), ["@friend", "@emir"]);
    assert.strictEqual(results.els["k-dontFollowMeBack"].textContent, "Don't follow you back");
});

test("multi-account: removing the account marked as me clears the mark", async () => {
    const b = makeBrowser({ fetchImpl: twoAccounts({ followers: ["a"], following: [] }, { followers: ["f1"], following: [] }) });
    await runCheck(b);
    const results = await runCheck(b, { username: "friend" });
    await chip(results, "@emir").children[0].dispatch("click");
    await tick();
    await results.els.meBtn.dispatch("click");
    await tick();
    await chip(results, "@emir").children[1].dispatch("click");
    await tick();
    assert.strictEqual(b.storage.store.meAccount, undefined);
    assert.deepStrictEqual(chipNames(results), ["@friend"]);
});

test("multi-account: each account gets its own 'since the last check'", async () => {
    const mine = { followers: ["a", "b"], following: [] }, friend = { followers: ["f1", "f2"], following: [] };
    const b = makeBrowser({ fetchImpl: twoAccounts(mine, friend) });
    await runCheck(b);
    await runCheck(b, { username: "friend" });
    friend.followers = ["f1"];                       // f2 unfollows your friend
    const results = await runCheck(b, { username: "friend" });
    assert.strictEqual(results.els["k-lostFollowers"].textContent, "Unfollowed @friend");
    await results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "lostFollowers").dispatch("click");
    assert.deepStrictEqual(rows(results, "lostFollowers"), ["f2"]);
    await chip(results, "@emir").children[0].dispatch("click");
    await tick();
    assert.strictEqual(results.els.changesBox.hidden, true); // nothing to compare for you yet
    assert.match(results.els.historyNote.textContent, /First check saved for @emir/);
});

test("multi-account: removing an account deletes its data and switches away", async () => {
    const b = makeBrowser({ fetchImpl: twoAccounts({ followers: ["a"], following: [] }, { followers: ["f1"], following: [] }) });
    await runCheck(b);
    const results = await runCheck(b, { username: "friend" });
    await chip(results, "@friend").children[1].dispatch("click"); // the x
    await tick();
    assert.deepStrictEqual(chipNames(results), ["@emir"]);
    assert.strictEqual(b.storage.store["acct:999"], undefined);
    assert.deepStrictEqual(Array.from(b.storage.store.trackedAccounts, (a) => a.username), ["emir"]);
    assert.match(results.els.accountLine.textContent, /^@emir/);
    // remove the last one too
    await chip(results, "@emir").children[1].dispatch("click");
    await tick();
    assert.strictEqual(results.els.resultsArea.hidden, true);
    assert.match(results.els.errorBox.textContent, /No tracked accounts/);
});

test("multi-account: the popup offers tracked accounts as one-click picks", async () => {
    const b = makeBrowser({ fetchImpl: twoAccounts({ followers: ["a"], following: [] }, { followers: [], following: [] }) });
    await runCheck(b);
    await runCheck(b, { username: "friend" });
    b.storage.store.meAccount = "1";
    const popup = await openPopup(b);
    await popup.els.newCheckBtn.dispatch("click");
    const picks = popup.els.trackedChips.children;
    assert.strictEqual(popup.els.trackedChips.hidden, false);
    assert.deepStrictEqual(picks.map((c) => c.textContent), ["@emir (you)", "@friend"]); // "me" first
    await picks[1].dispatch("click");
    assert.strictEqual(popup.els.username.value, "friend");
    assert.ok(picks[1].classList.contains("on"));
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


// ---------- profile pictures ----------
const avatarOf = (doc, key, i) => doc.els[key + "-list"].children[i].children[0].children[0];

test("profile pictures show on every row, lazily, and fall back to the initial if they fail", async () => {
    const b = makeBrowser({ fetchImpl: lists({ followers: ["a", "b"], following: ["a", "x"] }) });
    const results = await runCheck(b);
    const av = avatarOf(results, "dontFollowMeBack", 0);
    assert.strictEqual(av.className, "avatar");
    assert.strictEqual(av._text, "x");                       // initial still underneath
    const img = av.children.find((c) => c.tagName === "IMG");
    assert.strictEqual(img.src, "https://cdn.test/x.jpg");
    assert.strictEqual(img.loading, "lazy");
    assert.strictEqual(img.referrerPolicy, "no-referrer");
    await img.dispatch("error");                              // expired or blocked
    assert.ok(!av.children.some((c) => c.tagName === "IMG"));
    assert.strictEqual(av._text, "x");
});

test("rows without a picture just show the initial", async () => {
    const b = makeBrowser({ fetchImpl: igFetch() });
    const popup = await openPopup(b);
    popup.els.username.value = "emir";
    await popup.els["username-form"].dispatch("submit");
    await Promise.all(b.jobs);
    const results = await openResults(b);
    const av = avatarOf(results, "dontFollowMeBack", 0);
    assert.ok(!av.children.some((c) => c.tagName === "IMG"));
});

test("unfollowers keep the picture from your last check", async () => {
    const state = { followers: ["a", "b"], following: [] };
    const b = makeBrowser({ fetchImpl: lists(state) });
    await runCheck(b);
    state.followers = ["a"];
    const results = await runCheck(b);
    await results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "lostFollowers").dispatch("click");
    const img = avatarOf(results, "lostFollowers", 0).children.find((c) => c.tagName === "IMG");
    assert.strictEqual(img.src, "https://cdn.test/b.jpg");
});

// ---------- "rate it" ----------
test("rate prompt: hidden on the first check, shown once on the second", async () => {
    const b = makeBrowser({ fetchImpl: lists({ followers: ["a"], following: [] }) });
    let results = await runCheck(b);
    assert.strictEqual(results.els.rateBox.hidden, true);
    results = await runCheck(b);
    assert.strictEqual(results.els.rateBox.hidden, false);
    assert.strictEqual(results.els.rateBtn.href, "https://chromewebstore.google.com/detail/storeid123/reviews");
    assert.strictEqual(b.storage.store.checkCount, 2);
});

test("rate prompt: 'Not now' or 'Rate it' hides it for good", async () => {
    for (const [btn, why] of [["rateLaterBtn", "dismissed"], ["rateBtn", "rated"]]) {
        const b = makeBrowser({ fetchImpl: lists({ followers: ["a"], following: [] }) });
        await runCheck(b);
        let results = await runCheck(b);
        await results.els[btn].dispatch("click");
        assert.strictEqual(results.els.rateBox.hidden, true);
        assert.strictEqual(b.storage.store.ratePrompt, why);
        results = await runCheck(b);
        assert.strictEqual(results.els.rateBox.hidden, true);
    }
});

test("rate prompt: never after a failed check, and failures don't count", async () => {
    const b = makeBrowser({ fetchImpl: lists({ followers: ["a"], following: [] }) });
    await runCheck(b);
    b.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    const results = await runCheck(b, { username: "nobody" });
    assert.strictEqual(results.els.rateBox.hidden, true);
    assert.strictEqual(b.storage.store.checkCount, 1);
});


// ---------- THE BUG, end to end ----------
// Instagram as you saw it: your info lookup rate-limited, profile info 404 for everyone.
const brokenLookups = (mine, friend, friendId = "999") => async (url) => {
    const p = new URL(url).pathname, q = new URL(url).searchParams;
    if (p === "/api/v1/users/1/info/" || p === "/api/v1/users/web_profile_info/") return { ok: false, status: p.endsWith("/info/") ? 429 : 404, json: async () => ({}) };
    if (p.startsWith("/api/v1/friendships/1/")) {
        const who = p.endsWith("/followers/") ? mine.followers : mine.following;
        return ok({ users: users(...who).map((x) => (x.username === "friend" ? { ...x, pk: friendId } : x)) });
    }
    if (p.startsWith("/api/v1/friendships/" + friendId + "/")) return ok({ users: users(...(p.endsWith("/followers/") ? friend.followers : friend.following)) });
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
};

test("REGRESSION (end to end): checking a friend you follow shows THEIR data, even with your lookups failing", async () => {
    const mine = { followers: ["a", "b"], following: ["a", "friend"] }, friend = { followers: ["z1", "z2", "z3"], following: ["z1"] };
    const b = makeBrowser({ fetchImpl: igFetch() });
    await runCheck(b);                                    // your account, fine
    const before = JSON.stringify(b.storage.store["acct:1"]);
    b.fetch = brokenLookups(mine, friend);
    const results = await runCheck(b, { username: "friend" });
    assert.strictEqual(results.els.errorBox.hidden, true);
    assert.match(results.els.accountLine.textContent, /^@friend · checked/);
    assert.strictEqual(results.els["followers-count"].textContent, "3");
    assert.deepStrictEqual(rows(results, "dontFollowMeBack"), []);          // friend follows z1, z1 follows back
    await results.querySelectorAll(".tab-button").find((x) => x.dataset.tab === "iDontFollowBack").dispatch("click");
    assert.deepStrictEqual(rows(results, "iDontFollowBack"), ["z2", "z3"]);
    assert.ok(!rows(results, "iDontFollowBack").includes("a"));             // none of YOUR people
    assert.strictEqual(JSON.stringify(b.storage.store["acct:1"]), before); // yours untouched
});

test("REGRESSION (end to end): a friend who can't be found gives an error, never your data", async () => {
    const b = makeBrowser({ fetchImpl: igFetch() });
    await runCheck(b);
    const before = JSON.stringify(b.storage.store["acct:1"]);
    b.fetch = brokenLookups({ followers: ["a"], following: ["a"] }, { followers: [], following: [] });
    const results = await runCheck(b, { username: "stranger" });
    assert.strictEqual(results.els.errorBox.hidden, false);
    assert.match(results.els.errorBox.textContent, /@stranger/);
    assert.strictEqual(JSON.stringify(b.storage.store["acct:1"]), before);
    assert.strictEqual(Array.from(b.storage.store.trackedAccounts, (a) => a.username).join(), "emir");
});

test("REGRESSION (end to end): friend checked FIRST on a fresh install never shows your data", async () => {
    const b = makeBrowser({ fetchImpl: brokenLookups({ followers: ["a"], following: ["friend"] }, { followers: ["q"], following: [] }) });
    const results = await runCheck(b, { username: "friend" });
    assert.match(results.els.accountLine.textContent, /^@friend · checked/);
    assert.strictEqual(results.els["followers-count"].textContent, "1");
    assert.strictEqual(b.storage.store["acct:1"], undefined);
});
