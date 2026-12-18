// Popup: start a check, show live progress, cancel, or jump to the last results.
// The check itself runs inside the Instagram tab (follow-data.js + run-job.js), so
// closing this popup never stops it.

const STALE_MS = 5 * 60 * 1000; // no progress for this long = the run was abandoned
// per-run keys (older versions also stored the lists here; removing them cleans up)
const RUN_KEYS = ["job", "status", "progress", "progressState", "heartbeat", "error", "warnings",
    "stats", "meta", "changes", "currentAccount", "followers", "followings", "dontFollowMeBack", "iDontFollowBack"];
const PREF_KEYS = ["lastUsername", "hideVerified", "darkMode"];
const isInstagram = (url) => /^https:\/\/www\.instagram\.com\//.test(url || "");
const fmt = (n) => Number(n).toLocaleString("en-GB");

document.addEventListener("DOMContentLoaded", async () => {
    const $ = (id) => document.getElementById(id);
    const views = ["notInstagram", "username-form", "runningBox", "doneBox"];
    const showView = (id) => views.forEach((v) => { $(v).hidden = v !== id; });
    const resultsUrl = chrome.runtime.getURL("results.html");

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const onInstagram = !!tab && isInstagram(tab.url);
    let wantNewCheck = false;

    const prefs = await chrome.storage.local.get(PREF_KEYS);
    const dark = typeof prefs.darkMode === "boolean" ? prefs.darkMode
        : !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("dark", dark);
    if (prefs.lastUsername) $("username").value = prefs.lastUsername;
    $("verified-bool").checked = !!prefs.hideVerified;

    // quick-pick chips for tracked accounts
    const { trackedAccounts = [], meAccount } = await chrome.storage.local.get(["trackedAccounts", "meAccount"]);
    trackedAccounts.sort((a, b) => ((b.id === meAccount) - (a.id === meAccount)) || (b.lastChecked - a.lastChecked));
    const chips = $("trackedChips");
    const markChips = () => Array.from(chips.children).forEach((c) =>
        c.classList.toggle("on", c.dataset.username === $("username").value.trim().toLowerCase()));
    for (const acc of trackedAccounts) {
        const c = document.createElement("button");
        c.type = "button";
        c.dataset.username = acc.username;
        c.textContent = "@" + acc.username + (acc.id === meAccount ? " (you)" : "");
        c.addEventListener("click", () => { $("username").value = acc.username; markChips(); });
        chips.appendChild(c);
    }
    chips.hidden = trackedAccounts.length === 0;

    const isLive = (d) => d.status === "running" && Date.now() - (d.heartbeat || 0) < STALE_MS;

    const renderBar = (kind, s) => {
        const bar = $("p-" + kind + "-bar"), value = $("p-" + kind + "-value");
        bar.classList.toggle("done", !!(s && s.done));
        if (!s) { bar.classList.add("indeterminate"); value.textContent = "Waiting…"; return; }
        if (s.total) {
            bar.classList.remove("indeterminate");
            bar.firstElementChild.style.width = (s.done ? 100 : Math.min(99, (100 * s.n) / s.total)) + "%";
            value.textContent = fmt(s.n) + " / " + fmt(s.total) + (s.done ? " ✓" : "");
        } else {
            bar.classList.toggle("indeterminate", !s.done);
            if (s.done) bar.firstElementChild.style.width = "100%";
            value.textContent = fmt(s.n) + (s.done ? " ✓" : "");
        }
    };

    const update = async () => {
        const d = await chrome.storage.local.get(["status", "heartbeat", "progressState", "meta"]);
        if (isLive(d)) {
            showView("runningBox");
            const st = JSON.parse(d.progressState || "null") || {};
            $("runningTitle").textContent = st.followers || st.following ? "Fetching your lists…" : "Looking up your account…";
            renderBar("followers", st.followers);
            renderBar("following", st.following);
            $("runningNote").hidden = !st.note;
            $("runningNote").textContent = st.note || "";
            return;
        }
        if (d.status === "done" && !wantNewCheck) {
            const meta = JSON.parse(d.meta || "null");
            $("doneTitle").textContent = meta
                ? "Last check: @" + meta.username + ", " + new Date(meta.finishedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
                : "Last check finished";
            showView("doneBox");
            return;
        }
        showView(onInstagram ? "username-form" : "notInstagram");
        resetButton();
    };

    const resetButton = () => {
        $("run").disabled = false;
        $("loadingSpinner").hidden = true;
        $("runLabel").textContent = "Check followers";
    };

    $("username").addEventListener("input", (e) => { e.target.value = e.target.value.replace(/^@+/, "").trim(); markChips(); });

    $("username-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        $("run").disabled = true;
        $("loadingSpinner").hidden = false;
        $("runLabel").textContent = "Starting…";

        const username = $("username").value.trim().replace(/^@/, "");
        const removeVerified = $("verified-bool").checked;
        await chrome.storage.local.set({ lastUsername: username, hideVerified: removeVerified });

        // never start a second run on top of a live one
        const cur = await chrome.storage.local.get(["status", "heartbeat"]);
        if (isLive(cur)) { update(); return; }

        await chrome.storage.local.remove(RUN_KEYS);
        const job = { id: Date.now() + "-" + Math.random().toString(36).slice(2), username, removeVerified };
        await chrome.storage.local.set({ job, status: "running", heartbeat: Date.now() });
        wantNewCheck = false;
        try {
            // follow-data.js + history.js define helpers; run-job.js starts the check and returns at once
            await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["follow-data.js", "history.js", "run-job.js"] });
        } catch (err) {
            await chrome.storage.local.set({ status: "error", error: "Couldn't run in this tab: " + ((err && err.message) || err) });
            chrome.tabs.create({ url: resultsUrl });
            return;
        }
        // open results behind the Instagram tab so it stays in front (Chrome slows
        // background tabs); the results tab brings itself forward when the run is done
        chrome.tabs.create({ url: resultsUrl, active: false });
        update();
    });

    $("cancelBtn").addEventListener("click", async () => {
        await chrome.storage.local.set({ status: "cancelled" }); // the running job sees this and stops
        await chrome.storage.local.remove(RUN_KEYS);
        update();
    });
    $("openResultsBtn").addEventListener("click", () => chrome.tabs.create({ url: resultsUrl }));
    $("viewLastBtn").addEventListener("click", () => chrome.tabs.create({ url: resultsUrl }));
    $("newCheckBtn").addEventListener("click", () => { wantNewCheck = true; update(); });
    $("openInstagramBtn").addEventListener("click", () => chrome.tabs.create({ url: "https://www.instagram.com/" }));

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && (changes.status || changes.progressState || changes.heartbeat)) update();
    });
    update();
});

if (typeof module !== "undefined") module.exports = { STALE_MS, RUN_KEYS };
