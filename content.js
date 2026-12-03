// Popup logic: injects follow-data.js into the active instagram.com tab, runs it there
// (so requests carry the user's Instagram session cookies), and opens the results page.
document.getElementById("username-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const inputtedUsername = document.getElementById("username").value;
    const removeVerifiedAccounts = document.getElementById("verified-bool").checked;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    await chrome.storage.local.clear();

    const showResults = () => chrome.tabs.create({ url: chrome.runtime.getURL("results.html") });

    if (!tab || !tab.url || !/^https:\/\/www\.instagram\.com\//.test(tab.url)) {
        await chrome.storage.local.set({ error: "Open instagram.com (logged in) in this tab, then run the check again." });
        showResults();
        return;
    }

    try {
        // 1. load fetchFollowData into the tab's isolated world
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["follow-data.js"] });

        // 2. run it there; results are written to storage from inside the tab, so they
        //    survive even if this popup closes while the fetch is running
        await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: async (username, removeVerified) => {
                try {
                    console.log("[Follower Checker] started");
                    const data = await fetchFollowData(username, removeVerified);
                    await chrome.storage.local.set({
                        followers: JSON.stringify(data.followers),
                        followings: JSON.stringify(data.followings),
                        dontFollowMeBack: JSON.stringify(data.dontFollowMeBack),
                        iDontFollowBack: JSON.stringify(data.iDontFollowBack),
                        ...(data.warnings.length ? { error: data.warnings.join("\n") } : {}),
                    });
                    console.log("[Follower Checker] done");
                } catch (err) {
                    console.log("[Follower Checker] failed:", err);
                    await chrome.storage.local.set({ error: String((err && err.message) || err) });
                }
            },
            args: [inputtedUsername, removeVerifiedAccounts],
        });
    } catch (err) {
        await chrome.storage.local.set({ error: "Couldn't run in this tab: " + ((err && err.message) || err) });
    }
    showResults();
});
