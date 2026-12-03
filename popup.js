// UI-only popup logic: how-to panel, spinner, and the "check already running" view.
// A run counts as live if it reported progress within STALE_MS (it may be sitting out
// a rate-limit pause); after that we assume the Instagram tab was closed mid-run.
const STALE_MS = 5 * 60 * 1000;

document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById("username-form");
  const runningBox = document.getElementById("runningBox");

  form.addEventListener("submit", () => {
    document.getElementById("loadingSpinner").style.display = "block";
  });

  document.getElementById("howToLink").addEventListener("click", () => {
    document.querySelector('.howToContainer').style.display = "block";
  });
  document.getElementById("closeBtn").addEventListener("click", () => {
    document.querySelector('.howToContainer').style.display = "none";
  });

  document.getElementById("openResultsBtn").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("results.html") });
  });
  document.getElementById("startOverLink").addEventListener("click", async () => {
    await chrome.storage.local.clear();
    runningBox.style.display = "none";
    form.style.display = "block";
  });

  const update = () => chrome.storage.local.get(["status", "progress", "heartbeat"], (d) => {
    const live = d.status === "running" && Date.now() - (d.heartbeat || 0) < STALE_MS;
    form.style.display = live ? "none" : "block";
    runningBox.style.display = live ? "block" : "none";
    if (live) document.getElementById("runningText").textContent = "⏳ " + (d.progress || "A check is running...") + "\n\nYou can close this popup; it keeps running.";
  });
  update();
  chrome.storage.onChanged.addListener((changes, area) => { if (area === "local") update(); });
});

if (typeof module !== "undefined") module.exports = { STALE_MS };
