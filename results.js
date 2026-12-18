// Results page: live progress while a check runs, then the results of any tracked
// account (switch between them, delete them), with "since the last check" changes,
// search, copy, clickable rows and a chart.
//
// Data: run keys (status, progressState, error, currentAccount) from run-job.js, plus
// trackedAccounts and one "acct:<id>" entry per account ({ last, history }).

const MAIN_LISTS = ["dontFollowMeBack", "iDontFollowBack", "followers", "followings"];
const RUN_KEYS = ["status", "progressState", "error", "currentAccount"];
const fmt = (n) => Number(n).toLocaleString("en-GB");
const hue = (s) => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
const when = (t) => new Date(t).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
const ago = (t) => {
    const mins = Math.round((Date.now() - t) / 60000);
    if (mins < 60) return mins <= 1 ? "just now" : mins + " min ago";
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + "h ago";
    const days = Math.round(hrs / 24);
    return days === 1 ? "yesterday" : days + " days ago";
};

// list labels depend on whose account it is
const labelsFor = (acct, meId) => {
    const own = !acct || acct.id === meId; // no account yet: neutral "you" wording
    const who = own ? null : "@" + acct.username;
    return {
        dontFollowMeBack: { label: own ? "Don't follow you back" : "Don't follow " + who + " back", empty: [own ? "Everyone you follow follows you back." : "Everyone " + who + " follows follows them back.", ""] },
        iDontFollowBack: { label: own ? "You don't follow back" : who + " doesn't follow back", empty: [own ? "You follow back everyone who follows you." : who + " follows back all their followers.", ""] },
        followers: { label: "Followers", empty: ["No followers found.", ""] },
        followings: { label: "Following", empty: ["Not following anyone.", ""] },
        newFollowers: { label: "New followers", empty: ["No new followers since the last check.", ""] },
        lostFollowers: { label: own ? "Unfollowed you" : "Unfollowed " + who, empty: ["Nobody unfollowed since the last check.", ""] },
    };
};

