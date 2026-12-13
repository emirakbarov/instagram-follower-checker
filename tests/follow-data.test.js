// Run with: npm test
// Simulates Instagram's web API so lookup, pagination, rate limits and diffs can be tested offline.
const test = require("node:test");
const assert = require("node:assert");
const { fetchFollowData } = require("../follow-data.js");

const ME = "123";
const COOKIE = "csrftoken=x; ds_user_id=" + ME + "; other=1";
const FAST = { pageDelayMs: 0, pageSize: 2, rateLimitWaitsMs: [0, 0], cookie: COOKIE };
const u = (username, is_verified = false) => ({ pk: username, username, full_name: username.toUpperCase(), is_verified });

function mockInstagram({ followers = [], following = [], me = "emir", counts, profiles = {}, fail = {}, order }) {
    const calls = [];
    const c = counts || { followers: followers.length, following: following.length };
    global.fetch = async (url, init) => {
        calls.push({ url, init });
        const p = new URL(url);
        const f = fail[p.pathname];
        if (f && f.times > 0) { f.times--; return { ok: false, status: f.status, json: async () => ({}) }; }
        const ok = (body) => ({ ok: true, status: 200, json: async () => body });
        if (p.pathname === "/api/v1/users/" + ME + "/info/") return ok({ user: { username: me, follower_count: c.followers, following_count: c.following } });
        if (p.pathname === "/api/v1/users/web_profile_info/") {
            const prof = profiles[p.searchParams.get("username")];
            return prof ? ok({ data: { user: prof } }) : { ok: false, status: 404, json: async () => ({}) };
        }
        const m = p.pathname.match(/^\/api\/v1\/friendships\/(\d+)\/(followers|following)\/$/);
        if (m) {
            const list = m[2] === "followers" ? followers : following;
            const count = Number(p.searchParams.get("count"));
            const start = Number(p.searchParams.get("max_id") || 0);
            const src = order ? order(m[2], start, list) : list;
            const page = src.slice(start, start + count);
            return ok({ users: page, next_max_id: start + count < list.length ? String(start + count) : undefined });
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    return calls;
}
const names = (xs) => xs.map((x) => x.username);

test("own account: 1 lookup request, all four lists across pages", async () => {
    const calls = mockInstagram({ followers: [u("a"), u("b"), u("c"), u("d"), u("e")], following: [u("b"), u("c"), u("x"), u("y")] });
    const r = await fetchFollowData("emir", false, FAST);
    assert.deepStrictEqual(names(r.dontFollowMeBack), ["x", "y"]);
    assert.deepStrictEqual(names(r.iDontFollowBack), ["a", "d", "e"]);
    assert.deepStrictEqual(r.followers[0], { id: "a", username: "a", full_name: "A", pic: "" });
    assert.deepStrictEqual(r.warnings, []);
    assert.strictEqual(calls.length, 6); // 1 info + 3 follower pages + 2 following pages
    for (const c of calls) {
        assert.strictEqual(c.init.credentials, "include");
        assert.strictEqual(c.init.headers["X-IG-App-ID"], "936619743392459");
    }
});

test("normalises '@Emir ' input", async () => {
    mockInstagram({});
    const r = await fetchFollowData("  @Emir ", false, FAST);
    assert.deepStrictEqual(r.warnings, []);
});

test("another account: uses profile info and its totals", async () => {
    const calls = mockInstagram({
        followers: [u("a")], following: [u("a"), u("z")],
        profiles: { friend: { id: "999", edge_followed_by: { count: 1 }, edge_follow: { count: 2 } } },
    });
    const r = await fetchFollowData("friend", false, FAST);
    assert.deepStrictEqual(names(r.dontFollowMeBack), ["z"]);
    assert.ok(calls.some((c) => c.url.includes("/friendships/999/")));
});

test("unknown username gives a clear error", async () => {
    mockInstagram({});
    await assert.rejects(fetchFollowData("nobody", false, FAST), /Couldn't find @nobody/);
});

test("not logged in (no ds_user_id cookie) fails fast with no requests", async () => {
    const calls = mockInstagram({});
    await assert.rejects(fetchFollowData("emir", false, { ...FAST, cookie: "csrftoken=x" }), /logged in/);
    assert.strictEqual(calls.length, 0);
});

test("rate-limited lookup of YOUR account: falls back to it only because an earlier check confirmed it", async () => {
    const calls = mockInstagram({
        followers: [u("a")], following: [],
        fail: { ["/api/v1/users/" + ME + "/info/"]: { status: 429, times: 99 }, "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    const r = await fetchFollowData("emir", false, { ...FAST, knownSelf: { id: ME, username: "emir" } });
    assert.deepStrictEqual(names(r.iDontFollowBack), ["a"]);
    assert.deepStrictEqual(r.warnings, []);
    assert.strictEqual(r.meta.confirmed, false); // the UI says "Your account"
    assert.strictEqual(calls.filter((c) => c.url.includes("/info/")).length, 1); // one try, no retries
});

test("rate-limited lookup with nothing confirmed yet: stops instead of guessing", async () => {
    const calls = mockInstagram({
        followers: [u("a")], following: [],
        fail: { ["/api/v1/users/" + ME + "/info/"]: { status: 429, times: 99 }, "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    await assert.rejects(fetchFollowData("emir", false, FAST), /rate-limiting|Couldn't find/);
    assert.ok(!calls.some((c) => /friendships\/123\/(followers|following)\/\?count=2/.test(c.url))); // no lists downloaded
});

// ---------- THE BUG: a friend's check must never return your data ----------
const isDownload = (url, id) => new RegExp("/friendships/" + id + "/(followers|following)/\\?count=2(&|$)").test(url);

test("REGRESSION: friend check while your lookup is rate-limited and profile info 404s never uses your account", async () => {
    // exactly the situation that showed your data for a friend
    const calls = mockInstagram({
        followers: [u("a")], following: [u("a")],          // you don't follow the friend
        fail: { ["/api/v1/users/" + ME + "/info/"]: { status: 429, times: 99 }, "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    await assert.rejects(fetchFollowData("friend", false, FAST), /Couldn't find @friend|rate-limiting/);
    assert.ok(!calls.some((c) => isDownload(c.url, ME)), "must not download your lists");
});

test("REGRESSION: same, with your account confirmed earlier: still never your data", async () => {
    const calls = mockInstagram({
        followers: [u("a")], following: [u("a")],
        fail: { ["/api/v1/users/" + ME + "/info/"]: { status: 429, times: 99 }, "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    await assert.rejects(fetchFollowData("friend", false, { ...FAST, knownSelf: { id: ME, username: "emir" } }), /Couldn't find @friend/);
    assert.ok(!calls.some((c) => isDownload(c.url, ME)));
    assert.ok(!calls.some((c) => c.url.includes("/users/" + ME + "/info/"))); // knows you're @emir: no wasted request
});

test("friend you follow is found by searching your own following list (works when other lookups fail)", async () => {
    const friend = { pk: "999", username: "friend", full_name: "F" };
    const calls = mockInstagram({
        followers: [u("a")], following: [u("a"), friend],
        fail: { ["/api/v1/users/" + ME + "/info/"]: { status: 429, times: 99 }, "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    const r = await fetchFollowData("friend", false, FAST);
    assert.strictEqual(r.meta.accountId, "999");
    assert.ok(calls.some((c) => isDownload(c.url, "999")));
    assert.ok(!calls.some((c) => isDownload(c.url, ME)));
    assert.ok(calls.some((c) => /following\/\?count=50&search_surface=follow_list_page&query=friend/.test(c.url)));
});

test("friend who follows you (but you don't follow) is found via your followers list", async () => {
    const calls = mockInstagram({
        followers: [{ pk: "999", username: "friend", full_name: "F" }], following: [],
        fail: { "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    const r = await fetchFollowData("friend", false, FAST);
    assert.strictEqual(r.meta.accountId, "999");
    assert.ok(!calls.some((c) => isDownload(c.url, ME)));
});

test("a similar username in your lists is not mistaken for the one typed", async () => {
    mockInstagram({
        followers: [], following: [{ pk: "555", username: "friend_2", full_name: "" }, { pk: "556", username: "thefriend", full_name: "" }],
        fail: { "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    await assert.rejects(fetchFollowData("friend", false, FAST), /Couldn't find @friend/);
});

test("Instagram search fallback finds an exact match", async () => {
    const calls = mockInstagram({ followers: [], following: [], fail: { "/api/v1/users/web_profile_info/": { status: 404, times: 99 } } });
    const inner = global.fetch;
    global.fetch = async (url, init) => {
        if (new URL(url).pathname === "/api/v1/web/search/topsearch/")
            return { ok: true, status: 200, json: async () => ({ users: [{ user: { pk: "1000", username: "friendx" } }, { user: { pk: "999", username: "friend" } }] }) };
        return inner(url, init);
    };
    const r = await fetchFollowData("friend", false, FAST);
    assert.strictEqual(r.meta.accountId, "999");
});

test("profile page fallback reads the id next to the username", async () => {
    mockInstagram({ followers: [], following: [], fail: { "/api/v1/users/web_profile_info/": { status: 404, times: 99 } } });
    const inner = global.fetch;
    global.fetch = async (url, init) => {
        if (new URL(url).pathname === "/friend/")
            return { ok: true, status: 200, text: async () => '<script>{"viewer":{"id":"123","username":"emir"}}{"user":{"id":"999","full_name":"F","username":"friend"}}</script>' };
        return inner(url, init);
    };
    const r = await fetchFollowData("friend", false, FAST);
    assert.strictEqual(r.meta.accountId, "999");
});

test("if anything maps the typed friend to YOUR id while you're known as someone else, it's refused", async () => {
    mockInstagram({ followers: [], following: [], profiles: { friend: { id: ME, username: "friend" } } });
    await assert.rejects(fetchFollowData("friend", false, { ...FAST, knownSelf: { id: ME, username: "emir" } }), /Couldn't find @friend/);
});

test("your own check records who you are, for next time", async () => {
    mockInstagram({ followers: [], following: [] });
    const r = await fetchFollowData("emir", false, FAST);
    assert.deepStrictEqual(r.meta.selfAccount, { id: ME, username: "emir" });
});

test("rate limit on a list page: waits it out, reports progress, continues", async () => {
    const msgs = [];
    mockInstagram({ followers: [u("a"), u("b"), u("c")], following: [u("a")], fail: { ["/api/v1/friendships/" + ME + "/followers/"]: { status: 429, times: 2 } } });
    const r = await fetchFollowData("emir", false, { ...FAST, onProgress: (m) => msgs.push(m) });
    assert.strictEqual(r.followers.length, 3);
    assert.ok(msgs.some((m) => /slow down/.test(m)));
    assert.ok(msgs.some((m) => /Followers: 3 \/ 3 ✓ done/.test(m)));
    assert.ok(!/slow down/.test(msgs.at(-1))); // note cleared after recovering
});

test("persistent rate limit on lists gives a 'wait 15 minutes' error", async () => {
    mockInstagram({ followers: [u("a")], fail: { ["/api/v1/friendships/" + ME + "/followers/"]: { status: 429, times: 99 } } });
    await assert.rejects(fetchFollowData("emir", false, FAST), /15 minutes/);
});

test("logged-out HTML response gives a clear error", async () => {
    global.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); } });
    await assert.rejects(fetchFollowData("emir", false, FAST), /logged out/);
});

test("filters verified accounts, but completeness counts them", async () => {
    mockInstagram({ followers: [u("a"), u("celeb", true)], following: [u("celeb", true), u("z")] });
    const r = await fetchFollowData("emir", true, FAST);
    assert.deepStrictEqual(names(r.followers), ["a"]);
    assert.deepStrictEqual(names(r.dontFollowMeBack), ["z"]);
    assert.deepStrictEqual(r.warnings, []);
});

test("order shifting between pages (dupes + skips, right total) is repaired by re-walking", async () => {
    const all = ["a", "b", "c", "d", "e", "f"].map((n) => u(n));
    let walk = 0;
    mockInstagram({
        followers: [], following: all,
        order: (kind, start, list) => {
            if (kind !== "following") return list;
            if (start === 0) walk++;
            return walk === 1 && start > 0 ? ["b", "a", "c", "b", "d", "f"].map((n) => all.find((x) => x.username === n)) : list;
        },
    });
    const r = await fetchFollowData("emir", false, FAST);
    assert.strictEqual(r.followings.length, 6);
    assert.ok(names(r.followings).includes("e"));
    assert.deepStrictEqual(r.warnings, []);
    assert.strictEqual(walk, 2);
});

test("short of the total with no repeats (deactivated accounts): one pass, no warning", async () => {
    const calls = mockInstagram({ followers: [], following: [u("a"), u("b"), u("c")], counts: { followers: 0, following: 5 } });
    const r = await fetchFollowData("emir", false, FAST);
    assert.deepStrictEqual(r.warnings, []);
    assert.strictEqual(r.stats.lists.following.passes, 1);
    assert.strictEqual(calls.filter((c) => c.url.includes("/following/")).length, 2); // 3 accounts, 2 per page
});

test("order that never settles: stops once a pass finds nobody new, and warns", async () => {
    let n = 0;
    mockInstagram({
        followers: [], following: [u("a"), u("b"), u("c"), u("d")], counts: { followers: 0, following: 4 },
        order: (kind, start, list) => (kind === "following" && start > 0 ? [u("a"), u("a"), u("a"), u("a")] : list),
    });
    const r = await fetchFollowData("emir", false, FAST);
    assert.strictEqual(r.stats.lists.following.passes, 2);
    assert.match(r.warnings[0], /Following: found 2 of 4/);
});

test("followers and following are fetched at the same time, with a counter line each", async () => {
    const msgs = [];
    let inFlight = 0, overlap = false;
    mockInstagram({ followers: [u("a"), u("b"), u("c"), u("d")], following: [u("a"), u("b"), u("c"), u("d")] });
    const inner = global.fetch;
    global.fetch = async (url, init) => {
        const list = url.includes("/friendships/");
        if (list) { inFlight++; if (inFlight > 1) overlap = true; }
        await new Promise((r) => setTimeout(r, 5));
        try { return await inner(url, init); } finally { if (list) inFlight--; }
    };
    await fetchFollowData("emir", false, { ...FAST, onProgress: (m) => msgs.push(m) });
    assert.ok(overlap, "list requests should overlap");
    assert.ok(msgs.some((m) => /^Followers: \d+ \/ 4\nFollowing: \d+ \/ 4$/.test(m)), msgs.join("\n---\n"));
    assert.strictEqual(msgs.at(-1), "Followers: 4 / 4 ✓ done\nFollowing: 4 / 4 ✓ done");
});

test("own lists are requested in date-followed order with big pages", async () => {
    const calls = mockInstagram({ followers: [u("a")], following: [u("a")] });
    await fetchFollowData("emir", false, { ...FAST, pageSize: 200 });
    const fg = calls.find((c) => c.url.includes("/following/")).url;
    const fr = calls.find((c) => c.url.includes("/followers/")).url;
    assert.match(fg, /count=200/);
    assert.match(fg, /order=date_followed_latest/);
    assert.match(fr, /order=date_followed_latest/); // tried on followers too (own account)
});

test("if Instagram refuses the sort on a list (400), it drops it and keeps big pages", async () => {
    const calls = mockInstagram({ followers: [u("a"), u("b")], following: [u("a")] });
    const inner = global.fetch;
    global.fetch = async (url, init) => {
        if (url.includes("/followers/") && url.includes("order=")) { calls.push({ url, init }); return { ok: false, status: 400, json: async () => ({}) }; }
        return inner(url, init);
    };
    const r = await fetchFollowData("emir", false, { ...FAST, pageSize: 200 });
    assert.strictEqual(r.followers.length, 2);
    assert.strictEqual(r.stats.lists.followers.sorted, false);
    assert.strictEqual(r.stats.lists.followers.pageSize, 200);
    assert.strictEqual(r.stats.lists.following.sorted, true);
});

test("someone else's following list is not sorted (Instagram only allows it on your own)", async () => {
    const calls = mockInstagram({ followers: [], following: [u("a")], profiles: { friend: { id: "999", edge_followed_by: { count: 0 }, edge_follow: { count: 1 } } } });
    await fetchFollowData("friend", false, FAST);
    assert.doesNotMatch(calls.find((c) => c.url.includes("/following/")).url, /order=/);
});

test("if Instagram rejects big pages (400), it retries that page at 50 and carries on", async () => {
    const calls = mockInstagram({ followers: [u("a"), u("b")], following: [u("a")] });
    const inner = global.fetch;
    global.fetch = async (url, init) => {
        if (url.includes("/friendships/") && url.includes("count=200")) { calls.push({ url, init }); return { ok: false, status: 400, json: async () => ({}) }; }
        return inner(url, init);
    };
    const r = await fetchFollowData("emir", false, { ...FAST, pageSize: 200, fallbackPageSize: 50 });
    assert.strictEqual(r.followers.length, 2);
    assert.strictEqual(r.stats.lists.followers.pageSize, 50);
});


test("friend far down your following is found even if Instagram ignores the name filter", async () => {
    const many = Array.from({ length: 70 }, (_, i) => u("p" + i));   // friend is past the first 50
    const friend = { pk: "999", username: "friend", full_name: "F" };
    const calls = mockInstagram({
        followers: [], following: many.concat([friend]),
        fail: { ["/api/v1/users/" + ME + "/info/"]: { status: 429, times: 99 }, "/api/v1/users/web_profile_info/": { status: 404, times: 99 } },
    });
    const r = await fetchFollowData("friend", false, FAST);         // the mock ignores ?query= like Instagram might
    assert.strictEqual(r.meta.accountId, "999");
    assert.ok(!calls.some((c) => isDownload(c.url, ME)));            // walking to look them up isn't downloading your data
    assert.ok(calls.some((c) => isDownload(c.url, "999")));
    assert.ok(calls.some((c) => /friendships\/123\/following\/\?search_surface=follow_list_page&count=2&max_id=/.test(c.url)));
});

test("when Instagram does filter by name and they're not there, it doesn't walk the whole list", async () => {
    const calls = mockInstagram({ followers: [], following: [], fail: { "/api/v1/users/web_profile_info/": { status: 404, times: 99 } } });
    const inner = global.fetch;
    global.fetch = async (url, init) => {
        const p = new URL(url);
        if (p.pathname.startsWith("/api/v1/friendships/" + ME + "/") && p.searchParams.get("query"))
            return { ok: true, status: 200, json: async () => ({ users: [{ pk: "5", username: "friendly" }], next_max_id: "50" }) };
        return inner(url, init);
    };
    await assert.rejects(fetchFollowData("friend", false, FAST), /Couldn't find @friend/);
    assert.ok(!calls.some((c) => /max_id=50/.test(c.url)));
});


test("people you follow are always found, wherever they are in a long following list", async () => {
    for (const pos of [0, 7, 59]) {
        const list = Array.from({ length: 60 }, (_, i) => u("p" + i));
        list[pos] = { pk: "999", username: "friend", full_name: "F" };
        mockInstagram({
            followers: [], following: list,
            fail: { ["/api/v1/users/" + ME + "/info/"]: { status: 429, times: 99 }, "/api/v1/users/web_profile_info/": { status: 404, times: 99 },
                "/api/v1/web/search/topsearch/": { status: 404, times: 99 } },
        });
        const r = await fetchFollowData("friend", false, FAST);
        assert.strictEqual(r.meta.accountId, "999", "position " + pos);
    }
});

test("someone who only follows you (you don't follow them) isn't walked for, so no wasted requests", async () => {
    const calls = mockInstagram({ followers: Array.from({ length: 20 }, (_, i) => u("f" + i)), following: [], fail: { "/api/v1/users/web_profile_info/": { status: 404, times: 99 } } });
    await assert.rejects(fetchFollowData("nobody", false, FAST), /Couldn't find @nobody/);
    assert.ok(!calls.some((c) => /friendships\/123\/followers\/\?search_surface=follow_list_page&count=2&max_id=/.test(c.url)));
});
