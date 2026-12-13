// Injected into the instagram.com tab right after follow-data.js and history.js.
// Reads the job the popup queued in storage, runs it here and saves the results.
// Running from the tab (not the popup) means it survives the popup closing.
//
// Each job has an id. Re-injecting the same job is ignored; a newer job, or the user
// pressing Cancel, makes an older run stop at its next page and discard its output.
//
// Storage written:
//   trackedAccounts: [{ id, username, own, lastChecked }]  (your account first)
//   "acct:<id>":     { last: { lists, meta, stats, warnings, changes }, history }
//   run keys:        status, progress, error, currentAccount, meta, stats
(async () => {
    const { job } = await chrome.storage.local.get("job");
    if (!job || window.__followerCheckerJob === job.id) return;
    window.__followerCheckerJob = job.id;

    let cancelled = false;
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && changes.status && changes.status.newValue === "cancelled") cancelled = true;
    });
    const stale = () => cancelled || window.__followerCheckerJob !== job.id;
    const set = (o) => (stale() ? Promise.resolve() : chrome.storage.local.set(o));

    try {
        const { selfAccount } = await chrome.storage.local.get("selfAccount");
        const data = await fetchFollowData(job.username, job.removeVerified, {
            knownSelf: selfAccount || null,
            onProgress: (text, state) => set({ progress: text, progressState: JSON.stringify(state), heartbeat: Date.now() }),
            shouldStop: stale,
        });
        if (stale()) return;
        const meta = data.meta, id = meta.accountId, key = "acct:" + id;
        if (meta.selfAccount) await chrome.storage.local.set({ selfAccount: meta.selfAccount });
        const store = await chrome.storage.local.get([key, "trackedAccounts", "history"]);
        const saved = store[key] || {};
        let history = saved.history || null;
        // one-off: adopt history saved by the single-account test build
        if (!history && store.history && store.history.accountId === id) history = store.history;

        // An incomplete download would look like people unfollowing, so those checks
        // aren't compared or saved into the history.
        let changes;
        if (data.warnings.length) changes = { skipped: "incomplete" };
        else {
            const r = recordCheck(history, {
                accountId: id, username: meta.username, t: meta.finishedAt,
                followers: data.everyone.followers, following: data.everyone.following,
            });
            history = r.history;
            changes = r.changes;
        }

        const last = {
            followers: data.followers, followings: data.followings,
            dontFollowMeBack: data.dontFollowMeBack, iDontFollowBack: data.iDontFollowBack,
            warnings: data.warnings, stats: data.stats, meta, changes,
        };
        const tracked = (store.trackedAccounts || []).filter((a) => a.id !== id);
        tracked.push({ id, username: meta.username, own: !!meta.ownAccount, lastChecked: meta.finishedAt });
        tracked.sort((a, b) => (b.own - a.own) || (b.lastChecked - a.lastChecked));

        // count successful checks (drives the one-time "rate it" prompt)
        const { checkCount = 0 } = await chrome.storage.local.get("checkCount");
        await set({ [key]: { last, history }, trackedAccounts: tracked, checkCount: checkCount + 1 });
        if (store.history) await chrome.storage.local.remove("history");
        await set({
            currentAccount: id,
            meta: JSON.stringify(meta),
            stats: JSON.stringify(data.stats),
            status: "done",
        });
    } catch (err) {
        if (stale()) return; // cancelled or superseded: leave storage to the newer state
        console.log("[Follower Checker] failed:", err);
        await set({ status: "error", error: String((err && err.message) || err) });
    }
})();
