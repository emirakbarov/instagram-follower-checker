// Runs INSIDE the instagram.com tab (injected by content.js via chrome.scripting.executeScript).
// It must be fully self-contained: executeScript serialises only this function's source,
// so it can't use anything defined outside it.
//
// Uses the private web endpoints instagram.com itself calls (2025+). The old GraphQL
// query_hash endpoints and /web/search/topsearch/ were retired by Instagram.
async function fetchFollowData(inputtedUsername, removeVerifiedAccounts, options) {
    const opts = Object.assign({ pageDelayMs: 800, maxRetries: 4, pageSize: 50, maxPasses: 4 }, options || {});
    const IG_APP_ID = "936619743392459"; // public app id of instagram.com's web client
    const headers = { "X-IG-App-ID": IG_APP_ID, "X-Requested-With": "XMLHttpRequest" };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // GET with retry + exponential backoff on rate limits (429) and transient 5xx errors.
    const pathOf = (url) => { try { return new URL(url).pathname; } catch (e) { return url; } };

    const getJson = async (url) => {
        for (let attempt = 0; ; attempt++) {
            const res = await fetch(url, { credentials: "include", headers });
            if (res.ok) return res.json();
            const retryable = res.status === 429 || res.status >= 500;
            if (!retryable || attempt >= opts.maxRetries) {
                const where = " [" + pathOf(url) + "]";
                if (res.status === 401 || res.status === 403) {
                    throw new Error("Instagram refused the request (HTTP " + res.status + "). Make sure you're logged in on instagram.com in this tab." + where);
                }
                if (res.status === 429) throw new Error("Instagram is rate-limiting you. Wait a few minutes and try again." + where);
                const err = new Error("Instagram returned HTTP " + res.status + where);
                err.status = res.status;
                throw err;
            }
            await sleep(opts.pageDelayMs * Math.pow(2, attempt + 1));
        }
    };

    // Same as getJson but returns null instead of throwing (for lookup fallbacks).
    const tryJson = async (url, notes) => {
        try { return await getJson(url); } catch (e) { notes.push(e.message); return null; }
    };

    // username -> numeric id, trying several routes because Instagram changes these often
    const lookupUserId = async (name) => {
        const notes = [];

        // a) profile info (what instagram.com profile pages use)
        const profile = await tryJson(
            "https://www.instagram.com/api/v1/users/web_profile_info/?username=" + encodeURIComponent(name), notes);
        const p = profile && profile.data && profile.data.user;
        if (p && p.id) return String(p.id);

        // b) your own account: the ds_user_id cookie holds the logged-in user's id;
        //    confirm it belongs to the username that was typed
        const cookie = typeof document !== "undefined" ? document.cookie : "";
        const m = /(?:^|;\s*)ds_user_id=(\d+)/.exec(cookie || "");
        if (m) {
            const info = await tryJson("https://www.instagram.com/api/v1/users/" + m[1] + "/info/", notes);
            const iu = info && info.user;
            if (iu && String(iu.username).toLowerCase() === name) return m[1];
            if (!iu) return m[1]; // can't confirm, but it's the logged-in account; best effort
            notes.push("logged-in account is @" + iu.username);
        } else {
            notes.push("no ds_user_id cookie (not logged in?)");
        }

        // c) web search
        const search = await tryJson(
            "https://www.instagram.com/web/search/topsearch/?context=blended&query=" + encodeURIComponent(name), notes);
        const hit = search && (search.users || []).map((x) => x.user).find((x) => x && String(x.username).toLowerCase() === name);
        if (hit && hit.pk) return String(hit.pk);

        throw new Error("Couldn't find user \"" + name + "\". Details: " + notes.join(" | "));
    };

    const username = String(inputtedUsername || "").trim().replace(/^@/, "").toLowerCase();
    if (!username) throw new Error("Please enter a username.");

    // 1. username -> numeric user id
    const userId = await lookupUserId(username);

    // expected totals, used to detect an incomplete download
    const infoNotes = [];
    const info = await tryJson("https://www.instagram.com/api/v1/users/" + userId + "/info/", infoNotes);
    const expected = {
        followers: info && info.user ? info.user.follower_count : undefined,
        following: info && info.user ? info.user.following_count : undefined,
    };

    // 2. paginate a friendship list (followers or following) via max_id cursors
    // Instagram's list order can shift between page requests, so one pass may return
    // duplicates and skip others while still adding up to the right total. We keep a
    // union of unique accounts and re-walk the list until it reaches the profile total.
    const fetchList = async (kind, want) => {
        const byName = new Map();
        let pages = 0, passes = 0;
        while (passes < opts.maxPasses) {
            passes++;
            const before = byName.size;
            let maxId = null;
            do {
                let url = "https://www.instagram.com/api/v1/friendships/" + userId + "/" + kind + "/?count=" + opts.pageSize;
                if (maxId) url += "&max_id=" + encodeURIComponent(maxId);
                const json = await getJson(url);
                pages++;
                for (const u of json.users || []) {
                    if (!byName.has(u.username)) byName.set(u.username, u);
                }
                maxId = json.next_max_id || null;
                if (maxId) await sleep(opts.pageDelayMs); // be gentle: avoid action blocks
            } while (maxId && pages < 2000);
            const complete = typeof want === "number" ? byName.size >= want : true;
            if (complete || byName.size === before) break; // done, or a pass found nothing new
            console.log("[Follower Checker] " + kind + " pass " + passes + ": " + byName.size + "/" + want + " unique, re-walking");
        }
        const list = [];
        for (const u of byName.values()) {
            if (removeVerifiedAccounts && u.is_verified) continue;
            list.push({ username: u.username, full_name: u.full_name || "" });
        }
        return { list, fetched: byName.size, pages, passes };
    };

    const fr = await fetchList("followers", expected.followers);
    const fg = await fetchList("following", expected.following);
    const followers = fr.list, followings = fg.list;

    const warnings = [];
    const check = (label, got, want, pages) => {
        if (typeof want === "number" && got < want) {
            warnings.push(label + ": got " + got + " unique of " + want + " after " + pages + " pages. Some accounts may be misplaced; try running again.");
        }
    };
    check("Followers", fr.fetched, expected.followers, fr.pages);
    check("Following", fg.fetched, expected.following, fg.pages);
    if (typeof expected.following !== "number") warnings.push("Couldn't read profile totals to verify completeness (" + infoNotes.join(" | ") + ").");
    console.log("[Follower Checker]", { userId, expected, followers: fr, following: fg });

    // 3. set differences in O(n + m) using Sets
    const followerSet = new Set(followers.map((u) => u.username));
    const followingSet = new Set(followings.map((u) => u.username));
    const dontFollowMeBack = followings.filter((u) => !followerSet.has(u.username));
    const iDontFollowBack = followers.filter((u) => !followingSet.has(u.username));

    return { followers, followings, dontFollowMeBack, iDontFollowBack, warnings,
             stats: { expected, fetched: { followers: fr.fetched, following: fg.fetched } } };
}

if (typeof module !== "undefined") module.exports = { fetchFollowData };
