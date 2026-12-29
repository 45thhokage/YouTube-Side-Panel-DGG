"use strict";
/**
 * A layout pass that changes nothing must cost nothing.
 *
 * applyLayout runs whenever the watch page changes.  When each pass rewrote
 * the stylesheet and fired a synthetic resize, YouTube re-measured its player,
 * which changed the page, which ran the next pass — the page crawled after a
 * few videos.  These checks fail if that loop can come back.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");

function counted(initial = {}) {
  const values = Object.assign({}, initial);
  let writes = 0;
  const proxy = new Proxy(values, {
    set(target, key, value) { writes++; target[key] = value; return true; },
  });
  return { proxy, writes: () => writes };
}

function layoutHarness() {
  const counts = { resizes: 0 };
  const sheet = counted();
  const playerStyle = counted();
  const barStyle = counted();
  const tabStyle = counted();
  const body = {
    style: {}, setAttribute() {}, removeAttribute() {},
    classList: { add() {}, remove() {} },
  };
  const player = { style: playerStyle.proxy, offsetHeight: 400 };
  const context = vm.createContext({
    window: { innerHeight: 900, dispatchEvent() { counts.resizes++; } },
    document: {
      body, documentElement: { clientWidth: 1200 },
      querySelector: selector => selector === "#player.ytd-watch-flexy" ? player : null,
    },
    Event: class {}, setTimeout: () => 1, clearTimeout() {},
    requestAnimationFrame: () => 1,
  });
  vm.runInContext(fs.readFileSync(path.join(root, "content/core.js"), "utf8"), context);
  const YTSP = context.window.YTSP;
  Object.assign(YTSP.state, { isOnWatchPage: true, playerWidthPercent: 0.5 });
  YTSP.prefsState = { minSidebarWidth: 280 };
  YTSP.tabConfig = { description: { zone: "below" } };
  YTSP.applyTabVisibility = () => {};
  YTSP.getPanelsContainer = () => null;
  YTSP.isExtensionEnabled = () => true;
  Object.assign(YTSP.dom, {
    style: sheet.proxy, tabBar: { style: tabStyle.proxy }, resizeBar: { style: barStyle.proxy },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "content/layout.js"), "utf8"), context);
  const writes = () => sheet.writes() + playerStyle.writes() + barStyle.writes() + tabStyle.writes();
  return { YTSP, counts, writes, sheetWrites: sheet.writes };
}

// ── layout.js: repeat passes are free ─────────────────────────────
{
  const h = layoutHarness();
  h.YTSP.applyLayout();
  assert.equal(h.sheetWrites(), 1, "first pass writes the stylesheet");
  assert.equal(h.counts.resizes, 1, "first pass tells the player its size");

  const writes = h.writes();
  for (let i = 0; i < 50; i++) h.YTSP.applyLayout();
  assert.equal(h.writes(), writes, "an unchanged pass writes no styles at all");
  assert.equal(h.counts.resizes, 1, "an unchanged pass fires no synthetic resize");

  h.YTSP.applyLayout({ kick: true });
  assert.equal(h.counts.resizes, 2, "a new video can still ask the player to re-measure");
  assert.equal(h.sheetWrites(), 1, "...without rewriting the stylesheet");

  h.YTSP.state.playerWidthPercent = 0.6;
  h.YTSP.applyLayout();
  assert.equal(h.sheetWrites(), 2, "a real change is still applied");
  assert.equal(h.counts.resizes, 3);

  h.YTSP.removeLayout();
  h.YTSP.applyLayout();
  assert.equal(h.counts.resizes, 4, "re-applying after a teardown starts from scratch");
}

// ── navigation.js: page churn does not schedule layout passes ─────
{
  const timers = new Map();
  const observers = [];
  let timerId = 0;
  let applications = 0;
  const watch = {};
  const YTSP = {
    constants: { NAV_DEBOUNCE_MS: 300, LAYOUT_DEBOUNCE_MS: 300 },
    state: { isOnWatchPage: false, isFullscreen: false, activeTab: "comments" },
    dom: {}, observers: {},
    getVideoId: () => "video-1",
    isExtensionEnabled: () => true,
    waitForElement: fn => Promise.resolve(fn()),
    applyLayout: () => { applications++; },
    removeLayout() {},
    autoExpandDescription() {},
    resolveChannelProfileForCurrentVideo: () => Promise.resolve(false),
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, "content/navigation.js"), "utf8"), {
    window: { YTSP, addEventListener() {} },
    location: { pathname: "/watch", href: "https://www.youtube.com/watch" },
    history: { pushState() {}, replaceState() {} },
    document: {
      body: { hasAttribute: () => true },
      querySelector: selector => selector === "ytd-watch-flexy" ? watch : null,
      documentElement: {}, addEventListener() {},
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {}
      disconnect() {}
    },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  const flushAll = () => {
    for (let guard = 0; guard < 20 && timers.size; guard++) {
      for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); }
    }
  };
  const inside = selectorHit => ({ target: { closest: () => selectorHit ? {} : null } });

  (async () => {
    YTSP.setupPagePresenceObserver();
    YTSP.checkWatchPage();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    flushAll();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    flushAll();
    const settled = applications;
    assert.ok(settled >= 1, "the layout is applied on arrival");

    const presence = observers[0];
    const dom = YTSP.observers.dom;
    assert.ok(dom, "the watch-page observer is running");

    // Player controls, comment rows, our own nodes: nothing to re-lay-out.
    for (let i = 0; i < 100; i++) {
      dom.callback([inside(true), inside(true)]);
      presence.callback();
      flushAll();
    }
    assert.equal(applications, settled, "churn inside the player or the lists triggers no layout pass");
    assert.equal(YTSP.observers.dom, dom, "and the observer is not torn down and rebuilt");

    // A section arriving elsewhere on the page still does.
    dom.callback([inside(true), inside(false)]);
    flushAll();
    assert.equal(applications, settled + 1, "a relevant change still triggers exactly one pass");

    console.log("Layout idempotence checks passed.");
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
