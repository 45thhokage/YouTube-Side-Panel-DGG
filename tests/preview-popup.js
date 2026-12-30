/**
 * Throwaway helper: render popup.html as a single self-contained file (CSS/JS
 * inlined, chrome.stubbed, logo as a data URI) so the real popup logic can be
 * driven without loading the extension.
 *
 * The stub reports an ACTIVE YouTube watch tab and answers the content script's
 * messages, recording every one on window.__sent — the popup↔page message
 * contract (including what a preset application carries) is what it exists to
 * check.
 *
 * Every chrome.storage.local.set is also logged on window.__writes, so a
 * driving script can check that a feature control reached the store.
 *
 * URL hash: #tab=panel|tabs|rows|playlists|player picks the opening tab and
 * #theme=light|dark forces a colour scheme (e.g. popup-preview.html#tab=rows&theme=light).
 *
 * Run: node tests/preview-popup.js   → writes popup-preview.html
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
const features = fs.readFileSync(path.join(ROOT, "shared/feature-prefs.js"), "utf8");
const lib = fs.readFileSync(path.join(ROOT, "shared/prefs-lib.js"), "utf8");
const page = fs.readFileSync(path.join(ROOT, "popup.js"), "utf8");
const logo = fs.readFileSync(path.join(ROOT, "icons/icon48.png")).toString("base64");

const CHANNEL_KEY = "UCaaaaaaaaaaaaaaaaaaaaaa";

const STUB = `
(function () {
  const store = {
    ytspStorageMode: "permanent",
    // Post-migration, and automatic capture is off — the default.
    ytspSchemaVersion: 3,
    ytspPrefs: {
      enabled: true,
      playerWidthPercent: 0.75,
      tabOrder: ["description","comments","ycs","chapters","transcript","ask","related","playlist","chat","dgg"],
      tabVisibility: { description:true, comments:true, ycs:true, chapters:true, transcript:true, ask:true, related:true, playlist:true, chat:true, dgg:false },
      rememberPerChannel: false,
      minSidebarWidth: 280,
      smoothResize: true,
      // Page features (shared/feature-prefs.js) — a lived-in mix, not defaults.
      killChannelAutoplay: true,
      hideEmbedPauseOverlay: true,
      playlistDuration: true,
      playlistDurationSpeeds: true,
      playlistSort: true,
      rowFixer: true,
      rowDynamic: false,
      rowVideosPerRow: 6,
      rowPostsPerRow: 3,
      rowShortsPerRow: 10,
      rowChannelVideosPerRow: 5,
      rowChannelShortsPerRow: 8,
      rowChannelWide: true,
      rowHideAvatars: false,
      rowFullTitles: true,
      rowHideShorts: false
    },
    tp_audio_settings: { v: 2, on: true, preset: "voice", boost: 1.35, strength: 50, mono: false,
      eq: null, agc: null, adv: null, customs: {}, perChannel: {} }
  };
  const listeners = [];
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const sent = [];
  const writes = [];
  window.__store = store;
  window.__writes = writes;
  window.__sent = sent;
  window.__activeUrl = "https://www.youtube.com/watch?v=abc12345678";
  window.__openedWindow = null;
  // The real popup closes itself after pulling dgg; never close the preview tab.
  window.close = () => { window.__closed = true; };

  function respond(message, cb) {
    sent.push(clone(message));
    if (!cb) return;
    if (message.type === "ytsp-channel-profile-status") {
      cb({
        hasProfile: store.__channelLayer === true,
        draft: store.__channelLayer === true,
        session: store.__sessionLayer === true,
        key: store.__channelLayer === true ? "${CHANNEL_KEY}" : null,
        label: store.__channelLayer === true ? "Favourite Channel" : null,
        channelLabel: "Favourite Channel",
        onWatchPage: true,
        layout: store.__channelLayer === true ? {
          tabOrder: store.__layoutOrder || store.ytspPrefs.tabOrder.slice(),
          tabVisibility: store.__layoutVis || clone(store.ytspPrefs.tabVisibility),
          playerWidthPercent: 0.5,
          activeTab: "description"
        } : null
      });
      return;
    }
    if (message.type === "ytsp-apply-channel-layout") {
      // Mirror what the content script does: write the layer so the popup's
      // loadChannelProfiles() finds it on the way back.
      store.__channelLayer = true;
      const draft = message.saved === true ? false : true;
      store.ytspChannelProfiles = store.ytspChannelProfiles || {};
      store.ytspChannelProfiles["${CHANNEL_KEY}"] = {
        tabOrder: clone(message.tabOrder || store.ytspPrefs.tabOrder),
        tabVisibility: clone(message.tabVisibility || store.ytspPrefs.tabVisibility),
        playerWidthPercent: typeof message.playerWidthPercent === "number"
          ? message.playerWidthPercent : store.ytspPrefs.playerWidthPercent,
        activeTab: message.activeTab || "description",
        label: "Favourite Channel", aliases: [], draft: draft, updatedAt: Date.now()
      };
      cb({ ok: true, key: "${CHANNEL_KEY}", label: "Favourite Channel", draft: draft,
           session: false, channelLabel: "Favourite Channel" });
      return;
    }
    if (message.type === "ytsp-save-channel-profile") {
      store.__channelLayer = true;
      cb({ ok: true, profile: { key: "${CHANNEL_KEY}", label: "Favourite Channel", draft: false } });
      return;
    }
    if (message.type === "ytsp-remove-channel-profile") {
      store.__channelLayer = false;
      cb({ ok: true });
      return;
    }
    cb({ ok: true });
  }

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
    tabs: {
      query(_q, cb) { if (cb) cb([{ id: 1, url: window.__activeUrl }]); },
      sendMessage(_id, message, cb) { respond(message, cb); }
    },
    // "Open chat in a window" goes straight to chrome.windows from the popup;
    // record it so the preview can assert where it points.
    windows: {
      create(options, cb) { window.__openedWindow = options; if (cb) cb(); }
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
// however the tags are laid out (or line-ended) in popup.html.
const tag = (src) => '<script src="' + src + '"></script>';
const inline = (code) => "<script>" + code.replace(/<\/script/gi, "<\\/script") + "</script>";
const swap = (text, find, replacement) => {
  if (text.indexOf(find) === -1) throw new Error("missing in popup.html: " + find);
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
out = swap(out, tag("popup.js"), inline(page));

if (out.indexOf("data:image/png") === -1 || out.indexOf("YTSPPrefs") === -1 ||
    out.indexOf("YTSPFeatures") === -1 || out.indexOf("<script src=") !== -1) {
  throw new Error("inlining failed — did the script tags or logo path change?");
}

fs.writeFileSync(path.join(ROOT, "popup-preview.html"), out);
console.log("wrote popup-preview.html (" + out.length + " bytes)");
