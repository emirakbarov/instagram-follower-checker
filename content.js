// Popup logic: queues a job in storage, injects the fetcher into the active
// instagram.com tab (so requests carry your Instagram session cookies), and opens the
// results page, which shows live progress until the job finishes.
document.getElementById("username-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = document.getElementById("run");
    if (button) button.disabled = true; // prevent double runs

    const username = document.getElementById("username").value;
    const removeVerified = document.getElementById("verified-bool").checked;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    // `background`: open the results tab behind the Instagram tab, so the Instagram tab
    // stays in front while it works (Chrome slows timers in background tabs), and the
    // popup stays open showing live progress. The results tab comes forward when done.
    const openResults = (background) => chrome.tabs.create({ url: chrome.runtime.getURL("results.html"), active: !background });

    // never start a second run on top of a live one: just show its progress
    const cur = await chrome.storage.local.get(["status", "heartbeat"]);
    if (cur.status === "running" && Date.now() - (cur.heartbeat || 0) < 5 * 60 * 1000) {
        openResults();
        return;
    }

    await chrome.storage.local.clear();

    if (!tab || !tab.url || !/^https:\/\/www\.instagram\.com\//.test(tab.url)) {
        await chrome.storage.local.set({ status: "error", error: "Open instagram.com (logged in) in the current tab, then click the extension again." });
        openResults();
        return;
    }

    await chrome.storage.local.set({ job: { username, removeVerified }, status: "running", progress: "Starting...", heartbeat: Date.now() });
    try {
        // follow-data.js defines fetchFollowData; run-job.js starts it and returns at once
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["follow-data.js", "run-job.js"] });
    } catch (err) {
        await chrome.storage.local.set({ status: "error", error: "Couldn't run in this tab: " + ((err && err.message) || err) });
        openResults();
        return;
    }
    openResults(true);
});
