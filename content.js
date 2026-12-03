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

    await chrome.storage.local.clear();
    const openResults = () => chrome.tabs.create({ url: chrome.runtime.getURL("results.html") });

    if (!tab || !tab.url || !/^https:\/\/www\.instagram\.com\//.test(tab.url)) {
        await chrome.storage.local.set({ status: "error", error: "Open instagram.com (logged in) in the current tab, then click the extension again." });
        openResults();
        return;
    }

    await chrome.storage.local.set({ job: { username, removeVerified }, status: "running", progress: "Starting..." });
    try {
        // follow-data.js defines fetchFollowData; run-job.js starts it and returns at once
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["follow-data.js", "run-job.js"] });
    } catch (err) {
        await chrome.storage.local.set({ status: "error", error: "Couldn't run in this tab: " + ((err && err.message) || err) });
    }
    openResults();
});
