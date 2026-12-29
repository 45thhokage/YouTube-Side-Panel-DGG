"use strict";
/** Scrolling the tab row must stick; only a resized panel brings the open tab back. */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");

let resized = null;
const context = vm.createContext({
  window: {},
  document: { documentElement: { style: { setProperty() {} } }, querySelector: () => null },
  setTimeout: () => 1, clearTimeout() {},
  ResizeObserver: class { constructor(fn) { resized = fn; } observe() {} },
});
for (const file of ["content/core.js", "content/panels.js", "content/tabs.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context, { filename: file });
}
const YTSP = context.window.YTSP;
const node = (extra) => ({
  on: {}, addEventListener(name, fn) { this.on[name] = fn; },
  classList: { set: new Set(), toggle(n, v) { v ? this.set.add(n) : this.set.delete(n); }, contains(n) { return this.set.has(n); } },
  ...extra,
});
const bar = node({ offsetWidth: 450 });
const strip = node({
  scrollLeft: 0, scrollWidth: 600, clientWidth: 450,
  getBoundingClientRect: () => ({ left: 0, right: bar.offsetWidth }),
});
Object.assign(YTSP.dom, {
  tabBar: bar, tabScroll: strip, tabNavLeft: node(), tabNavRight: node(),
  tabBtns: { description: { getBoundingClientRect: () => ({ left: 10 - strip.scrollLeft, right: 90 - strip.scrollLeft }) } },
});
YTSP.state.activeTab = "description";
YTSP.setupTabBarScroll();

strip.on.wheel({ deltaY: 120, deltaX: 0, preventDefault() {} });
assert.equal(strip.scrollLeft, 120, "the wheel scrolls the row");
resized();
assert.equal(strip.scrollLeft, 120, "the edge arrow's padding does not scroll it back");
bar.offsetWidth = 300;
resized();
assert.ok(strip.scrollLeft < 20, "a resized panel brings the open tab back into view");

console.log("Tab scroll checks passed.");
