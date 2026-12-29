/**
 * Validation harness for the destiny.gg session-cookie bridge.
 *
 * Loads the real extension modules in a vm sandbox with stubbed chrome.*
 * APIs and asserts the behavioral contract that makes posting work inside
 * the dgg tab's cross-site iframe:
 *
 *   - a Lax/unspecified destiny.gg cookie is rewritten to SameSite=None
 *     with Secure, preserving name, value, domain scope (host-only vs
 *     domain), path, httpOnly and expiry
 *   - non-Secure cookies are left alone (Chrome rejects SameSite=None
 *     without Secure, so pretending otherwise would fabricate state)
 *   - a copy is written into the jar the frame actually reads, without ever
 *     promoting a host-only cookie to a domain cookie
 *   - httpOnly cookie values never leave the service worker; the payload the
 *     frame's own document writes carries non-httpOnly cookies only
 *   - diagnostics report booleans and counts only
 *   - an already-prepared chat is never reloaded, a reload happens at most
 *     once, and our own writes never schedule another sync
 *
 * Run: node tests/layout-scoping.test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const SESSION_SRC = path.join(ROOT, "shared", "dgg-session.js");
const BACKGROUND_SRC = path.join(ROOT, "background.js");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log("  ok  " + name);
  } else {
    failures++;
    console.error(
      "  FAIL " + name + (detail === undefined ? "" : "  -> " + JSON.stringify(detail))
    );
  }
}
function section(title) {
  console.log("\n" + title);
}

// ── Controllable timer stubs (the harness keeps its own real timers) ──
let timers = [];
function pendingTimers() {
  return timers.filter(Boolean).length;
}
function flushTimers() {
  const due = timers.filter(Boolean);
  timers = [];
  due.forEach((t) => t.fn());
}

// ── In-memory chrome.cookies implementation ───────────────────────────
function stripDot(d) {
  return String(d || "").replace(/^\./, "").toLowerCase();
}
function domainMatches(cookieDomain, filterDomain) {
  const cd = stripDot(cookieDomain);
  const fd = stripDot(filterDomain);
  return cd === fd || cd.slice(-(fd.length + 1)) === "." + fd;
}
function cloneCookie(c) {
  const out = Object.assign({}, c);
  if (c.partitionKey) out.partitionKey = Object.assign({}, c.partitionKey);
  return out;
}

function createChromeStub() {
  const jars = { "": [] }; // "" = unpartitioned jar
  const changeListeners = [];
  const report = { sets: [], removals: [], toTabs: [] };
  const runtime = {
    lastError: null,
    getManifest: () => ({ version: MANIFEST.version || "0.0.0" }),
    onInstalled: { listeners: [], addListener(fn) { this.listeners.push(fn); } },
    onStartup: { listeners: [], addListener(fn) { this.listeners.push(fn); } },
    onMessage: { listeners: [], addListener(fn) { this.listeners.push(fn); } },
  };
  const logLines = [];
  const consoleStub = {
    log: (...a) => logLines.push(a.join(" ")),
    error: (...a) => logLines.push(a.join(" ")),
    warn: (...a) => logLines.push(a.join(" ")),
  };

  function jarFor(partitionKey) {
    const key = partitionKey && partitionKey.topLevelSite
      ? String(partitionKey.topLevelSite)
      : "";
    if (!jars[key]) jars[key] = [];
    return jars[key];
  }

  function fireChange(removed, cookie, cause) {
    const change = { removed: removed, cause: cause, cookie: cloneCookie(cookie) };
    changeListeners.forEach((fn) => fn(change));
  }

  function identity(c) {
    return [
      c.name,
      stripDot(c.domain),
      c.hostOnly === true ? "host" : "domain",
      c.path || "/",
    ].join("|");
  }

  const cookies = {
    getAll(details, cb) {
      details = details || {};
      const list = (jars[details.partitionKey && details.partitionKey.topLevelSite
        ? details.partitionKey.topLevelSite
        : ""] || []).filter((c) => {
        if (details.domain && !domainMatches(c.domain, details.domain)) return false;
        if (details.name && c.name !== details.name) return false;
        return true;
      });
      cb(list.map(cloneCookie));
    },
    set(details, cb) {
      const url = new URL(details.url);
      const domain = details.domain ? details.domain : url.hostname;
      const partitionKey = details.partitionKey && details.partitionKey.topLevelSite
        ? { topLevelSite: details.partitionKey.topLevelSite }
        : null;
      const jar = jarFor(partitionKey);
      const next = {
        name: details.name || "",
        value: typeof details.value === "string" ? details.value : "",
        domain: domain,
        hostOnly: !details.domain,
        path: details.path || "/",
        secure: details.secure === true,
        httpOnly: details.httpOnly === true,
        sameSite: details.sameSite || "unspecified",
        session: typeof details.expirationDate !== "number",
        storeId: "0",
      };
      if (typeof details.expirationDate === "number") next.expirationDate = details.expirationDate;
      if (partitionKey) next.partitionKey = partitionKey;

      const idx = jar.findIndex((c) => identity(c) === identity(next));
      if (idx !== -1) {
        report.removals.push(cloneCookie(jar[idx]));
        fireChange(true, jar[idx], "overwrite");
        jar.splice(idx, 1);
      }
      jar.push(next);
      report.sets.push(cloneCookie(next));
      fireChange(false, next, "explicit");
      cb(cloneCookie(next));
    },
    getPartitionKey(details, cb) {
      cb(cookies._framePartitionKey || {});
    },
    onChanged: { addListener(fn) { changeListeners.push(fn); } },
    _framePartitionKey: null,
  };

  const chrome = {
    cookies,
    runtime,
    storage: {
      local: {
        get(keys, cb) { cb({}); },
        set(obj, cb) { if (cb) cb(); },
        remove(keys, cb) { if (cb) cb(); },
        getBytesInUse: null,
        QUOTA_BYTES: 5242880,
      },
      onChanged: { addListener() {} },
    },
    tabs: {
      query(details, cb) { cb([]); },
      // What the worker relays to a tab's content script — the side that owns
      // the badge on the Dgg chip.
      sendMessage(tabId, message, cb) {
        report.toTabs.push({ tabId: tabId, message: message });
        if (cb) cb();
      },
    },
  };

  return {
    chrome, consoleStub, logLines, cookies, runtime, report, jars, toTabs: report.toTabs,
  };
}

function buildSandbox(stubs) {
  const sandbox = {
    console: stubs.consoleStub,
    Math,
    JSON,
    Date,
    URL,
    Promise,
    isFinite,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Error,
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms: ms || 0 });
      return timers.length;
    },
    clearTimeout: (id) => {
      if (id) timers[id - 1] = null;
    },
    setInterval: () => 0,
    clearInterval: () => {},
    chrome: stubs.chrome,
    importScripts: function () {
      for (let i = 0; i < arguments.length; i++) {
        const p = path.join(ROOT, arguments[i]);
        vm.runInContext(fs.readFileSync(p, "utf8"), sandbox, { filename: arguments[i] });
      }
    },
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function loadModule(sandbox, relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) {
    throw new Error("missing module: " + relPath);
  }
  vm.runInContext(fs.readFileSync(full, "utf8"), sandbox, { filename: relPath });
}

/**
 * A sandbox holding core.js + tab-bar.js + dgg.js against a stub DOM, so the
 * unread-mention badge can be asserted where the user actually sees it: on the
 * Dgg chip.
 */
