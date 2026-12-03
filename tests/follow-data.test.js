// Run with: node --test tests/
// Simulates Instagram's web API so the fetch + pagination + diff logic can be tested offline.
const test = require("node:test");
const assert = require("node:assert");
const { fetchFollowData } = require("../follow-data.js");

const FAST = { pageDelayMs: 0, pageSize: 2 };

function mockInstagram({ followers, following, userId = "123", failures = {} }) {
    const calls = [];
    global.fetch = async (url, init) => {
        calls.push({ url, init });
        const u = new URL(url);
        const fail = failures[u.pathname];
        if (fail && fail.remaining > 0) {
            fail.remaining--;
            return { ok: false, status: fail.status, json: async () => ({}) };
        }
        if (u.pathname === "/api/v1/users/web_profile_info/") {
            if (u.searchParams.get("username") !== "emir") return { ok: false, status: 404, json: async () => ({}) };
            return { ok: true, status: 200, json: async () => ({ data: { user: { id: userId, username: "emir" } } }) };
        }
        const m = u.pathname.match(/^\/api\/v1\/friendships\/(\d+)\/(followers|following)\/$/);
        if (m) {
            assert.strictEqual(m[1], userId);
            const list = m[2] === "followers" ? followers : following;
            const count = Number(u.searchParams.get("count"));
            const start = Number(u.searchParams.get("max_id") || 0);
            const page = list.slice(start, start + count);
            const next = start + count < list.length ? String(start + count) : undefined;
            return { ok: true, status: 200, json: async () => ({ users: page, next_max_id: next }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    return calls;
}

const u = (username, is_verified = false) => ({ pk: username, username, full_name: username.toUpperCase(), is_verified });

test("computes all four lists across multiple pages", async () => {
    const calls = mockInstagram({
        followers: [u("a"), u("b"), u("c"), u("d"), u("e")],
        following: [u("b"), u("c"), u("x"), u("y")],
    });
    const r = await fetchFollowData("emir", false, FAST);
    assert.deepStrictEqual(r.followers.map((x) => x.username), ["a", "b", "c", "d", "e"]);
    assert.deepStrictEqual(r.followings.map((x) => x.username), ["b", "c", "x", "y"]);
    assert.deepStrictEqual(r.dontFollowMeBack.map((x) => x.username), ["x", "y"]);
    assert.deepStrictEqual(r.iDontFollowBack.map((x) => x.username), ["a", "d", "e"]);
    assert.deepStrictEqual(r.followers[0], { username: "a", full_name: "A" });
    // every request sends cookies and the web app id header
    for (const c of calls) {
        assert.strictEqual(c.init.credentials, "include");
        assert.strictEqual(c.init.headers["X-IG-App-ID"], "936619743392459");
    }
    // 1 profile call + 1 info call + 3 follower pages + 2 following pages
    assert.strictEqual(calls.length, 7);
});

test("normalises '@Emir ' input", async () => {
    mockInstagram({ followers: [], following: [] });
    const r = await fetchFollowData("  @Emir ", false, FAST);
    assert.strictEqual(r.followers.length, 0);
});

test("filters verified accounts when asked", async () => {
    mockInstagram({ followers: [u("a"), u("celeb", true)], following: [u("celeb", true), u("z")] });
    const r = await fetchFollowData("emir", true, FAST);
    assert.deepStrictEqual(r.followers.map((x) => x.username), ["a"]);
    assert.deepStrictEqual(r.dontFollowMeBack.map((x) => x.username), ["z"]);
});

test("retries on 429 then succeeds", async () => {
    const calls = mockInstagram({
        followers: [u("a")], following: [u("a")],
        failures: { "/api/v1/friendships/123/followers/": { status: 429, remaining: 2 } },
    });
    const r = await fetchFollowData("emir", false, FAST);
    assert.strictEqual(r.followers.length, 1);
    assert.strictEqual(calls.length, 6);
});

test("gives a clear error when not logged in", async () => {
    mockInstagram({ followers: [], following: [], failures: { "/api/v1/users/web_profile_info/": { status: 401, remaining: 1 } } });
    await assert.rejects(fetchFollowData("emir", false, FAST), /logged in/);
});

test("gives a clear error for an unknown user", async () => {
    mockInstagram({ followers: [], following: [] });
    await assert.rejects(fetchFollowData("nobody", false, FAST), /Couldn't find user "nobody".*web_profile_info/);
});

test("falls back to the ds_user_id cookie when profile lookup 404s", async () => {
    const calls = mockInstagram({
        followers: [u("a")], following: [],
        failures: { "/api/v1/users/web_profile_info/": { status: 404, remaining: 1 } },
    });
    const realFetch = global.fetch;
    global.fetch = async (url, init) => {
        if (new URL(url).pathname === "/api/v1/users/123/info/") return { ok: true, status: 200, json: async () => ({ user: { username: "emir" } }) };
        return realFetch(url, init);
    };
    global.document = { cookie: "csrftoken=x; ds_user_id=123; other=1" };
    try {
        const r = await fetchFollowData("emir", false, FAST);
        assert.deepStrictEqual(r.iDontFollowBack.map((x) => x.username), ["a"]);
    } finally { delete global.document; }
});

test("rejects empty input", async () => {
    await assert.rejects(fetchFollowData("  ", false, FAST), /enter a username/);
});

test("warns when a list comes back shorter than the profile total", async () => {
    mockInstagram({ followers: [u("a"), u("b")], following: [u("a")] });
    const realFetch = global.fetch;
    global.fetch = async (url, init) => {
        if (new URL(url).pathname === "/api/v1/users/123/info/") return { ok: true, status: 200, json: async () => ({ user: { username: "emir", follower_count: 2, following_count: 5 } }) };
        return realFetch(url, init);
    };
    const r = await fetchFollowData("emir", false, FAST);
    assert.strictEqual(r.warnings.length, 1);
    assert.match(r.warnings[0], /Following: got 1 unique of 5/);
});

test("recovers when page order shifts between requests (duplicates + skips)", async () => {
    const all = ["a", "b", "c", "d", "e", "f"].map((n) => u(n));
    let walk = 0;
    global.fetch = async (url) => {
        const p = new URL(url);
        if (p.pathname === "/api/v1/users/web_profile_info/") return { ok: true, status: 200, json: async () => ({ data: { user: { id: "123" } } }) };
        if (p.pathname === "/api/v1/users/123/info/") return { ok: true, status: 200, json: async () => ({ user: { follower_count: 0, following_count: 6 } }) };
        if (p.pathname.endsWith("/followers/")) return { ok: true, status: 200, json: async () => ({ users: [] }) };
        const start = Number(p.searchParams.get("max_id") || 0);
        if (start === 0) walk++;
        // first walk: order shifts after page 1, so "b" repeats and "e" is never served
        const order = walk === 1 && start > 0 ? ["b", "a", "c", "b", "d", "f"] : ["a", "b", "c", "d", "e", "f"];
        const page = order.slice(start, start + 2).map((n) => all.find((x) => x.username === n));
        const next = start + 2 < 6 ? String(start + 2) : undefined;
        return { ok: true, status: 200, json: async () => ({ users: page, next_max_id: next }) };
    };
    const r = await fetchFollowData("emir", false, FAST);
    assert.strictEqual(r.followings.length, 6);
    assert.ok(r.followings.some((x) => x.username === "e"));
    assert.strictEqual(r.warnings.length, 0);
});
