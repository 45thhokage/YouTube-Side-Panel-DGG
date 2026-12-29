"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");

function harness(sourceDir = path.join(root, "content")) {
  const frames = new Map();
  const counts = { layouts: 0, resizes: 0, saves: 0 };
  let nextFrame = 0;
  let now = 1000;
  let savedWidth;
  // Model a player that updates its inner video only on a resize event.
  // Container CSS alone must not be mistaken for a successful live resize.
  let videoWidth = 600;
  const classList = () => {
    const values = new Set();
    return { add: v => values.add(v), remove: v => values.delete(v), contains: v => values.has(v) };
  };
  const body = { style: {}, classList: classList(), setAttribute() {}, removeAttribute() {} };
  const player = { style: {}, get offsetHeight() { return YTSP.state.playerWidth * 9 / 16; } };
  const context = vm.createContext({
    window: {
      innerHeight: 900,
      dispatchEvent() {
        counts.resizes++;
        videoWidth = YTSP.state.playerWidth;
        YTSP.applyLayout();
      },
    },
    document: {
      body, documentElement: { clientWidth: 1200 },
      querySelector: selector => selector === "#player.ytd-watch-flexy" ? player : null,
    },
    Event: class {}, Date: { now: () => now },
    setTimeout: () => 1, clearTimeout() {},
    requestAnimationFrame(fn) { const id = ++nextFrame; frames.set(id, fn); return id; },
    cancelAnimationFrame: id => frames.delete(id),
  });
  vm.runInContext(fs.readFileSync(path.join(root, "content/core.js"), "utf8"), context);
  const YTSP = context.window.YTSP;
  Object.assign(YTSP.state, { isOnWatchPage: true, playerWidth: 600, playerWidthPercent: 0.5 });
  YTSP.prefsState = { minSidebarWidth: 280 };
  YTSP.tabConfig = { description: { zone: "below" } };
  YTSP.applyTabVisibility = () => { counts.layouts++; };
  YTSP.getPanelsContainer = () => null;
  YTSP.isExtensionEnabled = () => YTSP.state.enabled;
  YTSP.saveWidth = (percent) => { counts.saves++; savedWidth = percent ?? YTSP.state.playerWidthPercent; };
  Object.assign(YTSP.dom, {
    style: {}, tabBar: { style: {} },
    resizeBar: { style: {}, classList: classList(), setPointerCapture() {}, releasePointerCapture() {} },
  });
  for (const file of ["layout.js", "drag.js"]) {
    vm.runInContext(fs.readFileSync(path.join(sourceDir, file), "utf8"), context);
  }
  const event = (x, extra = {}) => Object.assign({
    clientX: x, button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {},
  }, extra);
  return {
    YTSP, counts, body, frames,
    start: () => YTSP.onResizeStart(event(600)),
    move: (x, extra) => YTSP.onResizeMove(event(x, extra)),
    end: () => YTSP.onResizeEnd(event(600)),
    tick: ms => { now += ms; },
    savedWidth: () => savedWidth,
    videoWidth: () => videoWidth,
    frame() { const due = [...frames.values()]; frames.clear(); due.forEach(fn => fn()); },
  };
}

function measure(sourceDir) {
  const h = harness(sourceDir);
  h.start();
  for (let frame = 0; frame < 30; frame++) {
    for (let move = 1; move <= 4; move++) h.move(600 + frame * 4 + move);
    h.frame();
  }
  h.end();
  console.log(JSON.stringify(h.counts));
}

if (process.argv[2] === "--measure") {
  measure(process.argv[3]);
} else {
  const burst = harness();
  burst.start();
  burst.move(620); burst.move(640); burst.move(660);
  assert.equal(burst.counts.layouts, 0, "pointer events should not perform layout synchronously");
  assert.equal(burst.frames.size, 1, "only one layout is queued per frame");
  burst.frame();
  assert.equal(burst.counts.layouts, 1);
  assert.equal(burst.YTSP.state.playerWidth, 660, "frame uses the most recent pointer position");
  assert.equal(burst.counts.resizes, 1, "notify YouTube on each rendered drag frame");
  assert.equal(burst.videoWidth(), 660, "inner video must follow the divider before release");
  burst.move(680);
  burst.end();
  assert.equal(burst.YTSP.state.playerWidth, 680, "release commits the pending position");
  assert.equal(burst.savedWidth(), 680 / 1200);
  assert.equal(burst.counts.resizes, 2, "notify the player of its final size on release");
  assert.equal(burst.videoWidth(), 680);
  assert.equal(burst.counts.saves, 1);
  assert.equal(burst.body.style.cursor, "");
  const finalLayouts = burst.counts.layouts;
  burst.frame(); burst.end();
  assert.equal(burst.counts.layouts, finalLayouts, "no stale frame or lost-capture update after release");
  assert.equal(burst.counts.saves, 1);

  const returnToStart = harness();
  returnToStart.start(); returnToStart.move(680); returnToStart.frame();
  returnToStart.move(600); returnToStart.end();
  assert.equal(returnToStart.YTSP.state.playerWidth, 600);
  assert.match(returnToStart.YTSP.dom.style.textContent, /width: 600px !important/,
    "returning to the start before release must still commit the pending width");
  assert.equal(returnToStart.counts.resizes, 2);
  assert.equal(returnToStart.videoWidth(), 600);

  const limits = harness();
  limits.start(); limits.move(-500); limits.frame();
  assert.equal(limits.YTSP.state.playerWidth, 320);
  limits.move(2000); limits.frame();
  const maxWidth = limits.YTSP.maxPlayerWidthForViewport(1200);
  assert.equal(limits.YTSP.state.playerWidth, maxWidth);
  const atLimit = limits.counts.layouts;
  limits.move(2200); limits.frame();
  assert.equal(limits.counts.layouts, atLimit, "no redundant layout when already at the width limit");
  limits.end();

  const snap = harness();
  snap.start(); snap.move(710, { shiftKey: true }); snap.frame();
  assert.equal(snap.YTSP.state.playerWidth, 720);
  assert.ok(snap.YTSP.dom.resizeBar.classList.contains("snapping"));
  snap.move(713); snap.frame();
  assert.equal(snap.YTSP.state.playerWidth, 713);
  assert.ok(!snap.YTSP.dom.resizeBar.classList.contains("snapping"));
  snap.end();

  const reset = harness();
  reset.start(); reset.end(); reset.tick(100); reset.start(); reset.end();
  // 75% of 1200 is 900, which would leave the sidebar short of its 280px floor.
  assert.equal(reset.YTSP.state.playerWidth, 890, "double click resets to 75%, within the sidebar floor");
  assert.equal(reset.savedWidth(), 0.75, "and stores the default itself, not the clamped width");
  assert.equal(reset.counts.saves, 2);
  const disabled = harness();
  disabled.YTSP.state.enabled = false;
  disabled.start(); disabled.move(700); disabled.frame(); disabled.end();
  assert.equal(disabled.counts.layouts, 0);
  assert.equal(disabled.counts.saves, 0);
  console.log("Drag resize checks passed.");
}
