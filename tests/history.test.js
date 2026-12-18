// Run with: npm test
const test = require("node:test");
const assert = require("node:assert");
const { recordCheck, HISTORY_MAX_POINTS } = require("../history.js");

const acc = (...names) => names.map((n) => [n.split(":")[0], n.split(":")[1] || n.split(":")[0], ""]);
const check = (h, followers, following, t) =>
    recordCheck(h, { accountId: "1", username: "emir", followers: acc(...followers), following: acc(...following), t });
const names = (xs) => xs.map((x) => x.username);

test("first check is a baseline with nothing to compare", () => {
    const r = check(null, ["a", "b"], ["b"], 1000);
    assert.strictEqual(r.changes.baseline, true);
    assert.deepStrictEqual(r.history.points, [{ t: 1000, followers: 2, following: 1 }]);
});

test("second check lists exactly who followed and unfollowed you", () => {
    const h1 = check(null, ["a", "b", "c"], ["a", "x"], 1000).history;
    const r = check(h1, ["a", "c", "d", "e"], ["a", "y"], 2000);
    assert.strictEqual(r.changes.baseline, false);
    assert.strictEqual(r.changes.since, 1000);
    assert.deepStrictEqual(names(r.changes.newFollowers), ["d", "e"]);
    assert.deepStrictEqual(names(r.changes.lostFollowers), ["b"]);
    assert.deepStrictEqual(names(r.changes.youFollowed), ["y"]);
    assert.deepStrictEqual(names(r.changes.youUnfollowed), ["x"]);
    assert.strictEqual(r.history.points.length, 2);
});

test("a renamed account is not an unfollow + new follower (matched by id)", () => {
    const h1 = check(null, ["11:old_name", "22:b"], [], 1000).history;
    const r = check(h1, ["11:new_name", "22:b"], [], 2000);
    assert.deepStrictEqual(r.changes.newFollowers, []);
    assert.deepStrictEqual(r.changes.lostFollowers, []);
    assert.deepStrictEqual(r.history.last.followers[0], ["11", "new_name", ""]); // keeps the new name
});

test("an unfollower is reported by the name they had at your last check", () => {
    const h1 = check(null, ["11:gone_person"], [], 1000).history;
    const r = check(h1, [], [], 2000);
    assert.deepStrictEqual(names(r.changes.lostFollowers), ["gone_person"]);
});

test("a different account starts a fresh history", () => {
    const h1 = check(null, ["a"], [], 1000).history;
    const r = recordCheck(h1, { accountId: "2", username: "other", followers: [], following: [], t: 2000 });
    assert.strictEqual(r.changes.baseline, true);
    assert.strictEqual(r.history.accountId, "2");
});

test("chart points are capped so storage can't grow forever", () => {
    let h = null;
    for (let i = 0; i < HISTORY_MAX_POINTS + 20; i++) h = check(h, ["a"], [], i).history;
    assert.strictEqual(h.points.length, HISTORY_MAX_POINTS);
    assert.strictEqual(h.points.at(-1).t, HISTORY_MAX_POINTS + 19);
});
