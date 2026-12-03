// Results page: live progress while a check runs, then the four lists with search,
// copy and clickable rows. Data arrives through chrome.storage.local from run-job.js.

const LISTS = {
    dontFollowMeBack: { label: "Don't follow you back", empty: ["Everyone you follow follows you back.", "Nice."] },
    iDontFollowBack: { label: "You don't follow back", empty: ["You follow back everyone who follows you.", ""] },
    followers: { label: "Followers", empty: ["No followers found.", ""] },
    followings: { label: "Following", empty: ["You're not following anyone.", ""] },
};
const KEYS = ["status", "progressState", "error", "warnings", "stats", "meta",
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
            $("showing").textContent = query ? fmt(items.length) + " of " + fmt(all.length) : fmt(all.length) + " accounts";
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
        for (const key of Object.keys(LISTS)) data[key] = JSON.parse(d[key] || "[]");
        for (const key of Object.keys(LISTS)) $(key + "-count").textContent = fmt(data[key].length);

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

    chrome.storage.local.get(KEYS, render);
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === "local" && (changes.status || changes.progressState)) chrome.storage.local.get(KEYS, render);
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
        copy(Object.keys(LISTS).map((k) => LISTS[k].label + " (" + data[k].length + "):\n" + data[k].map((x) => "@" + x.username).join("\n")).join("\n\n"));
    });
});
