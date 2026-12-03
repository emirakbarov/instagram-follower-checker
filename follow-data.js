// Runs INSIDE the instagram.com tab (injected by content.js via chrome.scripting.executeScript).
// It must be fully self-contained: executeScript serialises only this function's source,
// so it can't use anything defined outside it.
//
// Uses the private web endpoints instagram.com itself calls (2025+). The old GraphQL
// query_hash endpoints and /web/search/topsearch/ were retired by Instagram.
async function fetchFollowData(inputtedUsername, removeVerifiedAccounts, options) {
    const opts = Object.assign({ pageDelayMs: 800, maxRetries: 4, pageSize: 50 }, options || {});
    const IG_APP_ID = "936619743392459"; // public app id of instagram.com's web client
    const headers = { "X-IG-App-ID": IG_APP_ID, "X-Requested-With": "XMLHttpRequest" };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // GET with retry + exponential backoff on rate limits (429) and transient 5xx errors.
    const getJson = async (url) => {
        for (let attempt = 0; ; attempt++) {
            const res = await fetch(url, { credentials: "include", headers });
            if (res.ok) return res.json();
            const retryable = res.status === 429 || res.status >= 500;
            if (!retryable || attempt >= opts.maxRetries) {
                if (res.status === 401 || res.status === 403) {
                    throw new Error("Instagram refused the request (" + res.status + "). Make sure you're logged in on instagram.com in this tab.");
                }
                if (res.status === 404) throw new Error("User not found.");
                if (res.status === 429) throw new Error("Instagram is rate-limiting you. Wait a few minutes and try again.");
                throw new Error("Instagram returned HTTP " + res.status + ".");
            }
            await sleep(opts.pageDelayMs * Math.pow(2, attempt + 1));
        }
    };

    const username = String(inputtedUsername || "").trim().replace(/^@/, "").toLowerCase();
    if (!username) throw new Error("Please enter a username.");

    // 1. username -> numeric user id
    const profile = await getJson(
        "https://www.instagram.com/api/v1/users/web_profile_info/?username=" + encodeURIComponent(username)
    );
    const user = profile && profile.data && profile.data.user;
    if (!user || !user.id) throw new Error("Couldn't find user \"" + username + "\".");
    const userId = user.id;

    // 2. paginate a friendship list (followers or following) via max_id cursors
    const fetchList = async (kind) => {
        const out = [];
        let maxId = null;
        do {
            let url = "https://www.instagram.com/api/v1/friendships/" + userId + "/" + kind + "/?count=" + opts.pageSize;
            if (maxId) url += "&max_id=" + encodeURIComponent(maxId);
            const json = await getJson(url);
            for (const u of json.users || []) {
                if (removeVerifiedAccounts && u.is_verified) continue;
                out.push({ username: u.username, full_name: u.full_name || "" });
            }
            maxId = json.next_max_id || null;
            if (maxId) await sleep(opts.pageDelayMs); // be gentle: avoid action blocks
        } while (maxId);
        return out;
    };

    const followers = await fetchList("followers");
    const followings = await fetchList("following");

    // 3. set differences in O(n + m) using Sets
    const followerSet = new Set(followers.map((u) => u.username));
    const followingSet = new Set(followings.map((u) => u.username));
    const dontFollowMeBack = followings.filter((u) => !followerSet.has(u.username));
    const iDontFollowBack = followers.filter((u) => !followingSet.has(u.username));

    return { followers, followings, dontFollowMeBack, iDontFollowBack };
}

if (typeof module !== "undefined") module.exports = { fetchFollowData };
