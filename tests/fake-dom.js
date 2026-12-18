// A tiny DOM good enough to run popup.js / results.js in Node. Elements come from the
// real HTML file, and getElementById throws on an unknown id, so a script that
// references markup that doesn't exist fails the tests.
const fs = require("node:fs");
const path = require("node:path");

class ClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    add(...c) { c.forEach((x) => this.set.add(x)); }
    remove(...c) { c.forEach((x) => this.set.delete(x)); }
    contains(c) { return this.set.has(c); }
    toggle(c, force) {
        const on = force === undefined ? !this.set.has(c) : !!force;
        if (on) this.set.add(c); else this.set.delete(c);
        return on;
    }
}

class El {
    constructor(tag, attrs = {}) {
        this.tagName = tag.toUpperCase();
        this.id = attrs.id || "";
        this.classList = new ClassList(this);
        (attrs.class || "").split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
        this.dataset = {};
        if (attrs["data-tab"]) this.dataset.tab = attrs["data-tab"];
        this.hidden = "hidden" in attrs;
        this.style = {};
        this.children = [];
        this.listeners = {};
        this._text = "";
        this.value = "";
        this.checked = false;
        this.disabled = false;
    }
    get className() { return [...this.classList.set].join(" "); }
    set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    set textContent(v) { this._text = String(v); this.children = []; }
    set innerHTML(v) { this._html = v; this.children = []; }
    get firstElementChild() { if (!this.children.length) this.children.push(new El("span")); return this.children[0]; }
    appendChild(c) { this.children.push(c); c.parent = this; return c; }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); this.parent = null; }
    setAttribute(k, v) { (this.attrs = this.attrs || {})[k] = String(v); }
    replaceChildren() { this.children = []; this._text = ""; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    async dispatch(t, ev) { for (const fn of this.listeners[t] || []) await fn(Object.assign({ preventDefault() {}, target: this }, ev)); }
}

function loadDocument(htmlFile) {
    const html = fs.readFileSync(path.join(__dirname, "..", htmlFile), "utf8");
    const byId = {}, all = [];
    const re = /<([a-zA-Z][\w-]*)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>/g;
    let m;
    while ((m = re.exec(html))) {
        const attrs = {};
        for (const a of m[2].matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] === undefined ? "" : a[2];
        const el = new El(m[1], attrs);
        all.push(el);
        if (attrs.id) byId[attrs.id] = el;
    }
    const docListeners = {};
    const documentElement = new El("html");
    return {
        els: byId,
        documentElement,
        getElementById(id) {
            if (!byId[id]) throw new Error("#" + id + " is referenced by the script but missing from " + htmlFile);
            return byId[id];
        },
        querySelectorAll(sel) {
            if (!sel.startsWith(".")) throw new Error("fake DOM only supports class selectors: " + sel);
            return all.filter((e) => e.classList.contains(sel.slice(1)));
        },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
        createElement: (tag) => new El(tag),
        createTextNode: (t) => { const e = new El("#text"); e._text = String(t); return e; },
        addEventListener: (t, fn) => { docListeners[t] = fn; },
        fire: (t) => docListeners[t] && docListeners[t](),
    };
}

module.exports = { loadDocument, El };