function makeTabBarEnv() {
  function makeElement(tag) {
    const el = {
      tagName: String(tag || "div").toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      parent: null,
      listeners: {},
      classList: {
        contains: (name) => el.className.split(/\s+/).indexOf(name) !== -1,
        add(name) {
          if (!el.classList.contains(name)) el.className = (el.className + " " + name).trim();
        },
        remove(name) {
          el.className = el.className.split(/\s+/).filter((part) => part && part !== name).join(" ");
        },
        toggle(name, on) {
          const wanted = on === undefined ? !el.classList.contains(name) : !!on;
          if (wanted) el.classList.add(name); else el.classList.remove(name);
        },
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name === "id") this.id = String(value);
      },
      getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
      removeAttribute(name) { delete this.attributes[name]; },
      appendChild(child) { child.parent = el; el.children.push(child); return child; },
      removeChild(child) {
        const at = el.children.indexOf(child);
        if (at !== -1) el.children.splice(at, 1);
        child.parent = null;
        // Chrome forgets a scroller's position once its content is gone, which
        // is exactly what a clear-then-refill rebuild costs the tab row.
        if (!el.children.length) el._scrollLeft = 0;
        return child;
      },
      remove() { if (el.parent) el.parent.removeChild(el); },
      // rebuildTabBar clears the strip through firstChild/removeChild.
      get firstChild() { return el.children[0] || null; },
      get scrollLeft() { return el._scrollLeft || 0; },
      set scrollLeft(value) { el._scrollLeft = value; },
      getBoundingClientRect() {
        return el.rect || { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
      },
      addEventListener(type, fn) {
        (el.listeners[type] = el.listeners[type] || []).push(fn);
      },
      click() {
        (el.listeners.click || []).slice().forEach((fn) => fn({ target: el }));
      },
      scrollIntoView() {},
      querySelector(selector) {
        const name = String(selector).replace(/^\./, "");
        return el.children.filter((child) => child.classList.contains(name))[0] || null;
      },
      querySelectorAll() { return []; },
    };
    return el;
  }

  const messageListeners = [];
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    document: {
      createElement: makeElement,
      documentElement: { style: { setProperty() {} } },
      head: { appendChild() {} },
      body: {
        appendChild() {},
        style: {},
        setAttribute() {},
        removeAttribute() {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      },
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    location: { search: "", href: "https://www.youtube.com/watch?v=vid1", pathname: "/watch" },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: {
      runtime: {
        id: "test",
        lastError: null,
        getURL: (page) => "chrome-extension://test-ext/" + page,
        onMessage: { addListener: (fn) => messageListeners.push(fn) },
        sendMessage() {},
      },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  // dgg.js only defines functions at load time, so it comes along: it is what
  // turns a relayed mention into state the chip can paint.  tabs.js owns
  // switchTab and the row-reveal helper the chips are clicked through.
  ["content/core.js", "content/tabs.js", "content/tab-bar.js", "content/dgg.js"].forEach((file) => {
    vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), sandbox, { filename: file });
  });
  // index.js does this once the UI exists; without it a relayed mention would
  // have no listener to land on.
  sandbox.YTSP.setupDggMessageListener();
  return {
    YTSP: sandbox.YTSP,
    /** The live Dgg chip — chips are rebuilt, so never hold on to one. */
    chip: () => sandbox.YTSP.dom.tabBtns.dgg,
    /** The scrolling strip the chips sit in. */
    strip: () => sandbox.YTSP.dom.tabScroll,
    /** Pretend the page reports exactly these tabs as visible. */
    setVisible: (list) => { sandbox.YTSP.getVisibleTabs = () => list.slice(); },
    /** The Dgg chip's badge, or null when there is nothing to show. */
    badge: () => {
      const chip = sandbox.YTSP.dom.tabBtns.dgg;
      return chip ? chip.querySelector(".ytsp-tab-badge") : null;
    },
    /** A worker→tab message, delivered the way chrome.tabs.sendMessage would. */
    receive: (message) => messageListeners.forEach((fn) => fn(message, {}, () => {})),
  };
}

// ── Load the pure session module (fails cleanly before the fix) ───────
const stubs = createChromeStub();
const sandbox = buildSandbox(stubs);

let D = null;
try {
  loadModule(sandbox, "shared/dgg-session.js");
  D = sandbox.YTSPDggSession;
} catch (err) {
  console.error("FAIL: could not load shared/dgg-session.js — " + err.message);
  process.exit(1);
}
if (!D) {
  console.error("FAIL: shared/dgg-session.js did not expose YTSPDggSession");
  process.exit(1);
}

// ── Load the pure mention-judgement module (fails cleanly before the change) ──
let M = null;
try {
  loadModule(sandbox, "shared/dgg-mentions.js");
  M = sandbox.YTSPDggMentions;
} catch (err) {
  console.error("FAIL: could not load shared/dgg-mentions.js — " + err.message);
  process.exit(1);
}
if (!M) {
  console.error("FAIL: shared/dgg-mentions.js did not expose YTSPDggMentions");
  process.exit(1);
}

// ── 1. Cookie identity + eligibility transforms ──────────────────────
section("Cookie rewriting preserves identity:");
{
  const domainCookie = {
    name: "session",
    value: "SECRET-TOKEN-123",
    domain: ".destiny.gg",
    hostOnly: false,
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    session: false,
    expirationDate: 1900000000,
    storeId: "0",
  };
  const d = D.setDetailsFor(domainCookie, null);
  check("domain cookie rewritten (details returned)", !!d);
  check("name preserved", d && d.name === "session");
  check("value preserved", d && d.value === "SECRET-TOKEN-123");
  check("path preserved", d && d.path === "/");
  check("httpOnly preserved", d && d.httpOnly === true);
  check("expiry preserved", d && d.expirationDate === 1900000000);
  check("domain scope preserved (still a domain cookie)", d && d.domain === ".destiny.gg");
  check("sameSite becomes no_restriction", d && d.sameSite === "no_restriction");
  check("secure is true", d && d.secure === true);
  check("url targets the registrable host", d && d.url === "https://destiny.gg/");

  const hostCookie = {
    name: "ui",
    value: "dark",
    domain: "www.destiny.gg",
    hostOnly: true,
    path: "/",
    secure: true,
    httpOnly: false,
    sameSite: "unspecified",
    session: true,
  };
  const h = D.setDetailsFor(hostCookie, null);
  check("host-only cookie rewritten (details returned)", !!h);
  check("host-only cookie is NOT promoted to a domain cookie", h && h.domain === undefined);
  check("host-only url matches its own host", h && h.url === "https://www.destiny.gg/");
  check("host-only httpOnly false preserved", h && h.httpOnly === false);

  const insecure = {
    name: "insecure",
    value: "x",
    domain: ".destiny.gg",
    hostOnly: false,
    path: "/",
    secure: false,
    httpOnly: false,
    sameSite: "lax",
  };
  check("non-Secure cookie cannot be made cross-site eligible", D.setDetailsFor(insecure, null) === null);
  check("needsCrossSiteRewrite ignores non-Secure cookies", D.needsCrossSiteRewrite(insecure) === false);
  check("needsCrossSiteRewrite flags Lax cookies", D.needsCrossSiteRewrite(domainCookie) === true);
  check("needsCrossSiteRewrite leaves no_restriction cookies alone",
    D.needsCrossSiteRewrite(Object.assign({}, domainCookie, { sameSite: "no_restriction" })) === false);

  check("isDestinyCookie accepts a subdomain", D.isDestinyCookie({ domain: "www.destiny.gg" }));
  check("isDestinyCookie rejects other sites", !D.isDestinyCookie({ domain: "youtube.com" }));
  check("sameCookieIdentity matches equal scope", D.sameCookieIdentity(domainCookie, Object.assign({}, domainCookie)));
  check("sameCookieIdentity rejects a scope change",
    !D.sameCookieIdentity(hostCookie, Object.assign({}, hostCookie, { hostOnly: false, domain: ".destiny.gg" })));
}

// ── 2. Planning: rewrite in place, copy into the frame's jar ─────────
section("Session sync planning:");
{
  const session = {
    name: "session", value: "SECRET-TOKEN-123", domain: ".destiny.gg", hostOnly: false,
    path: "/", secure: true, httpOnly: true, sameSite: "lax", session: false, expirationDate: 1900000000,
  };
  const insecure = {
    name: "insecure", value: "x", domain: ".destiny.gg", hostOnly: false,
    path: "/", secure: false, httpOnly: false, sameSite: "lax",
  };
  const partitionKey = { topLevelSite: "https://youtube.com" };
  const jars = [
    { partitionKey: null, cookies: [session, insecure] },
    { partitionKey: partitionKey, cookies: [] },
  ];
  const plan = D.planSessionSync([session, insecure], jars);
  check("only eligible cookies are planned (2 jars x 1 cookie)", plan.actions.length === 2);
  check("found counts eligible sources only", plan.found === 1);
  check("changed is true when a rewrite is needed", plan.changed === true);
  const kinds = plan.actions.map((a) => a.kind).sort();
  check("unpartitioned jar is rewritten in place", kinds.indexOf("rewrite") !== -1);
  check("frame jar receives a copy", kinds.indexOf("copy") !== -1);
  const copy = plan.actions.filter((a) => a.kind === "copy")[0];
  check("copy is aimed at the frame's partition",
    copy && copy.details.partitionKey && copy.details.partitionKey.topLevelSite === "https://youtube.com");
  const rewrite = plan.actions.filter((a) => a.kind === "rewrite")[0];
  check("in-place rewrite carries no partitionKey", rewrite && !rewrite.details.partitionKey);

  // Nothing left to do once both jars already hold an eligible copy.
  const done = D.planSessionSync([Object.assign({}, session, { sameSite: "no_restriction" })], [
    { partitionKey: null, cookies: [Object.assign({}, session, { sameSite: "no_restriction" })] },
    {
      partitionKey: partitionKey,
      cookies: [Object.assign({}, session, { sameSite: "no_restriction" })],
    },
  ]);
  check("no actions when every jar is already eligible", done.actions.length === 0);
  check("changed is false when nothing needs writing", done.changed === false);

  // A rotated token must be pushed into the frame jar even if it is eligible.
  const rotated = D.planSessionSync(
    [Object.assign({}, session, { value: "ROTATED-TOKEN", sameSite: "no_restriction" })],
    [{
      partitionKey: partitionKey,
      cookies: [Object.assign({}, session, { sameSite: "no_restriction" })],
    }]
  );
  check("a rotated token is copied into the frame jar", rotated.actions.length === 1);
  check("the copy carries the rotated value",
    rotated.actions[0] && rotated.actions[0].details.value === "ROTATED-TOKEN");
}

// ── 3. Frame-document writes (the always-right jar) ──────────────────
section("Frame document writes:");
{
  const domainCookie = {
    name: "session", value: "SECRET-TOKEN-123", domain: ".destiny.gg", hostOnly: false,
    path: "/", secure: true, httpOnly: false, sameSite: "lax", expirationDate: 1900000000,
  };
  check("frame at www.destiny.gg may write a .destiny.gg domain cookie",
    D.frameWritableCookie(domainCookie, "www.destiny.gg") === true);
  check("frame may not write a cookie scoped to an unrelated host",
    D.frameWritableCookie(domainCookie, "youtube.com") === false);
  check("httpOnly cookies are never written by the frame's document",
    D.frameWritableCookie(Object.assign({}, domainCookie, { httpOnly: true }), "www.destiny.gg") === false);
  check("host-only cookies are only written on their own host",
    D.frameWritableCookie(
      Object.assign({}, domainCookie, { hostOnly: true, domain: "destiny.gg" }),
      "www.destiny.gg"
    ) === false);

  const s = D.serializeDocumentCookie(domainCookie, "www.destiny.gg");
  check("serialized cookie is non-null", typeof s === "string");
  check("serialized cookie preserves name=value", s && s.indexOf("session=SECRET-TOKEN-123") === 0);
  check("serialized cookie keeps the domain scope", s && s.indexOf("Domain=.destiny.gg") !== -1);
  check("serialized cookie keeps the path", s && s.indexOf("Path=/") !== -1);
  check("serialized cookie carries SameSite=None", s && s.indexOf("SameSite=None") !== -1);
  check("serialized cookie carries Secure", s && s.indexOf("Secure") !== -1);
  check("serialized cookie never carries HttpOnly", s && s.indexOf("HttpOnly") === -1);
  const hostOnly = D.serializeDocumentCookie(
    Object.assign({}, domainCookie, { hostOnly: true, domain: "www.destiny.gg" }),
    "www.destiny.gg"
  );
  check("host-only serialization omits Domain", hostOnly && hostOnly.indexOf("Domain=") === -1);
}

// ── 4. Reload policy (never disturb a working chat) ──────────────────
section("Frame reload policy:");
{
  const base = { prepared: false, reloaded: false, syncOk: true, changed: true };
  check("unprepared frame with a needed change reloads once", D.decideFrameReload(base) === "reload");
  check("already-prepared chat is never reloaded",
    D.decideFrameReload(Object.assign({}, base, { prepared: true })) === "none");
  check("never reloads a second time",
    D.decideFrameReload(Object.assign({}, base, { reloaded: true })) === "none");
  check("no reload when cookies could not be fixed",
    D.decideFrameReload(Object.assign({}, base, { syncOk: false })) === "none");
  check("no reload when nothing needed changing",
    D.decideFrameReload(Object.assign({}, base, { changed: false })) === "none");
}

// ── 5. Diagnostics carry booleans and counts only ────────────────────
section("Diagnostics:");
{
  const summary = D.summaryOf({ ok: true, found: 2, rewrote: 2, copied: 1, failed: 0, changed: true });
  check("summary has the expected keys",
    Object.keys(summary).sort().join(",") === "changed,copied,failed,found,ok,rewrote");
  check("summary values are boolean/number only",
    Object.keys(summary).every((k) => typeof summary[k] === "boolean" || typeof summary[k] === "number"));
  const serialized = JSON.stringify(summary);
  check("summary never carries a cookie value", serialized.indexOf("SECRET") === -1);

  check("partition candidates include the exact origin",
    D.partitionCandidates("https://www.youtube.com/watch?v=1")[0] === "https://www.youtube.com");
  check("partition candidates include the registrable site",
    D.partitionCandidates("https://www.youtube.com/watch?v=1")
      .indexOf("https://youtube.com") !== -1);

  const change = { removed: false, cause: "explicit", cookie: { domain: ".destiny.gg", sameSite: "lax", secure: true } };
  check("a fresh Lax destiny cookie triggers a resync", D.isSessionCookieChange(change) === true);
  check("our own no_restriction write does not trigger a resync",
    D.isSessionCookieChange(Object.assign({}, change, { cookie: { domain: ".destiny.gg", sameSite: "no_restriction", secure: true } })) === false);
  check("a removal does not trigger a resync",
    D.isSessionCookieChange(Object.assign({}, change, { removed: true })) === false);
  check("a partitioned write does not trigger a resync",
    D.isSessionCookieChange(Object.assign({}, change, { cookie: { domain: ".destiny.gg", sameSite: "lax", secure: true, partitionKey: { topLevelSite: "https://youtube.com" } } })) === false);
  check("an unrelated domain does not trigger a resync",
    D.isSessionCookieChange(Object.assign({}, change, { cookie: { domain: "youtube.com", sameSite: "lax", secure: true } })) === false);
}

// ── 6. Mention judgement: what the chat frame reports ────────────────
section("Mention judgement:");
{
  const state = M.createState();
  /** One message row, as the frame reads it out of the chat DOM. */
  const row = (over) => Object.assign(
    { classes: ["msg-chat"], mentioned: "", username: "", timeMs: null },
    over
  );

  check("a plain message is not a mention", M.judge(state, row({ timeMs: 1000 })) === "silent");
  check("the site's own highlight is a mention",
    M.judge(state, row({ classes: ["msg-chat", "msg-highlight"], timeMs: 2000 })) === "mention");
  check("a row the frame posted is never a mention of itself",
    M.judge(state, row({ classes: ["msg-chat", "msg-own"], username: "BuffyGuy", timeMs: 3000 })) === "silent");
  check("posting teaches the frame its own nickname", M.ownNicks(state).join(",") === "buffyguy");
  check("a mention by nickname counts even without the highlight",
    M.judge(state, row({ mentioned: "someone BUFFYGUY other", timeMs: 4000 })) === "mention");
  check("a mention of somebody else does not",
    M.judge(state, row({ mentioned: "someoneelse", timeMs: 5000 })) === "silent");
  check("the site re-rendering an older row is never a new mention",
    M.judge(state, row({ classes: ["msg-chat", "msg-highlight"], timeMs: 4000 })) === "repeat");
  check("a row the site fetched to fill the log is history, not a mention",
    M.judge(state, row({ classes: ["msg-chat", "msg-highlight", "msg-historical"], timeMs: 6000 })) === "history");
  check("a mention after a re-render still counts",
    M.judge(state, row({ classes: ["msg-chat", "msg-highlight"], timeMs: 7000 })) === "mention");

  // Pulling the chat is not being mentioned: everything already in the log is
  // marked before the first mutation is judged.
  const pulled = M.createState();
  M.markBacklog(pulled, [
    row({ classes: ["msg-chat", "msg-highlight"], timeMs: 800 }),
    row({ classes: ["msg-chat", "msg-own"], username: "me_too", timeMs: 900 }),
  ]);
  check("marking history advances the high-water mark", pulled.newestMs === 900);
  check("marking history learns the frame's nickname too",
    M.ownNicks(pulled).join(",") === "me_too");
  check("a row from the backlog is not announced as a mention",
    M.judge(pulled, row({ classes: ["msg-chat", "msg-highlight"], timeMs: 850 })) === "repeat");
  check("a row newer than the backlog is announced",
    M.judge(pulled, row({ classes: ["msg-chat", "msg-highlight"], timeMs: 950 })) === "mention");

  // Nicknames arrive from the chat, so they are validated before being trusted.
  const nicks = M.createState();
  check("a nickname-shaped value is learned", M.noteNick(nicks, "buffy_fan") === true);
  check("it is not learned twice", M.noteNick(nicks, "BUFFY_FAN") === false);
  check("nonsense is never learned",
    M.noteNick(nicks, "a b") === false && M.noteNick(nicks, "") === false &&
    M.noteNick(nicks, "a") === false);
  check("only the real nickname is remembered", M.ownNicks(nicks).join(",") === "buffy_fan");

  // Reported-but-unread is what a click in the chat clears.
  const pending = M.createState();
  check("nothing pending means nothing to clear", M.resetPending(pending) === false);
  M.recordMention(pending);
  check("a reported mention is pending", M.recordMention(pending) === 2);
  check("reading clears it, and only once",
    M.resetPending(pending) === true && M.resetPending(pending) === false);

  // The frame is what runs the judgement, and it reports a bare count: nothing
  // about the chat's content ever leaves it.
  const frame = fs.readFileSync(path.join(ROOT, "content/dgg-frame.js"), "utf8");
  check("the chat frame judges rows through the shared module",
    frame.indexOf("YTSPDggMentions") !== -1 && frame.indexOf("Mentions.judge(") !== -1);
  check("the chat frame reports a mention without any message text",
    frame.indexOf("send(MSG_MENTION)") !== -1 &&
    !/send\(MSG_MENTION,\s*\{/.test(frame));
  check("a read is reported too, so the badge can be cleared",
    frame.indexOf("send(MSG_MENTIONS_SEEN)") !== -1);
}

// ── 7. The badge, where the user sees it: on the Dgg chip ────────────
section("Unread-mention badge:");
{
  const bar = makeTabBarEnv();
  // tabs.js / layout.js are not loaded here: this is about the chip alone.
  bar.YTSP.switchTab = function () {};
  bar.YTSP.createTabBar();

  check("the chip is still keyed by the tab id", bar.chip() && bar.chip().dataset.tab === "dgg");
  check("the chip reads Dgg, not the raw id",
    bar.chip() && bar.chip().textContent === "Dgg", bar.chip() && bar.chip().textContent);
  check("a chip with nothing unread carries no badge",
    bar.badge() === null && bar.chip().getAttribute("title") === null);

  bar.YTSP.addDggMention();
  bar.YTSP.addDggMention();
  bar.YTSP.addDggMention();
  check("three unread mentions read as a 3",
    !!bar.badge() && bar.badge().textContent === "3", bar.badge() && bar.badge().textContent);
  check("the chip announces them rather than the bubble",
    bar.chip().getAttribute("aria-label") === "Dgg, 3 unread mentions",
    bar.chip().getAttribute("aria-label"));

  for (let i = 0; i < 40; i++) bar.YTSP.addDggMention();
  check("a runaway count is capped so the chip keeps its shape",
    bar.badge().textContent === "9+", bar.badge().textContent);

  // Chips are rebuilt from prefs all the time; the badge has to survive it.
  bar.YTSP.rebuildTabBar();
  check("rebuilding the tab bar paints it again",
    !!bar.badge() && bar.badge().textContent === "9+",
    bar.badge() && bar.badge().textContent);

  bar.chip().click();
  check("clicking the Dgg chip is reading it — the badge goes",
    bar.YTSP.dggMentionCount() === 0 && bar.badge() === null,
    { count: bar.YTSP.dggMentionCount(), badge: !!bar.badge() });

  // The other route: a mention relayed by the worker while the panel is open.
  bar.receive({ type: "ytsp-dgg-mention" });
  check("a relayed mention raises the count again",
    bar.YTSP.dggMentionCount() === 1 && bar.badge().textContent === "1",
    bar.YTSP.dggMentionCount());
  check("one unread mention is announced in the singular",
    bar.chip().getAttribute("aria-label") === "Dgg, 1 unread mention",
    bar.chip().getAttribute("aria-label"));

  bar.receive({ type: "ytsp-dgg-mentions-seen" });
  check("a relayed read clears it",
    bar.YTSP.dggMentionCount() === 0 && bar.badge() === null,
    { count: bar.YTSP.dggMentionCount(), badge: !!bar.badge() });
  check("a stale count cannot go below zero",
    bar.YTSP.clearDggMentions() === undefined && bar.YTSP.dggMentionCount() === 0);

  // The chips themselves: a layout pass runs for many reasons, and every one
  // of them used to throw the row away and build a new one.  The chip under the
  // pointer was replaced (hover lost, click swallowed) and the row snapped back
  // to the left, because an emptied scroller forgets where it was.
  const allTabs = bar.YTSP.constants.TABS.slice();
  bar.setVisible(allTabs);
  bar.YTSP.rebuildTabBar();

  const chipBefore = bar.YTSP.dom.tabBtns.chat;
  const strip = bar.strip();
  strip.scrollLeft = 120;
  bar.YTSP.rebuildTabBar();
  check("a layout pass that changes nothing keeps the same chips",
    bar.YTSP.dom.tabBtns.chat === chipBefore);
  check("and the row keeps its place instead of jumping back to the left",
    strip.scrollLeft === 120, strip.scrollLeft);

  // A real change still rebuilds — and still leaves the row where it was.
  bar.setVisible(allTabs.filter((tab) => tab !== "playlist"));
  strip.scrollLeft = 120;
  bar.YTSP.rebuildTabBar();
  check("hiding a tab drops exactly that chip",
    !bar.YTSP.dom.tabBtns.playlist && !!bar.YTSP.dom.tabBtns.chat,
    Object.keys(bar.YTSP.dom.tabBtns));
  check("and the rebuilt row does not jump back to the left",
    strip.scrollLeft === 120, strip.scrollLeft);
  check("the rebuilt row keeps the labels the chips are known by",
    bar.YTSP.dom.tabBtns.dgg.textContent === bar.YTSP.tabLabel("dgg") &&
      bar.YTSP.dom.tabBtns.chat.textContent === bar.YTSP.tabLabel("chat"),
    bar.YTSP.dom.tabBtns.dgg.textContent);

  // Switching tabs must not slide the row out from under the pointer: only a
  // chip that is genuinely out of view is scrolled to.
  const chatChip = bar.YTSP.dom.tabBtns.chat;
  const reveal = bar.YTSP.revealTabChip;
  strip.rect = { left: 0, right: 400, top: 0, bottom: 38, width: 400, height: 38 };
  chatChip.rect = { left: 120, right: 180, top: 0, bottom: 30, width: 60, height: 30 };
  strip.scrollLeft = 100;
  check("switching to a chip already in view does not move the row",
    typeof reveal === "function" && reveal(chatChip) === false && strip.scrollLeft === 100,
    { hasReveal: typeof reveal === "function", scrollLeft: strip.scrollLeft });
  chatChip.rect = { left: 560, right: 620, top: 0, bottom: 30, width: 60, height: 30 };
  check("a chip past the right edge is scrolled into view",
    typeof reveal === "function" && reveal(chatChip) === true && strip.scrollLeft > 100,
    strip.scrollLeft);
}

/**
 * A sandbox holding only shared/prefs-lib.js against a stateful chrome.storage
 * stub, which is where channel layouts, presets and backup/restore live.
 */
function makePrefsEnv(store) {
  const listeners = [];
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    Math,
    JSON,
    Date,
    Promise,
    isFinite,
    isNaN,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    setTimeout,
    clearTimeout,
    chrome: {
      runtime: {
        id: "test",
        lastError: null,
        getManifest: () => ({ version: "test" }),
        getURL: (page) => "chrome-extension://test-ext/" + page,
        onMessage: { addListener() {} },
      },
      storage: {
        local: {
          QUOTA_BYTES: 5242880,
          getBytesInUse: null,
          get(keys, cb) {
            const list = Array.isArray(keys) ? keys : Object.keys(keys || {});
            const out = {};
            list.forEach((k) => { if (k in store) out[k] = clone(store[k]); });
            cb(out);
          },
          set(obj, cb) {
            const changes = {};
            Object.keys(obj).forEach((k) => {
              changes[k] = { oldValue: store[k], newValue: clone(obj[k]) };
              store[k] = clone(obj[k]);
            });
            if (cb) cb();
            listeners.forEach((fn) => fn(changes, "local"));
          },
          remove(keys, cb) {
            (Array.isArray(keys) ? keys : [keys]).forEach((k) => { delete store[k]; });
            if (cb) cb();
          },
        },
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
      tabs: { query(_q, cb) { if (cb) cb([]); }, sendMessage(_id, _m, cb) { if (cb) cb(); } },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, "shared/prefs-lib.js"), "utf8"),
    sandbox,
    { filename: "shared/prefs-lib.js" }
  );
  return { P: sandbox.YTSPPrefs, store, sandbox };
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** Let every callback-based chrome.* hop and promise chain in the popup settle. */
async function settle(rounds) {
  const n = rounds || 8;
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
}

/** The channel the popup sections below are watching a video from. */
const POPUP_CHANNEL_KEY = "UCchan00000000000000000";

/**
 * The popup against a stub DOM and a stub content script, so the Tabs switches
 * can be driven the way a user drives them: render, flip one, then read back
 * what the switch says and what the page was told.
 *
 * The stub page models the one thing that matters here — with `rememberPerChannel`
 * off, an edit applies to a session-only layer that is never stored, so the
 * store still holds this channel's older layout.
 */
function makePopupEnv(options) {
  const opts = options || {};
  const storage = Object.assign({}, opts.storage || {});
  const CHANNEL_KEY = POPUP_CHANNEL_KEY;
  const clone = (v) => JSON.parse(JSON.stringify(v));

  function el(tag) {
    const node = {
      tagName: String(tag || "div").toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      title: "",
      type: "",
      value: "",
      checked: false,
      disabled: false,
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      parent: null,
      listeners: {},
      classList: {
        contains: (name) => node.className.split(/\s+/).indexOf(name) !== -1,
        add(name) {
          if (!node.classList.contains(name)) node.className = (node.className + " " + name).trim();
        },
        remove(name) {
          node.className = node.className.split(/\s+/).filter((p) => p && p !== name).join(" ");
        },
        toggle(name, on) {
          const wanted = on === undefined ? !node.classList.contains(name) : !!on;
          if (wanted) node.classList.add(name); else node.classList.remove(name);
        },
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
        if (name === "id") this.id = String(value);
      },
      getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
      appendChild(child) { child.parent = node; node.children.push(child); return child; },
      append() { Array.prototype.slice.call(arguments).forEach((kid) => node.appendChild(kid)); },
      removeChild(child) {
        const at = node.children.indexOf(child);
        if (at !== -1) node.children.splice(at, 1);
        child.parent = null;
        return child;
      },
      remove() { if (node.parent) node.parent.removeChild(node); },
      get firstChild() { return node.children[0] || null; },
      addEventListener(type, fn) {
        (node.listeners[type] = node.listeners[type] || []).push(fn);
      },
      /** Fire a listener the way the browser would. */
      fire(type) {
        (node.listeners[type] || []).slice().forEach((fn) => fn({ target: node }));
      },
      querySelector(selector) {
        const name = String(selector).replace(/^\./, "");
        return node.children.filter((child) => child.classList.contains(name))[0] || null;
      },
      querySelectorAll() { return []; },
    };
    // `innerHTML = ""` is how the popup empties a list before rebuilding it.
    Object.defineProperty(node, "innerHTML", {
      get: () => "",
      set: (value) => { if (!value) node.children = []; },
    });
    return node;
  }

  const byId = new Map();
  function element(id) {
    if (!byId.has(id)) {
      const node = el("div");
      node.id = id;
      byId.set(id, node);
    }
    return byId.get(id);
  }

  // ── the stub content script: the channel's stored layout and its live layer ──
  const page = {
    remembering: opts.remembering === true,
    stored: Object.assign({}, opts.stored || {}),
    live: opts.live || null,
    applied: [],
  };

  function liveLayer() {
    return page.live || page.stored[CHANNEL_KEY] || null;
  }

  /**
   * The page's store write is `chrome.storage.local.set` under the hood, and the
   * popup reads the same profile back through it.
   */
  function persistPageStore() {
    const profiles = Object.assign({}, storage.ytspChannelProfiles || {});
    profiles[CHANNEL_KEY] = clone(page.stored[CHANNEL_KEY]);
    storage.ytspChannelProfiles = profiles;
  }

  function onMessage(message) {
    const type = message && message.type;

    if (type === "ytsp-channel-profile-status") {
      const layer = liveLayer();
      return {
        hasProfile: !!layer,
        draft: layer ? !!layer.draft : false,
        // The page's own rule: a layer is "session" while remembering is off.
        session: !!(layer && !page.remembering),
        layout: layer ? {
          tabOrder: layer.tabOrder.slice(),
          tabVisibility: Object.assign({}, layer.tabVisibility),
          playerWidthPercent: layer.playerWidthPercent,
          activeTab: layer.activeTab,
        } : null,
        key: layer ? CHANNEL_KEY : null,
        label: layer ? "@chan" : null,
        channelLabel: "@chan",
        onWatchPage: true,
      };
    }

    if (type === "ytsp-apply-channel-layout") {
      page.applied.push(message);
      const layer = {
        tabOrder: (message.tabOrder || []).slice(),
        tabVisibility: Object.assign({}, message.tabVisibility),
        playerWidthPercent: typeof message.playerWidthPercent === "number"
          ? message.playerWidthPercent
          : 0.6,
        activeTab: message.activeTab || null,
        draft: true,
      };
      if (page.remembering) {
        page.stored[CHANNEL_KEY] = Object.assign({}, layer, { draft: false, updatedAt: Date.now() });
        page.live = null;
        persistPageStore();
        return { ok: true, key: CHANNEL_KEY, label: "@chan", draft: false, session: false, channelLabel: "@chan" };
      }
      page.live = layer;
      return { ok: true, key: CHANNEL_KEY, label: "@chan", draft: true, session: true, channelLabel: "@chan" };
    }

    if (type === "ytsp-save-channel-profile") {
      const layer = liveLayer();
      if (layer) {
        page.stored[CHANNEL_KEY] = Object.assign({}, layer, { draft: false, updatedAt: Date.now() });
        page.live = null;
        persistPageStore();
      }
      return { ok: true, profile: { key: CHANNEL_KEY, label: "@chan" } };
    }

    if (type === "ytsp-remove-channel-profile") {
      delete page.stored[CHANNEL_KEY];
      page.live = null;
      return { ok: true };
    }

    return undefined;
  }

  const domReady = [];
  const changeListeners = [];
  const sandbox = {
    console,
    URL,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    document: {
      createElement: el,
      getElementById: element,
      addEventListener(type, fn) { if (type === "DOMContentLoaded") domReady.push(fn); },
      querySelector: () => null,
      querySelectorAll: () => [],
      documentElement: { style: { setProperty() {} } },
      body: {
        appendChild() {},
        style: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      },
    },
    chrome: {
      runtime: {
        id: "test",
        lastError: null,
        getManifest: () => ({ version: "test" }),
        getURL: (page2) => "chrome-extension://test-ext/" + page2,
        onMessage: { addListener() {} },
        openOptionsPage() {},
        sendMessage() {},
      },
      tabs: {
        // The popup only ever asks for the active tab or for YouTube tabs.
        query(query, cb) {
          if (query && query.url) { cb([]); return; }
          cb([{ id: 1, url: "https://www.youtube.com/watch?v=vid1" }]);
        },
        sendMessage(_id, message, cb) { if (cb) cb(onMessage(message)); },
        create() {},
      },
      storage: {
        local: {
          QUOTA_BYTES: 5242880,
          getBytesInUse: null,
          get(keys, cb) {
            const list = Array.isArray(keys) ? keys : Object.keys(keys || {});
            const out = {};
            list.forEach((k) => { if (k in storage) out[k] = clone(storage[k]); });
            cb(out);
          },
          set(obj, cb) {
            const changes = {};
            Object.keys(obj).forEach((k) => {
              changes[k] = { oldValue: storage[k], newValue: clone(obj[k]) };
              storage[k] = clone(obj[k]);
            });
            if (cb) cb();
            changeListeners.forEach((fn) => fn(changes, "local"));
          },
          remove(keys, cb) {
            (Array.isArray(keys) ? keys : [keys]).forEach((k) => { delete storage[k]; });
            if (cb) cb();
          },
        },
        onChanged: { addListener: (fn) => changeListeners.push(fn) },
      },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("shared/prefs-lib.js"), sandbox, { filename: "shared/prefs-lib.js" });
  vm.runInContext(read("shared/tab-sort.js"), sandbox, { filename: "shared/tab-sort.js" });
  vm.runInContext(read("popup.js"), sandbox, { filename: "popup.js" });
  domReady.forEach((fn) => fn());

  const P = sandbox.YTSPPrefs;
  return {
    P,
    storage,
    page,
    /** The Tabs row for `tabId` — rows are rebuilt on every render. */
    row(tabId) {
      const label = P.tabLabel(tabId);
      const rows = element("tab-prefs").children;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const name = row.querySelector(".tab-name");
        if (name && name.textContent === label) {
          const input = row.querySelector(".switch").children[0];
          return { label, input, checked: !!input.checked };
        }
      }
      return null;
    },
    /** Flip a tab's switch, the way clicking it does. */
    setTab(tabId, on) {
      const row = this.row(tabId);
      if (!row) throw new Error("no Tabs row for " + tabId);
      row.input.checked = !!on;
      row.input.fire("change");
    },
  };
}

/**
 * Sections 8–11 all await storage: the old layout-memory store folding into
 * channel layouts, the layouts and presets themselves, backup/restore, and the
 * pages that drive them.
 */
async function layoutStoreAndPages() {
  // Fail cleanly, and early, when the per-channel store these sections are all
  // about is not there yet: every check below would throw instead.
  {
    const probe = makePrefsEnv({}).P;
    if (typeof probe.loadChannelProfiles !== "function" ||
        typeof probe.migrateMemoryToChannelLayouts !== "function" ||
        typeof probe.applyBackup !== "function" ||
        typeof probe.tabLabel !== "function") {
      console.error(
        "FAIL: shared/prefs-lib.js has no channel-layout API — " +
        "layout memory has not been replaced by channel layouts yet"
      );
      process.exit(1);
    }
  }
// ── 8. The old layout-memory store folds into channel layouts ─────────
section("Layout memory → channel layouts:");
{
  const ENV = { P: null, store: null };
  const store = {
    ytspStorageMode: "permanent",
    ytspPrefs: {
      enabled: true,
      playerWidthPercent: 0.6,
      tabOrder: ["description", "comments", "chapters", "dgg"],
      tabVisibility: { description: true, comments: true, chapters: true, dgg: false },
      rememberPerChannel: true,
      minSidebarWidth: 280,
      smoothResize: true,
    },
    // What this build used to write: off / per video / per channel.
    ytspMemory: {
      videos: { vid1: { playerWidthPercent: 0.7 } },
      channels: {
        UCaaaaaaaaaaaaaaaaaaaaaa: {
          playerWidthPercent: 0.42,
          activeTab: "comments",
          addedManually: true,
          label: "Some Channel",
          aliases: ["@somechannel"],
          updatedAt: 5,
        },
        "@autoChannel": { playerWidthPercent: 0.5, activeTab: "description", updatedAt: 4 },
      },
    },
  };
  const env = makePrefsEnv(store);
  ENV.P = env.P;

  const result = await env.P.migrateMemoryToChannelLayouts();
  check("the remembered channels move into layouts", result.migrated === 2, result);
  check("the legacy store is gone", !("ytspMemory" in store));
  const layouts = store.ytspChannelProfiles || {};
  check("each remembered channel becomes a channel layout",
    Object.keys(layouts).length === 2, Object.keys(layouts));
  check("a saved-by-hand channel stays a saved layout",
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa && layouts.UCaaaaaaaaaaaaaaaaaaaaaa.draft === false,
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa && layouts.UCaaaaaaaaaaaaaaaaaaaaaa.draft);
  check("a channel the old store merely observed comes across as a draft",
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa && layouts.UCaaaaaaaaaaaaaaaaaaaaaa.draft === false &&
    Object.keys(layouts).some((k) => layouts[k].draft === true),
    Object.keys(layouts).map((k) => k + "=" + layouts[k].draft));
  check("its width and opening tab survive the move",
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa &&
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa.playerWidthPercent === 0.42 &&
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa.activeTab === "comments",
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa);
  check("its label and aliases survive too",
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa && layouts.UCaaaaaaaaaaaaaaaaaaaaaa.label === "Some Channel" &&
    (layouts.UCaaaaaaaaaaaaaaaaaaaaaa.aliases || []).indexOf("@somechannel") !== -1,
    layouts.UCaaaaaaaaaaaaaaaaaaaaaa && layouts.UCaaaaaaaaaaaaaaaaaaaaaa.aliases);
  check("the removed memoryMode field stops being carried in prefs",
    !("memoryMode" in (store.ytspPrefs || {})), store.ytspPrefs);

  const again = await env.P.migrateMemoryToChannelLayouts();
  check("the migration is idempotent", again.migrated === 0, again);

  // The automatic-capture default: OFF, read straight from the payload, with the
  // schema pass limited to folding an old store and stamping its version.
  const schemaStore = { ytspPrefs: { rememberPerChannel: true } };
  const schemaEnv = makePrefsEnv(schemaStore);
  const migrated = await schemaEnv.P.runSchemaMigrations();
  check("the schema migration runs once and records its version",
    migrated.migrated === true && migrated.from === 1 && schemaStore.ytspSchemaVersion === 3, migrated);
  check("an existing opt-in to automatic channel capture survives migration",
    schemaStore.ytspPrefs.rememberPerChannel === true, schemaStore.ytspPrefs.rememberPerChannel);
  const schemaAgain = await schemaEnv.P.runSchemaMigrations();
  check("a second run does nothing", schemaAgain.migrated === false, schemaAgain);
  const afterChoice = await schemaEnv.P.saveFull("permanent", { rememberPerChannel: false });
  check("but the user's own choice sticks afterwards",
    afterChoice.prefs.rememberPerChannel === false, afterChoice.prefs.rememberPerChannel);
  const untouched = await makePrefsEnv({}).P.loadState();
  check("with nothing stored at all, capture is off",
    untouched.prefs.rememberPerChannel === false, untouched.prefs.rememberPerChannel);
  check("with nothing stored at all, preferences are permanent", untouched.mode === "permanent", untouched.mode);

  // v3: the installer used to force session mode, and the default was 55% wide.
  const forced = {
    ytspSchemaVersion: 2, ytspStorageMode: "session",
    ytspPrefs: { playerWidthPercent: 0.55, tabOrder: ["comments", "description"] },
  };
  await makePrefsEnv(forced).P.runSchemaMigrations();
  check("a session mode the installer wrote becomes permanent", forced.ytspStorageMode === "permanent", forced);
  check("a global width on the old default moves to 75%", forced.ytspPrefs.playerWidthPercent === 0.75, forced);
  check("and the tab order survives", forced.ytspPrefs.tabOrder[0] === "comments", forced);
  const chosen = {
    ytspSchemaVersion: 2, ytspStorageMode: "permanent", ytspPrefs: { playerWidthPercent: 0.6 },
    ytspChannelProfiles: { UCaaaaaaaaaaaaaaaaaaaaaa: { playerWidthPercent: 0.55 } },
  };
  await makePrefsEnv(chosen).P.runSchemaMigrations();
  check("a width the user picked is left alone", chosen.ytspPrefs.playerWidthPercent === 0.6, chosen);
  check("and so is a channel layout's",
    chosen.ytspChannelProfiles.UCaaaaaaaaaaaaaaaaaaaaaa.playerWidthPercent === 0.55, chosen);
  const later = { ytspSchemaVersion: 3, ytspStorageMode: "session", ytspPrefs: { playerWidthPercent: 0.55 } };
  await makePrefsEnv(later).P.runSchemaMigrations();
  check("a session choice (or 55%) made after v3 sticks",
    later.ytspStorageMode === "session" && later.ytspPrefs.playerWidthPercent === 0.55, later);
  {
    // The first browser start after the update: migrate, and only then clear.
    const upgraded = {
      ytspSchemaVersion: 2, ytspStorageMode: "session",
      ytspPrefs: { playerWidthPercent: 0.7, tabOrder: ["chat"] },
    };
    const env = makePrefsEnv(upgraded);
    const stubs = createChromeStub();
    stubs.chrome.storage.local = env.sandbox.chrome.storage.local;
    const worker = buildSandbox(stubs);
    loadModule(worker, "background.js");
    stubs.runtime.onStartup.listeners.forEach((fn) => fn());
    await settle();
    check("updating never costs the user the prefs the old mode would have cleared",
      upgraded.ytspStorageMode === "permanent" && !!upgraded.ytspPrefs &&
      upgraded.ytspPrefs.tabOrder[0] === "chat", upgraded);
    flushTimers();

    const fresh = {};
    const freshEnv = makePrefsEnv(fresh);
    const freshStubs = createChromeStub();
    freshStubs.chrome.storage.local = freshEnv.sandbox.chrome.storage.local;
    const freshWorker = buildSandbox(freshStubs);
    loadModule(freshWorker, "background.js");
    freshStubs.runtime.onInstalled.listeners.forEach((fn) => fn({ reason: "install" }));
    await settle();
    const state = await freshEnv.P.loadState();
    check("a new install remembers preferences permanently, at 75%",
      state.mode === "permanent" && state.prefs.playerWidthPercent === 0.75, state);
    flushTimers();
  }

  // Exercise both readers and the worker's actual startup handler, including
  // a missing mode with saved prefs and explicit choices in either direction.
  for (const mode of [undefined, "permanent", "session"]) {
    for (const capture of [undefined, false, true]) {
      const store = { ytspSchemaVersion: 3, ytspPrefs: { playerWidthPercent: 0.7 } };
      if (mode !== undefined) store.ytspStorageMode = mode;
      if (capture !== undefined) store.ytspPrefs.rememberPerChannel = capture;
      const env = makePrefsEnv(store);
      const expectedMode = mode === "session" ? "session" : "permanent";
      const label = "mode=" + mode + ", capture=" + capture;
      const loaded = await env.P.loadState();
      check("shared reader uses defaults or saved choices: " + label,
        loaded.mode === expectedMode && loaded.prefs.rememberPerChannel === (capture === true));
      loadModule(env.sandbox, "content/core.js");
      loadModule(env.sandbox, "content/prefs.js");
      await env.sandbox.YTSP.loadPrefs();
      check("content reader agrees: " + label,
        env.sandbox.YTSP.prefsState.storageMode === expectedMode &&
        env.sandbox.YTSP.prefsState.rememberPerChannel === (capture === true));
      const workerStubs = createChromeStub();
      workerStubs.chrome.storage.local = env.sandbox.chrome.storage.local;
      const worker = buildSandbox(workerStubs);
      loadModule(worker, "background.js");
      workerStubs.runtime.onStartup.listeners.forEach((fn) => fn());
      await settle();
      check("startup clears prefs only for explicit session mode: " + label,
        mode === "session" ? !("ytspPrefs" in store) : store.ytspPrefs.playerWidthPercent === 0.7);
      flushTimers();
    }
  }

  // Nothing may quietly resurrect the store we removed.
  check("no page still reads or writes a layout-memory store",
    !/rememberCurrentLayout|restoreMemoryForCurrentVideo|loadMemoryStore/.test(
      read("content/prefs.js") + read("content/navigation.js") + read("content/tabs.js")
    ));
  check("the only mention of ytspMemory left is the migration",
    (read("shared/prefs-lib.js").match(/ytspMemory/g) || []).length <= 3 &&
    read("content/prefs.js").indexOf("ytspMemory") === -1);
}

// ── 9. Channel layouts and presets ────────────────────────────────────
section("Channel layouts and presets:");
{
  const env = makePrefsEnv({ ytspStorageMode: "permanent" });
  const P = env.P;

  const profile = P.normalizeProfile({
    tabOrder: ["comments", "description", "nonsense", "comments"],
    tabVisibility: { comments: true, description: false },
    playerWidthPercent: 4,
    activeTab: "comments",
    label: "  A Channel  ",
    aliases: ["@a", "@a", ""] ,
  });
  check("a layout keeps only real tabs, once each, and always all of them",
    profile.tabOrder.length === P.ALL_TABS.length &&
    new Set(profile.tabOrder).size === P.ALL_TABS.length &&
    profile.tabOrder.indexOf("nonsense") === -1, profile.tabOrder.length);
  check("an impossible width is clamped",
    profile.playerWidthPercent > 0 && profile.playerWidthPercent <= 1,
    profile.playerWidthPercent);
  check("at least one tab stays visible",
    profile.tabOrder.some((t) => profile.tabVisibility[t]), profile.tabVisibility);
  check("the alias list is de-duplicated, empty entries included",
    profile.aliases.length === 1 && profile.aliases[0] === "@a", profile.aliases);
  check("the label is kept, so a list can name the channel",
    String(profile.label).trim() === "A Channel", profile.label);

  check("a layout is named after its label when it has one",
    P.profileDisplayName("UCaaaaaaaaaaaaaaaaaaaaaa", { label: "A Channel" }) === "A Channel",
    P.profileDisplayName("UCaaaaaaaaaaaaaaaaaaaaaa", { label: "A Channel" }));
  check("and after its id when it has none",
    P.profileDisplayName("UCaaaaaaaaaaaaaaaaaaaaaa", {}) === "UCaaaaaaaaaaaaaaaaaaaaaa",
    P.profileDisplayName("UCaaaaaaaaaaaaaaaaaaaaaa", {}));

  check("the built-in presets exist", P.builtInPresets().length >= 3, P.builtInPresets().length);
  const builtIn = P.builtInPresets().map((p) => p.name);
  check("they include the default layout", builtIn.indexOf("Default") !== -1, builtIn);

  const preset = P.builtInPresets()[1];
  const layout = P.presetLayout(preset, P.ALL_TABS);
  check("a preset resolves to a usable layout",
    Array.isArray(layout.tabOrder) && layout.tabOrder.length === P.ALL_TABS.length &&
    typeof layout.playerWidthPercent === "number", layout);

  const saved = await P.saveChannelProfiles({ UCbbbbbbbbbbbbbbbbbbbbbb: profile });
  check("a layout is stored under its channel id",
    !!saved.UCbbbbbbbbbbbbbbbbbbbbbb, Object.keys(saved));
  const reloaded = await P.loadChannelProfiles();
  check("and read back unchanged",
    reloaded.UCbbbbbbbbbbbbbbbbbbbbbb &&
    reloaded.UCbbbbbbbbbbbbbbbbbbbbbb.activeTab === "comments",
    reloaded.UCbbbbbbbbbbbbbbbbbbbbbb && reloaded.UCbbbbbbbbbbbbbbbbbbbbbb.activeTab);
  check("the preset store seeds the built-ins so they behave like saved ones",
    Object.keys(P.defaultPresetStore().items).length === P.builtInPresets().length,
    Object.keys(P.defaultPresetStore().items).length);
}

// ── 10. Backup and restore ────────────────────────────────────────────
section("Backup and restore:");
{
  const store = {
    ytspStorageMode: "permanent",
    ytspPrefs: {
      enabled: true, playerWidthPercent: 0.5,
      tabOrder: ["description", "comments", "dgg"],
      tabVisibility: { description: true, comments: true, dgg: true },
      rememberPerChannel: true, minSidebarWidth: 280, smoothResize: true,
    },
    ytspChannelProfiles: {
      UCaaaaaaaaaaaaaaaaaaaaaa: { playerWidthPercent: 0.6, activeTab: "comments" },
    },
  };
  const env = makePrefsEnv(store);
  const P = env.P;

  const backup = await P.buildBackup();
  check("a backup carries one file's worth of everything",
    ["prefs", "layouts", "presets", "storageMode", "version"].every((k) => k in backup),
    Object.keys(backup));
  check("its layouts are the channel layouts",
    !!backup.layouts.UCaaaaaaaaaaaaaaaaaaaaaa, Object.keys(backup.layouts));
  check("it does not contain the extension's cookie or session state",
    JSON.stringify(backup).indexOf("SECRET") === -1 &&
    !("ytspChannelProfiles" in backup) && !("ytspMemory" in backup),
    Object.keys(backup));

  const parsed = P.parseBackup(JSON.stringify(backup));
  check("a backup round-trips through JSON",
    parsed.ok === true && !!parsed.data.layouts, parsed);
  check("garbage is refused rather than applied",
    P.parseBackup("{not json").ok === false &&
    P.parseBackup("null").ok === false &&
    P.parseBackup(JSON.stringify([1, 2])).ok === false &&
    P.parseBackup(JSON.stringify({ nope: 1 })).ok === false);
  check("and a refusal says why, instead of throwing",
    typeof P.parseBackup("{not json").error === "string" &&
    typeof P.parseBackup(JSON.stringify({})).error === "string",
    P.parseBackup(JSON.stringify({})).error);

  // Merge: this browser's own global default is kept, the file's layouts are added.
  const merged = await P.applyBackup(
    {
      storageMode: "permanent",
      prefs: { playerWidthPercent: 0.9, tabOrder: ["comments"], rememberPerChannel: false },
      layouts: {
        UCcccccccccccccccccccccc: { playerWidthPercent: 0.3, activeTab: "comments" },
      },
    },
    { mode: "merge" }
  );
  check("merge adds the file's channel layout",
    !!store.ytspChannelProfiles.UCcccccccccccccccccccccc, Object.keys(store.ytspChannelProfiles));
  check("merge keeps the layout this browser already had",
    !!store.ytspChannelProfiles.UCaaaaaaaaaaaaaaaaaaaaaa);
  check("merge keeps this browser's global default",
    store.ytspPrefs.playerWidthPercent === 0.5, store.ytspPrefs.playerWidthPercent);
  check("the result reports counts, not contents",
    merged.mode === "merge" && merged.totalLayouts === 2 && merged.restoredLayouts === 1, merged);

  // Replace: the file becomes the truth.
  const replaced = await P.applyBackup(
    {
      storageMode: "permanent",
      prefs: { playerWidthPercent: 0.9, tabOrder: ["comments"], rememberPerChannel: false },
      layouts: { UCdddddddddddddddddddddd: { playerWidthPercent: 0.25, activeTab: "related" } },
    },
    { mode: "replace" }
  );
  check("replace drops the layouts the file does not have",
    !store.ytspChannelProfiles.UCaaaaaaaaaaaaaaaaaaaaaa &&
    !!store.ytspChannelProfiles.UCdddddddddddddddddddddd, Object.keys(store.ytspChannelProfiles));
  check("replace takes the file's global default",
    store.ytspPrefs.playerWidthPercent === 0.9, store.ytspPrefs.playerWidthPercent);
  check("replace reports one layout restored", replaced.totalLayouts === 1, replaced);

  // A restored file cannot un-do the schema marker and re-flip the default.
  check("an import stamps the schema version it came from",
    store.ytspSchemaVersion === 3, store.ytspSchemaVersion);
  check("the restored layout keeps its width and opening tab",
    store.ytspChannelProfiles.UCdddddddddddddddddddddd.playerWidthPercent === 0.25 &&
    store.ytspChannelProfiles.UCdddddddddddddddddddddd.activeTab === "related",
    store.ytspChannelProfiles.UCdddddddddddddddddddddd);
}

// ── 11. The pages that drive it ───────────────────────────────────────
section("Settings + popup wiring:");
{
  // Every element a page looks up has to exist in its markup, or a card is
  // silently dead — the failure mode of a merge like this one.
  ["popup", "options"].forEach((page) => {
    const js = read(page + ".js");
    const html = read(page + ".html");
    const looked = new Set(
      (js.match(/getElementById\("[\w-]+"\)/g) || [])
        .map((m) => m.replace(/getElementById\("|"\)/g, ""))
    );
    const present = new Set((html.match(/id="[\w-]+"/g) || []).map((m) => m.slice(4, -1)));
    const missing = [...looked].filter((id) => !present.has(id));
    check("every element " + page + ".js looks up exists in " + page + ".html",
      missing.length === 0, missing);
  });

  const popupHtml = read("popup.html");
  const popupJs = read("popup.js");
  const optionsHtml = read("options.html");

  // The settings page: layout memory out, channel layouts + presets + backup in.
  check("Settings has no Layout memory card left",
    optionsHtml.indexOf("<h2>Layout memory</h2>") === -1 &&
    optionsHtml.indexOf("memory-toggle") === -1);
  check("Settings offers channel layouts", optionsHtml.indexOf("<h2>Channel layouts</h2>") !== -1);
  check("Settings can edit the global default",
    optionsHtml.indexOf("Editing the global default") !== -1 &&
    optionsHtml.indexOf('id="btn-set-global"') !== -1);
  check("Settings offers layout presets", optionsHtml.indexOf("<h2>Layout presets</h2>") !== -1);
  check("Settings offers backup & restore",
    optionsHtml.indexOf("Backup &amp; restore") !== -1 &&
    optionsHtml.indexOf('id="btn-backup-export"') !== -1 &&
    optionsHtml.indexOf('id="btn-backup-replace"') !== -1 &&
    optionsHtml.indexOf('id="btn-backup-merge"') !== -1);
  check("Settings still remembers prefs per session or permanently",
    optionsHtml.indexOf('id="mode-session"') !== -1 &&
    optionsHtml.indexOf('id="mode-permanent"') !== -1);

  // The popup: the new card, the two glyphs that go with it, and the old ones intact.
  check("the popup has a channel layout card",
    popupHtml.indexOf("Channel layout</div>") !== -1 &&
    popupHtml.indexOf('id="btn-profile-save"') !== -1);
  check("and a capture-automatically switch", popupHtml.indexOf('id="remember-toggle"') !== -1);
  check("and the Tabs list can be pointed at the channel or the global default",
    popupHtml.indexOf('id="tabs-scope"') !== -1 &&
    popupHtml.indexOf('id="btn-save-global"') !== -1);
  check("the star glyph ships with Save layout for this channel",
    /id="btn-profile-save"[\s\S]{0,600}?<svg[\s\S]{0,400}?<polygon points="12 2/.test(popupHtml));
  check("the globe glyph ships with Set as global default",
    /id="btn-save-global"[\s\S]{0,600}?<svg[\s\S]{0,400}?<circle cx="12" cy="12" r="10"/.test(popupHtml));
  check("the popup still names the Dgg tab the way it was asked to",
    popupJs.indexOf("P.tabLabel(tab)") !== -1 &&
    popupHtml.indexOf("<strong>Dgg</strong>") !== -1 &&
    popupHtml.indexOf("into the Dgg tab") !== -1);
  check("the Dgg pull button and its handler are intact",
    popupHtml.indexOf('id="btn-dgg"') !== -1 &&
    popupJs.indexOf("ytsp-pull-dgg-chat") !== -1 &&
    popupJs.indexOf("DGG chat pulled into the Dgg tab") !== -1);
  check("the settings page names the Dgg tab too",
    read("options.js").indexOf("P.tabLabel(tab)") !== -1);

  // Pulling the chat has to write the layout the user is looking at.  Writing
  // the global default while a channel layout is active would leave the chip
  // hidden (the layer wins) and redefine the default the user set up.
  const dggJs = read("content/dgg.js");
  check("pulling the Dgg chat shows the chip in the layout in force, not the global default",
    dggJs.indexOf('YTSP.setTabVisibleHere("dgg", true)') !== -1, null);
  check("and the chat still opens when that write cannot be made",
    dggJs.indexOf("function () { return false; }).then(function () {") !== -1, null);
  check("the channel layouts define one per-channel setter for other modules to use",
    read("content/channel-profiles.js").indexOf("YTSP.setTabVisibleHere = function") !== -1);

  // Audio Defender is a feature of this build, not of the reference's: it has to
  // have survived the merge that brought the channel layouts in.
  check("the popup still has the Audio Defender controls",
    ["audio-enabled", "audio-preset", "audio-boost", "audio-boost-val", "audio-mono"]
      .every((id) => popupHtml.indexOf('id="' + id + '"') !== -1));
  check("and the popup still drives them",
    ["audioEnabled", "audioPreset", "audioBoost", "audioMono"]
      .every((name) => popupJs.indexOf("const " + name + " = document.getElementById") !== -1) &&
    popupJs.indexOf('const AUDIO_KEY = "tp_audio_settings"') !== -1 &&
    popupJs.indexOf("tp-audio-settings-changed") !== -1);
  check("the audio settings keep their own store, untouched by the layout prefs",
    popupJs.indexOf("P.loadChannelProfiles") !== -1 &&
    !/saveFull\([^)]*audio/i.test(popupJs));
  // The shield's stylesheet used to be injected by buildMenu(), which only runs
  // after the first hover: until then the unstyled div stretched to the top of
  // YouTube's control row and the icon sat visibly high, snapping into place
  // mid-hover.  The button has to be styled before it is inserted.
  const audioJs = read("content/audio.js");
  const buildBtn = audioJs.slice(
    audioJs.indexOf("function buildButton()"),
    audioJs.indexOf("function onBtnActivate")
  );
  check("the player shield is styled before it is inserted, not on first hover",
    buildBtn.indexOf("injectCss();") !== -1 &&
    buildBtn.indexOf("injectCss();") < buildBtn.indexOf('el("div", "tp_audio_btn")'),
    buildBtn.slice(0, 120));
  check("the reference's extra chat-window button did not come along",
    popupHtml.indexOf("btn-dgg-window") === -1 && popupJs.indexOf("btnDggWindow") === -1 &&
    popupHtml.indexOf("btn-dgg-alt") === -1);

  const manifest = JSON.parse(read("manifest.json"));
  const ytScript = (manifest.content_scripts || [])[0] || { js: [] };
  check("the page loads the channel-layout module",
    ytScript.js.indexOf("content/channel-profiles.js") !== -1);
  check("after prefs.js, which it reads its state from",
    ytScript.js.indexOf("content/prefs.js") < ytScript.js.indexOf("content/channel-profiles.js"));
  check("the page still loads the Audio Defender last",
    ytScript.js.indexOf("content/audio.js") !== -1);
  // An advertised icon that is missing, not a PNG, or not the size it claims is
  // simply invisible — on the toolbar and on the extensions page alike.
  const iconFiles = { 16: "icon16.png", 32: "icon32.png", 48: "icon48.png", 128: "icon128.png" };
  const iconProblems = [];
  Object.keys(iconFiles).forEach((size) => {
    const rel = "icons/" + iconFiles[size];
    if ((manifest.icons || {})[size] !== rel) iconProblems.push("icons[" + size + "]");
    if ((manifest.action.default_icon || {})[size] !== rel) {
      iconProblems.push("default_icon[" + size + "]");
    }
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) {
      iconProblems.push(rel + " missing");
      return;
    }
    const bytes = fs.readFileSync(full);
    if (bytes.slice(0, 8).toString("hex") !== "89504e470d0a1a0a") {
      iconProblems.push(rel + " is not a PNG");
      return;
    }
    const w = bytes.readUInt32BE(16);
    const h = bytes.readUInt32BE(20);
    if (w !== Number(size) || h !== Number(size)) {
      iconProblems.push(rel + " is " + w + "x" + h);
    }
  });
  check("every advertised icon exists, is a PNG and is the size it claims",
    iconProblems.length === 0, iconProblems);

  // The module graph.  A merge like this one breaks in exactly one way: a page
  // module calls an API that lives in a file that did not come across.
  const sources = fs.readdirSync(path.join(ROOT, "content"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => read("content/" + f))
    .concat([read("shared/prefs-lib.js"), read("shared/dgg-session.js"), read("shared/dgg-mentions.js")]);
  const defined = new Set();
  const referenced = new Set();
  sources.forEach((src) => {
    (src.match(/YTSP\.[A-Za-z0-9_]+\s*=/g) || []).forEach((m) => defined.add(m.replace(/\s*=$/, "")));
    (src.match(/YTSP\.[A-Za-z0-9_]+/g) || []).forEach((m) => referenced.add(m));
  });
  const dangling = [...referenced].filter((name) => !defined.has(name));
  check("every YTSP API the page modules call is defined by one of them",
    dangling.length === 0, dangling);
  check("the page-side channel-layout module is loaded where the others are",
    fs.existsSync(path.join(ROOT, "content/channel-profiles.js")) &&
    read("content/index.js").indexOf("setupChannelProfileMessageListener") !== -1);
  check("and navigation resolves a layout per video",
    read("content/navigation.js").indexOf("resolveChannelProfileForCurrentVideo") !== -1 &&
    read("content/navigation.js").indexOf("clearChannelProfile") !== -1);

  const worker = read("background.js");
  check("the worker loads the shared schema so migrations cannot drift",
    worker.indexOf('importScripts("shared/prefs-lib.js")') !== -1);
  check("the worker folds the old memory store into layouts",
    worker.indexOf("migrateMemoryToChannelLayouts") !== -1 &&
    worker.indexOf("migrateLayoutMemory()") !== -1);
  check("the worker runs the schema migration on install, startup and wake",
    (worker.match(/migrateSchema\(\)/g) || []).length >= 3, (worker.match(/migrateSchema\(\)/g) || []).length);

  // ── 12. The popup's Tabs switches, against the page that owns the layer ──
  //
  // While auto-remembering is off an edit applies to a layer that
  // is never stored, so the store still holds this channel's older layout.  The
  // panel shows the live one; a switch that read the stored one disagreed with
  // what the user could see and snapped back the moment it was flipped.
  section("Popup tab switches:");
  {
    const copy = (v) => JSON.parse(JSON.stringify(v));
    const P0 = makePrefsEnv({}).P;
    const base = P0.defaultPrefs();
    const hidden = Object.assign({}, base.tabVisibility, { dgg: false });
    const shown = Object.assign({}, base.tabVisibility, { dgg: true });
    const storedLayout = {
      tabOrder: base.tabOrder.slice(),
      tabVisibility: hidden,
      playerWidthPercent: 0.6,
      activeTab: "description",
      draft: false,
      updatedAt: 1,
    };
    const liveLayout = {
      tabOrder: base.tabOrder.slice(),
      tabVisibility: shown,
      playerWidthPercent: 0.6,
      activeTab: "description",
      draft: true,
    };
    const seed = () => ({
      ytspPrefs: Object.assign({}, base, { tabVisibility: hidden }),
      ytspChannelProfiles: { [POPUP_CHANNEL_KEY]: copy(storedLayout) },
    });

    // (a) The panel is showing the chat this session; the switch has to say so.
    const showing = makePopupEnv({ storage: seed(), remembering: false, live: copy(liveLayout) });
    await settle();
    check("a Tabs switch reads the layout the page is showing, not this channel's stored one",
      showing.row("dgg") && showing.row("dgg").checked === true,
      showing.row("dgg") && showing.row("dgg").checked);
    check("and the other rows come with it",
      showing.row("chat") && showing.row("chat").checked === true);

    // (b) The reported bug, start to finish: flip Dgg on and read the switch.
    const flipping = makePopupEnv({ storage: seed(), remembering: false, live: null });
    await settle();
    check("Dgg reads off while the panel has it hidden",
      flipping.row("dgg") && flipping.row("dgg").checked === false,
      flipping.row("dgg") && flipping.row("dgg").checked);
    flipping.setTab("dgg", true);
    await settle();
    check("flipping Dgg on does not flip itself back off",
      flipping.row("dgg") && flipping.row("dgg").checked === true,
      flipping.row("dgg") && flipping.row("dgg").checked);
    check("the change reaches the page, as this session's layer",
      flipping.page.applied.length === 1 &&
        flipping.page.applied[0].tabVisibility.dgg === true &&
        !!flipping.page.live && flipping.page.live.tabVisibility.dgg === true,
      { applied: flipping.page.applied.length, live: !!flipping.page.live });
    check("and editing a channel's tabs still leaves the global default alone",
      flipping.storage.ytspPrefs.tabVisibility.dgg === false,
      flipping.storage.ytspPrefs.tabVisibility.dgg);

    // (c) With auto-remembering on the same edit belongs in the store, and the
    //     rows have to follow it there.
    const remembering = makePopupEnv({ storage: seed(), remembering: true, live: null });
    await settle();
    remembering.setTab("dgg", true);
    await settle();
    check("with auto-remembering on, the edit lands in this channel's layout",
      !!remembering.page.stored[POPUP_CHANNEL_KEY] &&
        remembering.page.stored[POPUP_CHANNEL_KEY].tabVisibility.dgg === true,
      remembering.page.stored[POPUP_CHANNEL_KEY] &&
        remembering.page.stored[POPUP_CHANNEL_KEY].tabVisibility.dgg);
    check("and the switch follows it",
      remembering.row("dgg") && remembering.row("dgg").checked === true,
      remembering.row("dgg") && remembering.row("dgg").checked);
  }
}
}

// ── 12. Manifest wiring ──────────────────────────────────────────────
section("Manifest:");
{
  check("cookies permission requested", (MANIFEST.permissions || []).indexOf("cookies") !== -1);
  check("storage permission kept", (MANIFEST.permissions || []).indexOf("storage") !== -1);
  check("destiny.gg host permission covers the registrable domain",
    (MANIFEST.host_permissions || []).indexOf("https://*.destiny.gg/*") !== -1);
  const frameScript = (MANIFEST.content_scripts || []).find(
    (cs) => (cs.matches || []).some((m) => /destiny\.gg/.test(m))
  );
  check("a content script targets destiny.gg frames", !!frameScript);
  check("the frame script runs in all frames", frameScript && frameScript.all_frames === true);
  check("the frame script runs at document_start", frameScript && frameScript.run_at === "document_start");
  check("the frame script loads the shared session module before itself",
    frameScript &&
      frameScript.js.indexOf("shared/dgg-session.js") !== -1 &&
      frameScript.js.indexOf("shared/dgg-session.js") < frameScript.js.indexOf("content/dgg-frame.js"));
  check("the frame script loads the mention module before itself",
    frameScript &&
      frameScript.js.indexOf("shared/dgg-mentions.js") !== -1 &&
      frameScript.js.indexOf("shared/dgg-mentions.js") < frameScript.js.indexOf("content/dgg-frame.js"));
  const ytScript = (MANIFEST.content_scripts || []).find(
    (cs) => (cs.matches || []).some((m) => /youtube\.com/.test(m)) && (cs.js || []).indexOf("content/dgg.js") !== -1
  );
  check("the YouTube page script loads the shared session module before dgg.js",
    ytScript &&
      ytScript.js.indexOf("shared/dgg-session.js") !== -1 &&
      ytScript.js.indexOf("shared/dgg-session.js") < ytScript.js.indexOf("content/dgg.js"));
}

// ── 13. End-to-end through the real service worker ───────────────────
async function integration() {
  section("Service worker end-to-end:");
  const s = createChromeStub();
  const box = buildSandbox(s);
  loadModule(box, "shared/dgg-session.js");
  loadModule(box, "background.js");

  const session = {
    name: "session", value: "SECRET-TOKEN-123", domain: ".destiny.gg", hostOnly: false,
    path: "/", secure: true, httpOnly: true, sameSite: "lax", session: false, expirationDate: 1900000000,
  };
  const ui = {
    name: "ui", value: "dark", domain: "www.destiny.gg", hostOnly: true,
    path: "/", secure: true, httpOnly: false, sameSite: "unspecified", session: true,
  };
  const insecure = {
    name: "insecure", value: "x", domain: ".destiny.gg", hostOnly: false,
    path: "/", secure: false, httpOnly: false, sameSite: "lax",
  };
  const other = {
    name: "keep", value: "mine", domain: ".example.com", hostOnly: false,
    path: "/", secure: true, httpOnly: false, sameSite: "lax",
  };
  s.jars[""] = [Object.assign({}, session), Object.assign({}, ui), Object.assign({}, insecure), Object.assign({}, other)];

  // Startup sync: rewrite the unpartitioned jar in place.
  s.runtime.onStartup.listeners.forEach((fn) => fn());
  check("startup asks for a session sync", pendingTimers() === 1);
  flushTimers();
  await new Promise((r) => setTimeout(r, 20));

  const jar = s.jars[""];
  const sSession = jar.find((c) => c.name === "session");
  const sUi = jar.find((c) => c.name === "ui");
  check("session cookie is now cross-site eligible", sSession && sSession.sameSite === "no_restriction");
  check("session cookie stays httpOnly", sSession && sSession.httpOnly === true);
  check("session cookie value is untouched", sSession && sSession.value === "SECRET-TOKEN-123");
  check("session cookie expiry is untouched", sSession && sSession.expirationDate === 1900000000);
  check("session cookie stays a domain cookie", sSession && sSession.domain === ".destiny.gg" && sSession.hostOnly === false);
  check("host-only cookie stays host-only", sUi && sUi.hostOnly === true && sUi.domain === "www.destiny.gg");
  check("host-only cookie is eligible too", sUi && sUi.sameSite === "no_restriction");
  const insecureAfter = jar.find((c) => c.name === "insecure");
  check("non-Secure cookie is left alone", insecureAfter && insecureAfter.sameSite === "lax");
  const otherAfter = jar.find((c) => c.name === "keep");
  check("cookies outside destiny.gg are untouched", otherAfter && otherAfter.sameSite === "lax");
  check("our own writes scheduled no further sync", pendingTimers() === 0);

  // The frame asks for the session; the worker aims a copy at the frame's jar.
  s.cookies._framePartitionKey = { topLevelSite: "https://youtube.com" };
  const syncResponse = await sendMessage(s, { type: "ytsp-dgg-session-sync" }, {
    tab: { id: 1, url: "https://www.youtube.com/watch?v=abc" },
    frameId: 0,
  });
  check("sync response reports success", syncResponse && syncResponse.ok === true);
  check("sync response reports booleans and counts only",
    syncResponse &&
      typeof syncResponse.ok === "boolean" &&
      typeof syncResponse.found === "number" &&
      typeof syncResponse.copied === "number");
  const framedJar = s.jars["https://youtube.com"] || [];
  const copy = framedJar.find((c) => c.name === "session");
  check("a session copy exists in the frame's jar", !!copy);
  check("the copy is cross-site eligible", copy && copy.sameSite === "no_restriction");
  check("the copy keeps httpOnly", copy && copy.httpOnly === true);
  check("the copy keeps the domain scope", copy && copy.domain === ".destiny.gg" && copy.hostOnly === false);

  // The frame's own document gets values for non-httpOnly cookies only.
  const frameResponse = await sendMessage(s, { type: "ytsp-dgg-frame-session" }, {
    tab: { id: 1, url: "https://www.youtube.com/watch?v=abc" },
    frameId: 3,
    url: "https://www.destiny.gg/embed/chat",
  });
  check("frame response succeeded", frameResponse && frameResponse.ok === true);
  const names = (frameResponse.cookies || []).map((c) => c.name);
  check("frame is given the non-httpOnly cookie", names.indexOf("ui") !== -1);
  check("httpOnly cookie values never reach the frame", names.indexOf("session") === -1);
  check("frame payload count matches", frameResponse.count === names.length);

  // A fresh login must re-trigger exactly one sync, and never loop.
  s.cookies.set({
    url: "https://destiny.gg/",
    domain: ".destiny.gg",
    name: "session",
    value: "ROTATED-TOKEN",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    _external: true,
  }, () => {});
  check("a rotated Lax cookie schedules exactly one resync", pendingTimers() === 1);
  flushTimers();
  await new Promise((r) => setTimeout(r, 20));
  const rotated = (s.jars[""] || []).find((c) => c.name === "session");
  check("the rotated token is made eligible", rotated && rotated.sameSite === "no_restriction");
  check("the rotated token value is preserved", rotated && rotated.value === "ROTATED-TOKEN");
  check("the rewrite itself schedules no further sync", pendingTimers() === 0);

  const allLogs = s.logLines.join("\n");
  check("no cookie value is ever logged", allLogs.indexOf("SECRET-TOKEN-123") === -1 && allLogs.indexOf("ROTATED-TOKEN") === -1);
  check("no cookie value is ever logged (other values)", allLogs.indexOf("dark") === -1);

  // A mention inside the chat frame reaches the tab that owns the badge — the
  // frame cannot paint anything in a panel it is not allowed to touch.
  await sendMessage(s, { type: "ytsp-dgg-mention" }, { tab: { id: 42 }, frameId: 3 });
  check("a mention is relayed to the tab the chat frame lives in",
    s.toTabs.length === 1 && s.toTabs[0].tabId === 42 &&
      s.toTabs[0].message.type === "ytsp-dgg-mention", s.toTabs);
  check("the relayed mention is a count and nothing about the chat",
    s.toTabs.length === 1 && Object.keys(s.toTabs[0].message).join(",") === "type",
    s.toTabs[0] && Object.keys(s.toTabs[0].message));

  await sendMessage(s, { type: "ytsp-dgg-mentions-seen" }, { tab: { id: 42 }, frameId: 3 });
  check("a read travels the same way, so the badge can be cleared",
    s.toTabs.length === 2 && s.toTabs[1].message.type === "ytsp-dgg-mentions-seen",
    s.toTabs);

  await sendMessage(s, { type: "ytsp-dgg-mention" }, { tab: { id: 42 }, frameId: 3 });
  await sendMessage(s, { type: "ytsp-dgg-mention" }, {});
  check("a frame with no tab behind it is relayed nowhere",
    s.toTabs.length === 3, s.toTabs.length);
}

function sendMessage(stubs, message, sender) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    stubs.runtime.onMessage.listeners.forEach((fn) => {
      try {
        fn(message, sender, finish);
      } catch (_) {}
    });
    setTimeout(() => finish(undefined), 200);
  });
}

(async function main() {
  try {
    await layoutStoreAndPages();
    await integration();
  } catch (err) {
    failures++;
    console.error("  FAIL integration threw: " + (err && err.stack ? err.stack : err));
  }
  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})();
