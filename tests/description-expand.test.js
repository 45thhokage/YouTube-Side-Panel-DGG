"use strict";
/**
 * Expanding the description must only ever click the description's own
 * expander.  #below also holds the comments, whose "Read more" buttons match
 * the same selectors; a page-wide search clicked those instead.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");

function button(label, visible = true) {
  const b = {
    clicks: 0,
    textContent: label,
    offsetParent: visible ? {} : null,
    getAttribute: () => null,
    click() { b.clicks++; },
  };
  return b;
}

function harness({ metadata }) {
  const commentButton = button("more");
  const queried = [];
  const document = {
    documentElement: { style: { setProperty() {} } },
    querySelector(selector) {
      queried.push(selector);
      // The comments are reachable from #below, never from the description.
      if (selector === "#below" || selector === "#below.ytd-watch-flexy, #below") {
        return { querySelector: () => commentButton, querySelectorAll: () => [commentButton] };
      }
      return /ytd-watch-metadata$/.test(selector) ? metadata : null;
    },
  };
  const context = vm.createContext({ window: {}, document, setTimeout: () => 1, clearTimeout() {} });
  vm.runInContext(fs.readFileSync(path.join(root, "content/core.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(root, "content/tabs.js"), "utf8"), context);
  return { YTSP: context.window.YTSP, commentButton };
}

function scope(found, all = []) {
  return {
    querySelector: selector => found[selector] || null,
    querySelectorAll: () => all,
  };
}

{
  const expand = button("...more");
  const h = harness({ metadata: scope({ "#description-inner #expand": expand }) });
  h.YTSP.autoExpandDescription();
  assert.equal(expand.clicks, 1, "the description's own expander is clicked");
  assert.equal(h.commentButton.clicks, 0);
}

{
  // Already expanded: the expander is hidden, and nothing else may be clicked.
  const expand = button("...more", false);
  const h = harness({ metadata: scope({ "#description-inner #expand": expand }) });
  h.YTSP.autoExpandDescription();
  assert.equal(expand.clicks, 0);
  assert.equal(h.commentButton.clicks, 0, "a comment's button is never a fallback");
}

{
  // Description not on the page yet: do nothing rather than search wider.
  const h = harness({ metadata: null });
  h.YTSP.autoExpandDescription();
  assert.equal(h.commentButton.clicks, 0);
}

{
  // Fallback by label stays inside the description too.
  const more = button("more");
  const h = harness({ metadata: scope({}, [button("Share"), more]) });
  h.YTSP.autoExpandDescription();
  assert.equal(more.clicks, 1);
  assert.equal(h.commentButton.clicks, 0);
}

{
  const expand = button("...more");
  const h = harness({ metadata: scope({ "#description-inner #expand": expand }) });
  h.YTSP.state.activeTab = "comments";
  h.YTSP.autoExpandDescription();
  assert.equal(expand.clicks, 0, "a late timer does nothing once the user left the tab");
}

console.log("Description expand checks passed.");
