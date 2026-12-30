/**
 * Throwaway helper: render options.html as a single self-contained file (all
 * CSS/JS inlined, chrome.storage stubbed, logo as a data URI) so the real
 * markup + logic can be looked at without loading the extension.
 *
 * Every chrome.storage.local.set is also logged on window.__writes, so a
 * driving script can check that a control reached the store.
 *
 * URL hash: #theme=light|dark forces a colour scheme, and any other fragment
 * (e.g. #row-fixer) scrolls to that section as usual.
 *
 * Run: node tests/preview-options.js   → writes options-preview.html
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "options.html"), "utf8");
const features = fs.readFileSync(path.join(ROOT, "shared/feature-prefs.js"), "utf8");
const lib = fs.readFileSync(path.join(ROOT, "shared/prefs-lib.js"), "utf8");
const page = fs.readFileSync(path.join(ROOT, "options.js"), "utf8");
const logo = fs.readFileSync(path.join(ROOT, "icons/icon48.png")).toString("base64");

const STUB = `
(function () {
  const store = {
    ytspStorageMode: "permanent",
    // Post-migration, so the explicit rememberPerChannel below is honoured.
    ytspSchemaVersion: 3,
    ytspPrefs: {
      enabled: true,
      playerWidthPercent: 0.6,
      tabOrder: ["description","comments","related","chapters","transcript","ask","ycs","playlist","chat","dgg"],
      tabVisibility: { description:true, comments:true, related:true, chapters:true, transcript:true, ask:true, ycs:false, playlist:false, chat:true, dgg:false },
      rememberPerChannel: false,
      minSidebarWidth: 280,
      smoothResize: true,
      // Page features (shared/feature-prefs.js) — a lived-in mix, not defaults.
      killChannelAutoplay: true,
      hideEmbedPauseOverlay: false,
      playlistDuration: true,
      playlistDurationSpeeds: true,
      playlistSort: true,
      rowFixer: true,
      rowDynamic: true,
      rowVideosPerRow: 5,
      rowPostsPerRow: 3,
      rowShortsPerRow: 9,
      rowChannelVideosPerRow: 4,
      rowChannelShortsPerRow: 8,
      rowChannelWide: false,
      rowHideAvatars: false,
      rowFullTitles: true,
      rowHideShorts: false
    },
    ytspChannelProfiles: {
      UCK8sQmJBp8GCxrOtXWBpyEA: {
        tabOrder: ["related","description","comments","chapters","transcript","ask","ycs","playlist","chat","dgg"],
        tabVisibility: { related:true, description:true, comments:false, chapters:true, transcript:true, ask:true, ycs:true, playlist:false, chat:true, dgg:true },
        playerWidthPercent: 0.62, activeTab: "related", draft: false, aliases: ["@SomeChannel"], label: null, updatedAt: 3
      },
      UCaaaaaaaaaaaaaaaaaaaaaa: {
        tabOrder: ["description","comments","related","chapters","transcript","ask","ycs","playlist","chat","dgg"],
        tabVisibility: { description:true, comments:true, related:false, chapters:true, transcript:true, ask:true, ycs:false, playlist:false, chat:true, dgg:false },
        playerWidthPercent: 0.5, activeTab: "description", draft: true, aliases: [], label: null, updatedAt: 2
      }
    }
  };
  const listeners = [];
  const clone = (v) => JSON.parse(JSON.stringify(v));
  // Exposed so a driving script can assert where edits land.
  const writes = [];
  window.__store = store;
  window.__writes = writes;
  window.__set = (key, value) => { store[key] = clone(value); };
  window.chrome = {
    runtime: { id: "preview", lastError: null, getManifest: () => ({ version: ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")).version)} }), getURL: (p) => p },
    storage: {
      local: {
        QUOTA_BYTES: 5242880,
        get(keys, cb) {
          const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {});
          const out = {};
          list.forEach((k) => { if (k in store) out[k] = clone(store[k]); });
          cb(out);
        },
        set(obj, cb) {
          writes.push(clone(obj));
          console.log("[preview] storage.set", Object.keys(obj).join(", "));
          const changes = {};
          Object.keys(obj).forEach((k) => { changes[k] = { oldValue: store[k], newValue: clone(obj[k]) }; store[k] = clone(obj[k]); });
          if (cb) cb();
          setTimeout(() => listeners.forEach((fn) => fn(changes, "local")), 0);
        },
        remove(keys, cb) { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete store[k]); if (cb) cb(); }
      },
      onChanged: { addListener: (fn) => listeners.push(fn) }
    },
    // Must invoke the callbacks: the page awaits notifyYouTubeTabs() while
    // saving, and a never-firing callback would wedge its save flag.
    tabs: {
      query(_q, cb) { if (cb) cb([]); },
      sendMessage(_id, _msg, cb) { if (cb) cb(); }
    }
  };
})();
`;

// Forces a colour scheme before first paint: #theme=light or #theme=dark.
const THEME = `
(function () {
  var m = /theme=(light|dark)/.exec(location.hash || "");
  if (m) document.documentElement.setAttribute("data-theme", m[1]);
})();
`;

// Each script tag is swapped on its own, so the generator keeps working
// however the tags are laid out (or line-ended) in options.html.
const tag = (src) => '<script src="' + src + '"></script>';
const inline = (code) => "<script>" + code.replace(/<\/script/gi, "<\\/script") + "</script>";
const swap = (text, find, replacement) => {
  if (text.indexOf(find) === -1) throw new Error("missing in options.html: " + find);
  return text.replace(find, () => replacement);
};

let out = html.replace('src="icons/icon48.png"', `src="data:image/png;base64,${logo}"`);
out = swap(out, "</head>", inline(THEME) + "\n</head>");
out = swap(out, tag("shared/feature-prefs.js"), inline(STUB) + "\n  " + inline(features));
out = swap(out, tag("shared/prefs-lib.js"), inline(lib));
out = swap(out, tag("shared/tab-sort.js"), inline(fs.readFileSync(path.join(ROOT, "shared/tab-sort.js"), "utf8")));
out = swap(out, '<link rel="stylesheet" href="shared/kofi.css" />',
  "<style>" + fs.readFileSync(path.join(ROOT, "shared/kofi.css"), "utf8") + "</style>");
out = swap(out, tag("shared/kofi.js"), inline(fs.readFileSync(path.join(ROOT, "shared/kofi.js"), "utf8")));
out = swap(out, tag("options.js"), inline(page));

if (out.indexOf("data:image/png") === -1 || out.indexOf("YTSPPrefs") === -1 ||
    out.indexOf("YTSPFeatures") === -1 || out.indexOf("<script src=") !== -1) {
  throw new Error("inlining failed — did the script tags or logo path change?");
}

fs.writeFileSync(path.join(ROOT, "options-preview.html"), out);
console.log("wrote options-preview.html (" + out.length + " bytes)");
