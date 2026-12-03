// Injected into the instagram.com tab right after follow-data.js. Reads the job the
// popup queued in storage, runs it here and writes progress and results back to
// storage. Running from the tab (not the popup) means it survives the popup closing.
//
// Each job has an id. Re-injecting the same job is ignored; a newer job, or the user
// pressing Cancel, makes an older run stop at its next page and discard its output.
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
        const data = await fetchFollowData(job.username, job.removeVerified, {
            onProgress: (text, state) => set({ progress: text, progressState: JSON.stringify(state), heartbeat: Date.now() }),
            shouldStop: stale,
        });
        await set({
            followers: JSON.stringify(data.followers),
            followings: JSON.stringify(data.followings),
            dontFollowMeBack: JSON.stringify(data.dontFollowMeBack),
            iDontFollowBack: JSON.stringify(data.iDontFollowBack),
            warnings: JSON.stringify(data.warnings),
            stats: JSON.stringify(data.stats),
            meta: JSON.stringify(data.meta),
            status: "done",
        });
    } catch (err) {
        if (stale()) return; // cancelled or superseded: leave storage to the newer state
        console.log("[Follower Checker] failed:", err);
        await set({ status: "error", error: String((err && err.message) || err) });
    }
})();
