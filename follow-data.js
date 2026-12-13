// Runs INSIDE the instagram.com tab (injected by content.js). Uses the private web
// endpoints instagram.com itself calls; the old GraphQL query_hash endpoints and
// /web/search/topsearch/ were retired.
//
// Design goals:
//  - few requests: 1 lookup call in the common case, then only the list pages
//  - polite: delay between pages; on 429 wait it out (long pauses), never hammer
//  - correct: Instagram's list order can shift between pages, so we keep a union of
//    unique accounts and re-walk until it matches the profile total
async function fetchFollowData(inputtedUsername, removeVerifiedAccounts, options) {
    const opts = Object.assign({
        pageDelayMs: 600,                    // pause between list pages (+ up to 50% jitter)
        rateLimitWaitsMs: [30000, 60000, 120000], // waits after a 429 on a list page
        serverErrorRetries: 2,
        pageSize: 200,          // ask for big pages; Instagram caps it to whatever it allows
        fallbackPageSize: 50,   // used if Instagram rejects the big page size
        maxPasses: 4,
        onProgress: () => {},   // (text, state) -> state = { note, followers, following }
        shouldStop: () => false, // checked before every page; true = abandon the run
        cookie: typeof document !== "undefined" ? document.cookie : "",
    }, options || {});

    const IG_APP_ID = "936619743392459"; // public app id of instagram.com's web client
    const headers = { "X-IG-App-ID": IG_APP_ID, "X-Requested-With": "XMLHttpRequest" };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const jitter = (ms) => ms + Math.floor(Math.random() * ms * 0.5);
    const pathOf = (url) => { try { return new URL(url).pathname; } catch (e) { return url; } };
    // Progress = an optional note line + one line per list (both lists run at once).
    const lines = { note: "", followers: "", following: "" };
    const state = { note: "", followers: null, following: null };
    const emit = () => {
        const text = [lines.note, lines.followers, lines.following].filter(Boolean).join("\n");
        try { opts.onProgress(text, JSON.parse(JSON.stringify(state))); } catch (e) { /* ignore */ }
    };
    const progress = (msg) => { lines.note = msg; state.note = msg; emit(); };
    const listProgress = (kind, msg, s) => { lines[kind] = msg; state[kind] = s; emit(); };
    const CANCELLED = "__cancelled__";
    const checkStop = () => { if (opts.shouldStop()) throw new Error(CANCELLED); };

    class HttpError extends Error {
        constructor(status, url) {
            super("HTTP " + status + " [" + pathOf(url) + "]");
            this.status = status;
        }
    }

    const startedAt = Date.now();
    const stats = { requests: 0, lists: {} };

    // One GET. `waits429` = list of pauses to sit out rate limits (empty = fail fast).
    const getJson = async (url, waits429) => {
        let rateLimitHits = 0, serverErrors = 0;
        for (;;) {
            stats.requests++;
            const res = await fetch(url, { credentials: "include", headers });
            if (res.ok) {
                try { return await res.json(); }
                catch (e) { throw new Error("Instagram sent a non-JSON page [" + pathOf(url) + "]. You may be logged out: reload instagram.com and log in."); }
            }
            if (res.status === 429 && rateLimitHits < (waits429 || []).length) {
                const wait = waits429[rateLimitHits++];
                progress("Instagram asked us to slow down. Waiting " + Math.round(wait / 1000) + "s before continuing...");
                await sleep(wait);
                continue;
            }
            if (res.status >= 500 && serverErrors < opts.serverErrorRetries) {
                serverErrors++;
                await sleep(jitter(2000));
                continue;
            }
            throw new HttpError(res.status, url);
        }
    };
    const tryJson = async (url, notes) => {
        try { return await getJson(url, []); } catch (e) { notes.push(e.message); return null; }
    };

    const username = String(inputtedUsername || "").trim().replace(/^@/, "").toLowerCase();
    if (!username) throw new Error("Please enter a username.");

    // ---- 1. username -> id (+ expected totals), cheapest route first ----
    progress("Looking up @" + username + "...");
    const notes = [];
    let userId = null, expected = {}, warnings = [];

    const cookieId = (/(?:^|;\s*)ds_user_id=(\d+)/.exec(opts.cookie || "") || [])[1];
    if (!cookieId) {
        throw new Error("You don't seem to be logged in to Instagram in this tab. Log in at instagram.com and try again.");
    }

    // a) your own account (by far the common case): 1 request gives username + totals
    const self = await tryJson("https://www.instagram.com/api/v1/users/" + cookieId + "/info/", notes);
    const su = self && self.user;
    if (su && String(su.username).toLowerCase() === username) {
        userId = cookieId;
        expected = { followers: su.follower_count, following: su.following_count };
    }

    // b) someone else's account (or (a) failed): profile info gives id + totals
    if (!userId) {
        const prof = await tryJson("https://www.instagram.com/api/v1/users/web_profile_info/?username=" + encodeURIComponent(username), notes);
        const p = prof && prof.data && prof.data.user;
        if (p && p.id) {
            userId = String(p.id);
            expected = {
                followers: p.edge_followed_by && p.edge_followed_by.count,
                following: p.edge_follow && p.edge_follow.count,
            };
        }
    }

    // c) both lookups failed but we know who's logged in: assume it's you, but only
    //    if (a) didn't positively say the logged-in account is someone else
    let confirmed = !!userId;
    if (!userId && !su) {
        userId = cookieId; // almost always you: the lookup was just rate-limited
        console.log("[Follower Checker] couldn't confirm @" + username + ", using the logged-in account:", notes);
    }

    if (!userId) {
        const rl = notes.some((n) => n.startsWith("HTTP 429"));
        throw new Error(rl
            ? "Instagram is rate-limiting you right now. Wait about 15 minutes, then try once."
            : "Couldn't find @" + username + ". Check the spelling. (" + notes.join(" | ") + ")");
    }

    // ---- 2. download a list, re-walking until all unique accounts are in ----
    // Your own following list can be requested in date-followed order, which doesn't
    // reshuffle between pages, so one pass is usually enough. (Instagram only allows
    // this sort on your own account; other lists use the default order.)
    const ownAccount = userId === cookieId;
    const hidden = {}, everyone = {};
    // Instagram's permanent account id: survives username changes
    const idOf = (u) => String(u.pk || u.pk_id || u.id || u.username);
    const fetchList = async (kind, label, want) => {
        const byName = new Map();
        let size = opts.pageSize;
        // Following: date order is a known option on your own account. Followers: not
        // documented, so it's tried and dropped automatically if Instagram refuses it.
        let sorted = ownAccount;
        const pageUrl = (maxId) =>
            "https://www.instagram.com/api/v1/friendships/" + userId + "/" + kind + "/?count=" + size +
            (sorted ? "&order=date_followed_latest" : "") +
            (maxId ? "&max_id=" + encodeURIComponent(maxId) : "");
        let pages = 0, passes = 0;
        const dupesByPass = [];
        let firstPassPages = 0, firstPassCount = 0;
        while (passes < opts.maxPasses) {
            passes++;
            const before = byName.size;
            let maxId = null, dupes = 0;
            do {
                let json;
                try {
                    checkStop();
                    // on HTTP 400, drop the optional extras one at a time and retry this page
                    for (;;) {
                        try { json = await getJson(pageUrl(maxId), opts.rateLimitWaitsMs); break; }
                        catch (e) {
                            if (e.status !== 400) throw e;
                            if (sorted) { sorted = false; continue; }
                            if (size !== opts.fallbackPageSize) { size = opts.fallbackPageSize; continue; }
                            throw e;
                        }
                    }
                } catch (e) {
                    if (e.status === 429) throw new Error("Instagram is rate-limiting you and didn't recover after a few minutes. Wait about 15 minutes, then try once.");
                    if (e.status === 401 || e.status === 403) throw new Error("Instagram refused to show the " + label + " list (" + e.message + "). If this is a private account, you need to follow it.");
                    throw e;
                }
                pages++;
                for (const u of json.users || []) {
                    if (byName.has(u.username)) dupes++;
                    else byName.set(u.username, u);
                }
                if (lines.note.startsWith("Instagram asked")) { lines.note = ""; state.note = ""; } // recovered
                listProgress(kind, label + ": " + byName.size + (typeof want === "number" ? " / " + want : "") + (passes > 1 ? " (pass " + passes + ")" : ""),
                    { n: byName.size, total: typeof want === "number" ? want : null, pass: passes, done: false });
                maxId = json.next_max_id || null;
                if (maxId) await sleep(jitter(opts.pageDelayMs));
            } while (maxId && pages < 2000);

            // A pass with no repeats means the order held still, so nothing was skipped
            // (a shift that hides one account always shows another twice). The profile
            // total can't be the only test: it includes deactivated accounts that are
            // never listed, so it may never be reached.
            if (passes === 1) { firstPassPages = pages; firstPassCount = byName.size; }
            const done = dupes === 0 || (typeof want === "number" && byName.size >= want);
            dupesByPass.push(dupes);
            if (done || byName.size === before) break; // complete, or a pass found nobody new
            await sleep(jitter(opts.pageDelayMs));
        }
        stats.lists[kind] = { unique: byName.size, pages, passes, pageSize: size, sorted, dupesByPass, perPage: Math.round(firstPassCount / Math.max(firstPassPages, 1)) };
        listProgress(kind, label + ": " + byName.size + (typeof want === "number" ? " / " + want : "") + " ✓ done",
            { n: byName.size, total: typeof want === "number" ? want : null, pass: passes, done: true });
        // short of the total AND still seeing repeats = order kept shifting; worth a warning.
        // short with no repeats = deactivated/hidden accounts Instagram counts but never lists.
        if (typeof want === "number" && byName.size < want && dupesByPass.at(-1) > 0) {
            warnings.push(label + ": found " + byName.size + " of " + want + " accounts. Instagram didn't return the rest, so a few people may be in the wrong list.");
        }
        // full, unfiltered list for history snapshots (so hiding verified accounts
        // never looks like people unfollowing): [id, username, full name]
        everyone[kind] = [...byName.values()].map((u) => [idOf(u), u.username, u.full_name || "", u.profile_pic_url || ""]);
        const list = [];
        hidden[kind] = 0;
        for (const u of byName.values()) {
            if (removeVerifiedAccounts && u.is_verified) { hidden[kind]++; continue; }
            list.push({ id: idOf(u), username: u.username, full_name: u.full_name || "", pic: u.profile_pic_url || "" });
        }
        return list;
    };

    // both lists at the same time: roughly halves the run time
    lines.note = "";
    const [followers, followings] = await Promise.all([
        fetchList("followers", "Followers", expected.followers),
        fetchList("following", "Following", expected.following),
    ]);

    // ---- 3. set differences, O(n + m) ----
    const followerSet = new Set(followers.map((u) => u.username));
    const followingSet = new Set(followings.map((u) => u.username));
    const dontFollowMeBack = followings.filter((u) => !followerSet.has(u.username));
    const iDontFollowBack = followers.filter((u) => !followingSet.has(u.username));

    stats.seconds = Math.round((Date.now() - startedAt) / 1000);
    console.log("[Follower Checker] stats", stats);
    const meta = {
        username,
        accountId: String(userId),
        ownAccount,
        confirmed,
        hiddenVerified: removeVerifiedAccounts ? hidden : null,
        finishedAt: Date.now(),
    };
    return { followers, followings, dontFollowMeBack, iDontFollowBack, warnings, stats, meta, everyone };
}

if (typeof module !== "undefined") module.exports = { fetchFollowData };
