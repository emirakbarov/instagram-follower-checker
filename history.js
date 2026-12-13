// Follower history: keeps the latest full snapshot of your account plus a small
// series of counts, and works out what changed since the previous check.
//
// Accounts are compared by Instagram's permanent id, not username, so someone who
// renames themselves is never reported as an unfollow + new follower.
//
// Stored under chrome.storage.local "history":
// {
//   accountId, username,
//   last:   { t, followers: [[id, username, fullName, picUrl], ...], following: [...] },
//   points: [{ t, followers, following }, ...]   // one per check, for the chart
// }
// `var`, not `const`: this file is injected into the same tab on every check, and a
// top-level const would throw "already declared" on the second injection.
var HISTORY_MAX_POINTS = 500;

function diffSnapshots(prev, cur) {
    const ids = (list) => new Set(list.map((x) => x[0]));
    const toItem = (x) => ({ id: x[0], username: x[1], full_name: x[2] || "", pic: x[3] || "" });
    const added = (a, b) => { const s = ids(a); return b.filter((x) => !s.has(x[0])).map(toItem); };
    return {
        newFollowers: added(prev.followers, cur.followers),
        lostFollowers: added(cur.followers, prev.followers), // were following you, now aren't
        youFollowed: added(prev.following, cur.following),
        youUnfollowed: added(cur.following, prev.following),
    };
}

// Returns { history, changes }. `changes.baseline` = first check, nothing to compare.
function recordCheck(history, { accountId, username, followers, following, t }) {
    const cur = { t, followers, following };
    const point = { t, followers: followers.length, following: following.length };

    if (!history || history.accountId !== accountId || !history.last) {
        return {
            history: { accountId, username, last: cur, points: [point] },
            changes: { baseline: true, since: null },
        };
    }
    const changes = Object.assign({ baseline: false, since: history.last.t }, diffSnapshots(history.last, cur));
    const points = history.points.concat([point]).slice(-HISTORY_MAX_POINTS);
    return { history: { accountId, username, last: cur, points }, changes };
}

if (typeof module !== "undefined") module.exports = { recordCheck, diffSnapshots, HISTORY_MAX_POINTS };
