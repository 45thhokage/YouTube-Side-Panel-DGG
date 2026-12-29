"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function harness(pathname = "/watch") {
  const timers = new Map();
  const observers = [];
  const events = {};
  const watch = {};
  let timerId = 0;
  let resolveProfile;
  let applications = 0;
  let removals = 0;
  let enabled = true;
  const profile = new Promise(resolve => { resolveProfile = resolve; });
  const location = { pathname, href: "https://www.youtube.com" + pathname };
  const YTSP = {
    constants: { NAV_DEBOUNCE_MS: 300, LAYOUT_DEBOUNCE_MS: 300 },
    state: { isOnWatchPage: false, isFullscreen: false, activeTab: "description" },
    dom: {}, observers: {},
    getVideoId: () => "first-video",
    isExtensionEnabled: () => enabled,
    waitForElement: fn => {
      const element = fn();
      assert.equal(element, watch, "startup must not wait for the missing description");
      return Promise.resolve(element);
    },
    applyLayout: () => { applications++; },
    removeLayout: () => { removals++; },
    autoExpandDescription() {},
    resolveChannelProfileForCurrentVideo: () => profile,
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../content/navigation.js"), "utf8"), {
    window: { YTSP, addEventListener() {} }, location,
    history: { pushState() {}, replaceState() {} },
    document: {
      querySelector: selector => selector === "ytd-watch-flexy" ? watch : null,
      documentElement: {},
      addEventListener: (name, fn) => { events[name] = fn; },
    },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {}
      disconnect() {}
    },
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  return {
    YTSP, location, observers, events, resolveProfile,
    applications: () => applications, removals: () => removals,
    disable: () => { enabled = false; },
    flush(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms === ms) { timers.delete(id); timer.fn(); }
      }
    },
  };
}

async function settle() { for (let i = 0; i < 6; i++) await Promise.resolve(); }

async function main() {
  const cold = harness();
  cold.YTSP.checkWatchPage();
  await settle();
  assert.equal(cold.applications(), 1, "show layout before channel settings resolve");
  cold.flush(0);
  assert.equal(cold.applications(), 1, "pending channel settings do not block the visible layout");
  cold.resolveProfile(true);
  await settle();
  assert.equal(cold.applications(), 2, "refresh after channel settings settle");
  assert.equal(cold.YTSP.state.profileResolvedVideoId, "first-video");

  for (const trigger of ["event", "observer"]) {
    const spa = harness("/");
    if (trigger === "event") spa.YTSP.setupNavigationListener();
    else spa.YTSP.setupPagePresenceObserver();
    spa.location.pathname = "/watch";
    if (trigger === "event") spa.events["yt-navigate-finish"]();
    else spa.observers[0].callback();
    await settle();
    assert.equal(spa.applications(), 1, `${trigger} activates without a debounce delay`);
    spa.flush(0);
    spa.location.pathname = "/";
    spa.YTSP.checkWatchPage();
    const before = spa.applications();
    spa.resolveProfile(true);
    await settle();
    assert.equal(spa.applications(), before, "late completion cannot reopen layout after leaving watch");
    assert.equal(spa.removals(), 1);
  }

  const disabled = harness();
  disabled.disable();
  disabled.YTSP.checkWatchPage();
  await settle();
  assert.equal(disabled.applications(), 0, "disabled extension stays inactive");
  console.log("Navigation startup checks passed.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
