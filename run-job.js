// Injected into the instagram.com tab right after follow-data.js. Reads the job the
// popup queued in storage and runs it here, writing progress and results back to
// storage. Running it from the tab (not the popup) means it keeps going even after
// the popup closes, which it does as soon as the results tab opens.
(async () => {
    if (window.__followerCheckerRunning) return; // ignore double-clicks / re-injection
    window.__followerCheckerRunning = true;
    const set = (o) => chrome.storage.local.set(o);
    try {
        const { job } = await chrome.storage.local.get("job");
        if (!job) return;
        const data = await fetchFollowData(job.username, job.removeVerified, {
            onProgress: (msg) => set({ progress: msg, heartbeat: Date.now() }),
        });
        await set({
            followers: JSON.stringify(data.followers),
            followings: JSON.stringify(data.followings),
            dontFollowMeBack: JSON.stringify(data.dontFollowMeBack),
            iDontFollowBack: JSON.stringify(data.iDontFollowBack),
            warnings: JSON.stringify(data.warnings),
            stats: JSON.stringify(data.stats),
            status: "done",
        });
    } catch (err) {
        console.log("[Follower Checker] failed:", err);
        await set({ status: "error", error: String((err && err.message) || err) });
    } finally {
        window.__followerCheckerRunning = false;
    }
})();
