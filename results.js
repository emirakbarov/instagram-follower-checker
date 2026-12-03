// Results page: live progress while a check runs, then the four lists with search,
// copy and clickable rows. Data arrives through chrome.storage.local from run-job.js.

const LISTS = {
    dontFollowMeBack: { label: "Don't follow you back", empty: ["Everyone you follow follows you back.", "Nice."] },
    iDontFollowBack: { label: "You don't follow back", empty: ["You follow back everyone who follows you.", ""] },
    followers: { label: "Followers", empty: ["No followers found.", ""] },
    followings: { label: "Following", empty: ["You're not following anyone.", ""] },
    newFollowers: { label: "New followers", empty: ["No new followers since your last check.", ""] },
    lostFollowers: { label: "Unfollowed you", empty: ["Nobody unfollowed you since your last check.", "Nice."] },
};
const MAIN_LISTS = ["dontFollowMeBack", "iDontFollowBack", "followers", "followings"];
const KEYS = ["status", "progressState", "error", "warnings", "stats", "meta", "changes", "history",
    "followers", "followings", "dontFollowMeBack", "iDontFollowBack"];
const fmt = (n) => Number(n).toLocaleString("en-GB");

// a stable colour per username, so avatars are easy to tell apart
const hue = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };

document.addEventListener("DOMContentLoaded", () => {
    const $ = (id) => document.getElementById(id);
    const show = (id, text) => { const el = $(id); el.textContent = text || ""; el.hidden = !text; };

    let data = null;          // { key: [{username, full_name}] }
    let current = "dontFollowMeBack";
    let query = "";
    let finished = false;

    // ---------- theme ----------
    const applyTheme = (dark) => document.documentElement.classList.toggle("dark", dark);
    chrome.storage.local.get(["darkMode"], (p) => {
        const prefersDark = typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
        applyTheme(typeof p.darkMode === "boolean" ? p.darkMode : !!prefersDark);
    });
    $("darkToggle").addEventListener("click", () => {
        const dark = !document.documentElement.classList.contains("dark");
        applyTheme(dark);
        chrome.storage.local.set({ darkMode: dark });
    });

    // ---------- progress ----------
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

    // ---------- list rendering ----------
    const makeRow = (item) => {
        const li = document.createElement("li");
        li.dataset.username = item.username;
        const a = document.createElement("a");
        a.className = "row";
        a.href = "https://www.instagram.com/" + encodeURIComponent(item.username) + "/";
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.title = "Open @" + item.username + " on Instagram";

        const av = document.createElement("span");
        av.className = "avatar";
        av.style.background = "hsl(" + hue(item.username) + " 55% 52%)";
        av.textContent = (item.username || "?").replace(/[^a-z0-9]/gi, "").charAt(0) || "?";

        const who = document.createElement("span");
        who.className = "who";
        const u = document.createElement("span");
        u.className = "u";
        u.textContent = "@" + item.username;
        who.appendChild(u);
        if (item.full_name) {
            const n = document.createElement("span");
            n.className = "n";
            n.textContent = item.full_name;
            who.appendChild(n);
        }

        const open = document.createElement("span");
        open.className = "open";
        open.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7M8 7h9v9"/></svg>';

        a.appendChild(av);
        a.appendChild(who);
        a.appendChild(open);
        li.appendChild(a);
        return li;
    };

    const filtered = (key) => {
        const items = (data && data[key]) || [];
        if (!query) return items;
        return items.filter((x) => x.username.toLowerCase().includes(query) || (x.full_name || "").toLowerCase().includes(query));
    };

    const renderList = (key) => {
        const ul = $(key + "-list");
        ul.replaceChildren();
        const all = (data && data[key]) || [];
        const items = filtered(key);
        if (!items.length) {
            const li = document.createElement("li");
            li.className = "empty";
            const b = document.createElement("b");
            b.textContent = query ? "No matches for “" + query + "”" : LISTS[key].empty[0];
            li.appendChild(b);
            if (!query && LISTS[key].empty[1]) li.appendChild(document.createTextNode(LISTS[key].empty[1]));
            ul.appendChild(li);
        } else {
            for (const item of items) ul.appendChild(makeRow(item));
        }
        if (key === current) {
            $("listTitle").textContent = LISTS[key].label;
            $("showing").textContent = query ? fmt(items.length) + " of " + fmt(all.length) : fmt(all.length) + (all.length === 1 ? " account" : " accounts");
        }
    };

    const selectTab = (key) => {
        current = key;
        document.querySelectorAll(".tab-button").forEach((b) => b.classList.toggle("active", b.dataset.tab === key));
        document.querySelectorAll(".tab-content").forEach((c) => c.classList.toggle("active", c.id === key));
        renderList(key);
    };
    document.querySelectorAll(".tab-button").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab)));
    $("search").addEventListener("input", (e) => { query = e.target.value.trim().toLowerCase().replace(/^@/, ""); renderList(current); });

    // ---------- main render ----------
    const render = (d) => {
        if (finished) return;
        if (d.status === "running") {
            $("progressBox").hidden = false;
            const st = JSON.parse(d.progressState || "null") || {};
            $("progressTitle").textContent = st.followers || st.following ? "Fetching your lists…" : "Looking up your account…";
            renderBar("followers", st.followers);
            renderBar("following", st.following);
            show("progressNote", st.note);
            return;
        }
        finished = true;
        $("progressBox").hidden = true;
        // this tab opens in the background; bring it forward once the run is done
        try { chrome.tabs.getCurrent((t) => { if (t && !t.active) chrome.tabs.update(t.id, { active: true }); }); } catch (e) { /* not in a tab */ }

        if (!d.status || d.status === "cancelled") {
            show("errorBox", "No results yet. Open instagram.com, click the extension and press Check followers.");
            return;
        }
        if (d.error) show("errorBox", d.error);
        const warnings = JSON.parse(d.warnings || "[]");
        if (warnings.length) show("warnBox", warnings.join("\n"));
        if (d.status !== "done") return;

        data = {};
        for (const key of MAIN_LISTS) data[key] = JSON.parse(d[key] || "[]");
        for (const key of MAIN_LISTS) $(key + "-count").textContent = fmt(data[key].length);
        renderChanges(JSON.parse(d.changes || "null"));
        renderChart(d.history);

        const meta = JSON.parse(d.meta || "null");
        if (meta) {
            const when = new Date(meta.finishedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
            $("accountLine").textContent = (meta.confirmed ? "@" + meta.username : "Your account") + " · checked " + when;
            const info = [];
            if (meta.hiddenVerified) {
                const h = (meta.hiddenVerified.followers || 0) + (meta.hiddenVerified.following || 0);
                if (h) info.push("Verified accounts hidden: " + fmt(meta.hiddenVerified.following || 0) + " you follow, " + fmt(meta.hiddenVerified.followers || 0) + " following you.");
            }
            show("infoLine", info.join(" "));
        }

        const stats = JSON.parse(d.stats || "null");
        if (stats) show("statsLine", "Took " + stats.seconds + "s · " + fmt(stats.requests) + " requests");

        $("resultsArea").hidden = false;
        selectTab(current);
    };


    // ---------- since your last check ----------
    const ago = (t) => {
        const mins = Math.round((Date.now() - t) / 60000);
        if (mins < 60) return mins <= 1 ? "a minute ago" : mins + " minutes ago";
        const hrs = Math.round(mins / 60);
        if (hrs < 24) return hrs === 1 ? "an hour ago" : hrs + " hours ago";
        const days = Math.round(hrs / 24);
        return days === 1 ? "yesterday" : days + " days ago";
    };
    const renderChanges = (ch) => {
        data.newFollowers = [];
        data.lostFollowers = [];
        if (!ch) return;
        if (ch.skipped === "incomplete") {
            show("historyNote", "Instagram didn't return your full lists this time, so this check wasn't compared with the last one (that would show people who didn't really unfollow). Run it again later.");
            return;
        }
        if (ch.skipped) return; // someone else's account: history is only kept for yours
        if (ch.baseline) {
            show("historyNote", "First check saved. Next time, you'll see exactly who followed and unfollowed you since now.");
            return;
        }
        data.newFollowers = ch.newFollowers || [];
        data.lostFollowers = ch.lostFollowers || [];
        $("newFollowers-count").textContent = "+" + fmt(data.newFollowers.length);
        $("lostFollowers-count").textContent = (data.lostFollowers.length ? "\u2212" : "") + fmt(data.lostFollowers.length);
        const since = new Date(ch.since);
        $("changesSince").textContent = since.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) + " (" + ago(ch.since) + ")";
        const yours = [];
        if ((ch.youFollowed || []).length) yours.push("you followed " + fmt(ch.youFollowed.length));
        if ((ch.youUnfollowed || []).length) yours.push("you unfollowed " + fmt(ch.youUnfollowed.length));
        show("changesNote", yours.length ? "Also since then: " + yours.join(", ") + "." : "");
        $("changesBox").hidden = false;
        // land on the most interesting list
        if (data.lostFollowers.length) current = "lostFollowers";
        else if (data.newFollowers.length) current = "newFollowers";
    };

    // ---------- chart ----------
    const renderChart = (h) => {
        const pts = (h && h.points) || [];
        const box = $("chart");
        if (pts.length < 2) {
            box.innerHTML = "";
            show("chartHint", "Your chart starts after your second check. Run a check every few days to see the trend.");
            return;
        }
        show("chartHint", "");
        const W = 820, H = 220, L = 48, R = 16, T = 12, B = 28;
        const vals = pts.flatMap((p) => [p.followers, p.following]);
        let lo = Math.min(...vals), hi = Math.max(...vals);
        const pad = Math.max(5, Math.round((hi - lo) * 0.15));
        lo = Math.max(0, lo - pad); hi = hi + pad;
        const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
        const X = (t) => L + ((t - t0) / Math.max(1, t1 - t0)) * (W - L - R);
        const Y = (v) => T + (1 - (v - lo) / Math.max(1, hi - lo)) * (H - T - B);
        const line = (k) => pts.map((p, i) => (i ? "L" : "M") + X(p.t).toFixed(1) + " " + Y(p[k]).toFixed(1)).join(" ");
        const dots = (k) => pts.map((p) => '<circle class="d-' + k + '" cx="' + X(p.t).toFixed(1) + '" cy="' + Y(p[k]).toFixed(1) + '" r="3"><title>' +
            new Date(p.t).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + ": " + fmt(p[k]) + " " + k + "</title></circle>").join("");
        const ticks = [lo, Math.round((lo + hi) / 2), hi];
        const day = (t) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
        box.innerHTML = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Followers and following over time">' +
            ticks.map((v) => '<line class="grid" x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v) + '" y2="' + Y(v) + '"/>' +
                '<text class="axis" x="' + (L - 8) + '" y="' + (Y(v) + 4) + '" text-anchor="end">' + fmt(v) + "</text>").join("") +
            '<text class="axis" x="' + L + '" y="' + (H - 8) + '">' + day(t0) + "</text>" +
            '<text class="axis" x="' + (W - R) + '" y="' + (H - 8) + '" text-anchor="end">' + day(t1) + "</text>" +
            '<path class="l-followers" d="' + line("followers") + '" fill="none" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>' +
            '<path class="l-following" d="' + line("following") + '" fill="none" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>' +
            dots("followers") + dots("following") + "</svg>";
    };

    $("clearHistoryBtn").addEventListener("click", async () => {
        if (typeof confirm === "function" && !confirm("Clear your follower history? Your next check will start a new history.")) return;
        await chrome.storage.local.remove(["history"]);
        $("changesBox").hidden = true;
        show("historyNote", "History cleared. Your next check starts a new one.");
        renderChart(null);
    });

    // ---------- copy ----------
    const toast = () => {
        $("copiedNotice").hidden = false;
        setTimeout(() => { $("copiedNotice").hidden = true; }, 1800);
    };
    const copy = (text) => navigator.clipboard.writeText(text).then(toast).catch((err) => console.error("Failed to copy:", err));
    $("copyBtn").addEventListener("click", () => copy(filtered(current).map((x) => "@" + x.username).join("\n")));
    $("copyAllBtn").addEventListener("click", () => {
        if (!data) return;
        copy(Object.keys(LISTS).filter((k) => data[k] && (MAIN_LISTS.includes(k) || !$("changesBox").hidden)).map((k) => LISTS[k].label + " (" + data[k].length + "):\n" + data[k].map((x) => "@" + x.username).join("\n")).join("\n\n"));
    });
    // ---------- start (last, so every helper above is defined) ----------
    chrome.storage.local.get(KEYS, render);
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && (changes.status || changes.progressState)) chrome.storage.local.get(KEYS, render);
    });
});