document.addEventListener("DOMContentLoaded", () => {
    const $ = (id) => document.getElementById(id);
    const show = (id, text) => { const el = $(id); el.textContent = text || ""; el.hidden = !text; };

    let accounts = [];       // trackedAccounts (shown with "me" first)
    let meId = null;         // the account the user marked as theirs ("meAccount")
    const isMe = (acc) => !!acc && acc.id === meId;
    const ordered = (list) => list.slice().sort((a, b) => (isMe(b) - isMe(a)) || (b.lastChecked - a.lastChecked));
    let selected = null;     // { id, username, own, lastChecked }
    let data = null;         // { key: [{id, username, full_name}] } for the selected account
    let LISTS = labelsFor(null, null);
    let current = "dontFollowMeBack";
    let query = "";
    let mode = null;         // "running" | "results"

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

    // ---------- rows ----------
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
        // Profile picture on top of the coloured initial. Instagram's picture links
        // expire after a few days and may refuse to load here; either way the image
        // removes itself and the initial underneath shows instead.
        if (item.pic) {
            const img = document.createElement("img");
            img.alt = "";
            img.loading = "lazy";
            img.decoding = "async";
            img.referrerPolicy = "no-referrer";
            img.addEventListener("error", () => img.remove());
            img.src = item.pic;
            av.appendChild(img);
        }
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

    // ---------- account switcher ----------
    const renderAccountBar = () => {
        const bar = $("accountBar");
        bar.replaceChildren();
        bar.hidden = accounts.length === 0;
        if (!accounts.length) return;
        const label = document.createElement("span");
        label.className = "label";
        label.textContent = "Tracked:";
        bar.appendChild(label);
        for (const acc of accounts) {
            // a chip = [select button][remove button], side by side (buttons can't nest)
            const chip = document.createElement("div");
            chip.className = "acct" + (selected && selected.id === acc.id ? " active" : "");
            chip.dataset.account = acc.id;
            const main = document.createElement("button");
            main.type = "button";
            main.className = "acct-main";
            main.dataset.account = acc.id;
            main.title = "Last checked " + when(acc.lastChecked);
            const name = document.createElement("span");
            name.textContent = "@" + acc.username;
            main.appendChild(name);
            if (isMe(acc)) {
                const you = document.createElement("span");
                you.className = "you";
                you.textContent = "You";
                main.appendChild(you);
            }
            const w = document.createElement("span");
            w.className = "when";
            w.textContent = ago(acc.lastChecked);
            main.appendChild(w);
            main.addEventListener("click", () => showAccount(acc.id));
            const x = document.createElement("button");
            x.type = "button";
            x.className = "x";
            x.dataset.remove = acc.id;
            x.title = "Stop tracking @" + acc.username;
            x.setAttribute("aria-label", "Stop tracking @" + acc.username);
            x.textContent = "\u00d7";
            x.addEventListener("click", () => removeAccount(acc));
            chip.appendChild(main);
            chip.appendChild(x);
            bar.appendChild(chip);
        }
    };

    const removeAccount = async (acc) => {
        if (typeof confirm === "function" && !confirm("Stop tracking @" + acc.username + "? Its saved results and history will be deleted.")) return;
        accounts = accounts.filter((a) => a.id !== acc.id);
        await chrome.storage.local.remove(["acct:" + acc.id].concat(isMe(acc) ? ["meAccount"] : []));
        if (isMe(acc)) meId = null;
        await chrome.storage.local.set({ trackedAccounts: accounts });
        if (selected && selected.id === acc.id) {
            if (accounts.length) await showAccount(accounts[0].id);
            else { selected = null; data = null; $("resultsArea").hidden = true; $("accountLine").textContent = "Results"; $("meBtn").hidden = true; renderAccountBar(); show("errorBox", "No tracked accounts. Open instagram.com, click the extension and press Check followers."); show("statsLine", ""); }
        } else renderAccountBar();
    };

    // ---------- "this is me" ----------
    // The user decides which tracked account is theirs. We only suggest it when the
    // account is the one logged in to Instagram and nobody has been marked yet.
    const renderMeButton = (acc) => {
        const btn = $("meBtn");
        btn.classList.remove("suggest");
        if (isMe(acc)) { btn.textContent = "This is you \u00b7 undo"; btn.dataset.action = "unset"; }
        else if (!meId && acc.own) { btn.textContent = "Is this you? Mark as me"; btn.dataset.action = "set"; btn.classList.add("suggest"); }
        else { btn.textContent = "This is me"; btn.dataset.action = "set"; }
        btn.hidden = false;
    };
    $("meBtn").addEventListener("click", async () => {
        if (!selected) return;
        meId = $("meBtn").dataset.action === "set" ? selected.id : null;
        if (meId) await chrome.storage.local.set({ meAccount: meId });
        else await chrome.storage.local.remove(["meAccount"]);
        accounts = ordered(accounts);
        await showAccount(selected.id); // labels, badge and order all follow
    });

    // ---------- one account's results ----------
    const resetNotes = () => ["infoLine", "historyNote", "warnBox", "changesNote"].forEach((id) => show(id, ""));

    const showAccount = async (id) => {
        const acc = accounts.find((a) => a.id === id) || accounts[0];
        if (!acc) return;
        selected = acc;
        LISTS = labelsFor(acc, meId);
        const key = "acct:" + acc.id;
        const entry = (await chrome.storage.local.get([key]))[key] || {};
        const last = entry.last;
        renderAccountBar();
        resetNotes();
        query = "";
        $("search").value = "";
        if (!last) { $("resultsArea").hidden = true; return; }

        data = {};
        for (const k of MAIN_LISTS) data[k] = last[k] || [];
        for (const k of MAIN_LISTS) $(k + "-count").textContent = fmt(data[k].length);
        $("k-dontFollowMeBack").textContent = LISTS.dontFollowMeBack.label;
        $("k-iDontFollowBack").textContent = LISTS.iDontFollowBack.label;
        $("k-lostFollowers").textContent = LISTS.lostFollowers.label;

        const meta = last.meta || {};
        $("accountLine").textContent = (meta.confirmed === false ? "Your account" : "@" + acc.username) + " · checked " + when(meta.finishedAt || acc.lastChecked);
        if (meta.hiddenVerified) {
            const h = meta.hiddenVerified;
            if ((h.followers || 0) + (h.following || 0)) {
                show("infoLine", "Verified accounts hidden: " + fmt(h.following || 0) + (isMe(acc) ? " you follow, " : " they follow, ") + fmt(h.followers || 0) + " following " + (isMe(acc) ? "you." : "them."));
            }
        }
        if ((last.warnings || []).length) show("warnBox", last.warnings.join("\n"));
        if (last.stats) show("statsLine", "Took " + last.stats.seconds + "s · " + fmt(last.stats.requests) + " requests");
        $("clearHistoryBtn").textContent = isMe(acc) ? "Clear history" : "Clear @" + acc.username + "'s history";
        renderMeButton(acc);

        renderChanges(last.changes, acc);
        renderChart(entry.history);
        $("resultsArea").hidden = false;
        selectTab("dontFollowMeBack"); // that's what people come for
    };

    const renderChanges = (ch, acc) => {
        data.newFollowers = [];
        data.lostFollowers = [];
        $("changesBox").hidden = true;
        if (!ch) return;
        if (ch.skipped === "incomplete") {
            show("historyNote", "Instagram didn't return the full lists this time, so this check wasn't compared with the last one (that would show people who didn't really unfollow). Run it again later.");
            return;
        }
        if (ch.skipped) return;
        if (ch.baseline) {
            show("historyNote", "First check saved for @" + acc.username + ". Next time, you'll see exactly who followed and unfollowed since now.");
            return;
        }
        data.newFollowers = ch.newFollowers || [];
        data.lostFollowers = ch.lostFollowers || [];
        $("newFollowers-count").textContent = "+" + fmt(data.newFollowers.length);
        $("lostFollowers-count").textContent = (data.lostFollowers.length ? "−" : "") + fmt(data.lostFollowers.length);
        $("changesSince").textContent = when(ch.since) + " (" + ago(ch.since) + ")";
        const subj = isMe(acc) ? "you" : "@" + acc.username;
        const yours = [];
        if ((ch.youFollowed || []).length) yours.push(subj + " followed " + fmt(ch.youFollowed.length));
        if ((ch.youUnfollowed || []).length) yours.push(subj + " unfollowed " + fmt(ch.youUnfollowed.length));
        show("changesNote", yours.length ? "Also since then: " + yours.join(", ") + "." : "");
        $("changesBox").hidden = false;
    };

    // ---------- chart ----------
    const renderChart = (h) => {
        const pts = (h && h.points) || [];
        const box = $("chart");
        if (pts.length < 2) {
            box.innerHTML = "";
            show("chartHint", "The chart starts after the second check. Run a check every few days to see the trend.");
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
        const day = (t) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
        const dots = (k) => pts.map((p) => '<circle class="d-' + k + '" cx="' + X(p.t).toFixed(1) + '" cy="' + Y(p[k]).toFixed(1) + '" r="3"><title>' + day(p.t) + ": " + fmt(p[k]) + " " + k + "</title></circle>").join("");
        const ticks = [lo, Math.round((lo + hi) / 2), hi];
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
        if (!selected) return;
        if (typeof confirm === "function" && !confirm("Clear the follower history for @" + selected.username + "? The next check starts a new one.")) return;
        const key = "acct:" + selected.id;
        const entry = (await chrome.storage.local.get([key]))[key] || {};
        if (entry.last) entry.last.changes = null;
        entry.history = null;
        await chrome.storage.local.set({ [key]: entry });
        $("changesBox").hidden = true;
        show("historyNote", "History cleared. The next check starts a new one.");
        renderChart(null);
    });

    // ---------- "rate it" (shown once, after a couple of successful checks) ----------
    // Asks everyone the same way, nothing offered in return; gone for good after
    // "Rate it" or "Not now".
    const RATE_AFTER = 2;
    const storeUrl = () => "https://chromewebstore.google.com/detail/" + chrome.runtime.id + "/reviews";
    const maybeShowRate = async (status) => {
        const { checkCount = 0, ratePrompt } = await chrome.storage.local.get(["checkCount", "ratePrompt"]);
        $("rateBox").hidden = !(status === "done" && !ratePrompt && checkCount >= RATE_AFTER);
        $("rateBtn").href = storeUrl();
    };
    const closeRate = (why) => { $("rateBox").hidden = true; chrome.storage.local.set({ ratePrompt: why }); };
    $("rateBtn").addEventListener("click", () => closeRate("rated"));
    $("rateLaterBtn").addEventListener("click", () => closeRate("dismissed"));

    // ---------- copy ----------
    const toast = () => {
        $("copiedNotice").hidden = false;
        setTimeout(() => { $("copiedNotice").hidden = true; }, 1800);
    };
    const copy = (text) => navigator.clipboard.writeText(text).then(toast).catch((err) => console.error("Failed to copy:", err));
    $("copyBtn").addEventListener("click", () => copy(filtered(current).map((x) => "@" + x.username).join("\n")));
    $("copyAllBtn").addEventListener("click", () => {
        if (!data) return;
        const keys = MAIN_LISTS.concat($("changesBox").hidden ? [] : ["newFollowers", "lostFollowers"]);
        copy(keys.map((k) => LISTS[k].label + " (" + data[k].length + "):\n" + data[k].map((x) => "@" + x.username).join("\n")).join("\n\n"));
    });

    // ---------- page state ----------
    const refresh = async () => {
        const d = await chrome.storage.local.get(RUN_KEYS);
        if (d.status === "running") {
            mode = "running";
            $("progressBox").hidden = false;
            $("resultsArea").hidden = true;
            $("accountBar").hidden = true;
            const st = JSON.parse(d.progressState || "null") || {};
            $("progressTitle").textContent = st.followers || st.following ? "Fetching the lists…" : "Looking up the account…";
            renderBar("followers", st.followers);
            renderBar("following", st.following);
            show("progressNote", st.note);
            return;
        }
        const wasRunning = mode === "running";
        if (mode === "results" && !wasRunning) return; // already showing results
        mode = "results";
        $("progressBox").hidden = true;
        // this tab opens in the background; bring it forward once a run finishes
        if (wasRunning || d.status === "done" || d.status === "error") {
            try { chrome.tabs.getCurrent((t) => { if (t && !t.active) chrome.tabs.update(t.id, { active: true }); }); } catch (e) { /* not in a tab */ }
        }
        show("errorBox", d.status === "error" ? d.error : "");
        const st = await chrome.storage.local.get(["trackedAccounts", "meAccount"]);
        accounts = st.trackedAccounts || [];
        meId = accounts.some((a) => a.id === st.meAccount) ? st.meAccount : null;
        accounts = ordered(accounts);
        if (!accounts.length) {
            renderAccountBar();
            if (d.status !== "error") show("errorBox", "No results yet. Open instagram.com, click the extension and press Check followers.");
            return;
        }
        const pick = d.status === "done" && d.currentAccount ? d.currentAccount : (selected ? selected.id : accounts[0].id);
        await showAccount(pick);
        await maybeShowRate(d.status);
    };

    refresh();
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== "local") return;
        if (changes.status || changes.progressState) {
            if (changes.status && changes.status.newValue === "done") mode = "running"; // force a reload
            refresh();
        }
    });
});
