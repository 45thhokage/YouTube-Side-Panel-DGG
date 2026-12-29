"use strict";
/**
 * Which transcript panel wins, and when a tab says it has nothing to show.
 * YouTube keeps the retired transcript panel in the page next to the current
 * one; its request fails, so showing it spins forever.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.join(__dirname, "..");

const run = (context, file) =>
  vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), context, { filename: file });

function panel(id, segment) {
  return {
    id: "",
    tagName: "YTD-ENGAGEMENT-PANEL-SECTION-LIST-RENDERER",
    getAttribute: (name) => (name === "target-id" ? id : null),
    querySelector: (sel) => (segment && sel.split(/,\s*/).includes(segment) ? {} : null),
    querySelectorAll: () => [],
  };
}

function element() {
  return {
    style: {}, children: [], textContent: "", hidden: false,
    setAttribute() {},
    appendChild(child) { this.children.push(child); return child; },
  };
}

const context = vm.createContext({
  window: {}, document: { documentElement: { style: { setProperty() {} } }, querySelector: () => null },
  setTimeout: () => 1, clearTimeout() {},
});
run(context, "content/core.js");
run(context, "content/panels.js");
const YTSP = context.window.YTSP;

const oldEmpty = panel("engagement-panel-searchable-transcript");
const oldFull = panel("engagement-panel-searchable-transcript", "ytd-transcript-segment-renderer");
const newEmpty = panel("PAmodern_transcript_view");
const newFull = panel("PAmodern_transcript_view", "transcript-segment-view-model");

assert.equal(YTSP.transcriptPanelHasContent(newFull), true, "the current panel's rows count as content");
assert.equal(YTSP.transcriptPanelHasContent(oldFull), true, "so do the old panel's");
assert.equal(YTSP.transcriptPanelHasContent(newEmpty), false, "a shell does not");
assert.equal(YTSP.pickBestTranscriptPanel([oldEmpty, newFull]), newFull, "the panel with rows wins");
assert.equal(YTSP.pickBestTranscriptPanel([oldFull, newEmpty]), oldFull, "whichever one that is");
assert.equal(YTSP.pickBestTranscriptPanel([oldEmpty, newEmpty]), newEmpty, "before either loads, the current one");

// Seen live: the lines land in a panel with no id, beside an empty one that has one.
const unnamedFull = panel(null, "transcript-segment-view-model");
const chaptersFull = panel("engagement-panel-macro-markers-description-chapters", "transcript-segment-view-model");
assert.equal(YTSP.isTranscriptPanel(unnamedFull), true, "a panel holding the lines is the transcript, id or not");
assert.equal(YTSP.isTranscriptPanel(panel(null)), false, "an unnamed empty one is not");
// One "In this video" panel holds either list and keeps the chapters id both ways.
assert.equal(YTSP.isTranscriptPanel(chaptersFull), true, "showing the lines, it is the transcript");
assert.equal(YTSP.isChapterPanel(chaptersFull), false, "and not the chapters");
const chaptersList = panel("engagement-panel-macro-markers-description-chapters", "ytd-macro-markers-list-renderer");
assert.equal(YTSP.isChapterPanel(chaptersList), true, "showing the chapters, it is the chapters");
assert.equal(YTSP.isTranscriptPanel(chaptersList), false, "and not the transcript");
assert.equal(YTSP.pickBestTranscriptPanel([newEmpty, unnamedFull]), unnamedFull, "and it beats the named shell");

// Our own tab carries the same word as YouTube's button.
const button = (text, own) => ({
  textContent: text, getAttribute: () => null,
  closest: (sel) => (own && sel === "#ytsp-app" ? {} : null),
});
const ownTab = button("transcript", true);
const panelTab = button("Transcript");
const realButton = button("Show transcript");
const search = (list) => {
  context.document.querySelectorAll = () => list;
  return YTSP.findTranscriptButton();
};
assert.equal(search([ownTab]), null, "our own tab is never taken for YouTube's button");
assert.equal(search([ownTab, panelTab, realButton]), realButton, "the real button wins");
const closeButton = { ...button(""), getAttribute: () => "Close transcript" };
assert.equal(search([closeButton]), null, "a close button is never the way in");
assert.equal(search([ownTab, panelTab]), panelTab, "a panel's tab stands in when it is missing");

// Going to another video, YouTube leaves the old lines behind.
const line = { textContent: "0:00 first video" };
const reused = panel(null, "transcript-segment-view-model");
reused.querySelector = (sel) => (sel.includes("transcript-segment-view-model") ? line : null);
reused.querySelectorAll = (sel) => (sel.includes("transcript-segment-view-model") ? [line] : []);
context.document.querySelector = (sel) => (sel.startsWith("#panels") ? { children: [reused] } : null);
assert.equal(YTSP.transcriptPanelHasContent(), true, "the first video's lines count");
YTSP.markTranscriptLeftover();
assert.equal(YTSP.transcriptPanelHasContent(reused), false, "on the next video they no longer do");
assert.equal(YTSP.isTranscriptPanel(reused), false, "nor do they make the panel a transcript");
line.textContent = "0:00 second video";
assert.equal(YTSP.transcriptPanelHasContent(), true, "refilled with new words, the same element counts again");
context.document.querySelector = () => null;

// ── Empty state ─────────────────────────────────────────────
let now = 0;
let shownPanel = null;
let pending = null;
const app = element();
const ctx = vm.createContext({
  window: {}, Array,
  Date: { now: () => now },
  document: {
    documentElement: { style: { setProperty() {} } },
    createElement: element,
    querySelector: (sel) => (sel.includes("data-ytsp-visible") ? shownPanel : null),
  },
  setTimeout: (fn) => { pending = fn; return 1; },
  clearTimeout: () => { pending = null; },
});
run(ctx, "content/core.js");
const E = ctx.window.YTSP;
E.tabConfig = { description: { zone: "below" }, chapters: { zone: "panel" } };
E.transcriptPanelHasContent = () => false;
E.getVideoId = () => "a";
E.dom.app = app;
run(ctx, "content/empty-state.js");
const visible = () => app.children.length > 0 && !app.children[0].hidden;

E.state.activeTab = "chapters";
E.updateEmptyState();
assert.equal(visible(), false, "YouTube gets a moment to fill the panel");
now = 5000;
pending();
assert.equal(visible(), true, "then the tab says why it is blank");
assert.match(app.children[0].children[0].textContent, /chapters/i);
shownPanel = {};
E.updateEmptyState();
assert.equal(visible(), false, "content arriving late takes the note away");
shownPanel = null;
E.updateEmptyState();
assert.equal(visible(), true);
E.state.activeTab = "description";
E.updateEmptyState();
assert.equal(visible(), false, "the note never follows to another tab");

console.log("Panel content checks passed.");
