/**
 * prefs.js — Preference load/save (chrome.storage.local only)
 *
 * Schema must stay in sync with shared/prefs-lib.js:
 *   ytspStorageMode: "session" | "permanent"
 *   ytspPrefs: {
 *     enabled, playerWidthPercent, tabOrder, tabVisibility,
 *     rememberPerChannel, minSidebarWidth, smoothResize,
 *     + every field of shared/feature-prefs.js (row fixer, playlist duration,
 *       playback tweaks), read by their own content scripts
 *   }
 *   ytspChannelProfiles: { "<canonicalChannelId>": <channel layout> }
 *
 * One per-channel system: a channel layout (channel-profiles.js) owns the tabs,
 * their order, the width and the opening tab for that channel; every channel
 * without one uses the global prefs above.
 *
 * Session mode: service worker clears ytspPrefs on browser startup.
 */
(function () {
  "use strict";

  var YTSP = window.YTSP;
  var constants = YTSP.constants;
  var state = YTSP.state;

  var STORAGE_MODE_KEY = "ytspStorageMode";
  var PREFS_KEY = "ytspPrefs";
  var SCHEMA_VERSION_KEY = "ytspSchemaVersion";
  var LEGACY_WIDTH_KEY = constants.STORAGE_KEY;
  var MSG_PREFS_CHANGED = "ytsp-prefs-changed";
  var DEFAULT_MIN_SIDEBAR = 280;
  /** Schema marker stamped by background.js (see loadPrefs). */
  var SCHEMA_VERSION = 3;

  function defaultVisibility() {
    var vis = {};
    constants.TABS.forEach(function (tab) {
      vis[tab] = !(constants.DEFAULT_HIDDEN_TABS && constants.DEFAULT_HIDDEN_TABS.has(tab));
    });
    return vis;
  }

  function withFeatures(prefs, src) {
    var F = window.YTSPFeatures;
    return F ? Object.assign(prefs, F.normalize(src)) : prefs;
  }

  function defaultPrefs() {
    return withFeatures({
      enabled: true,
      playerWidthPercent: constants.DEFAULT_PLAYER_WIDTH_FRAC,
      tabOrder: constants.TABS.slice(),
      tabVisibility: defaultVisibility(),
      /**
       * Off by default: edits apply to the session until the user saves the
       * layout (popup) or applies one. Capture requires opting in.
       */
      rememberPerChannel: false,
      minSidebarWidth: DEFAULT_MIN_SIDEBAR,
      smoothResize: true,
    }, null);
  }

  YTSP.prefs = {
    STORAGE_MODE_KEY: STORAGE_MODE_KEY,
    PREFS_KEY: PREFS_KEY,
    MSG_PREFS_CHANGED: MSG_PREFS_CHANGED,
    DEFAULTS: defaultPrefs(),
  };

  YTSP.prefsState = {
    storageMode: "permanent",
    enabled: true,
    playerWidthPercent: constants.DEFAULT_PLAYER_WIDTH_FRAC,
    tabOrder: constants.TABS.slice(),
    tabVisibility: defaultVisibility(),
    rememberPerChannel: false,
    minSidebarWidth: DEFAULT_MIN_SIDEBAR,
    smoothResize: true,
  };
  /** Feature fields (shared/feature-prefs.js), carried through every save untouched. */
  YTSP.featureState = withFeatures({}, null);

  function promisifyGet(keys) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(keys, function (result) {
          if (chrome.runtime.lastError) resolve({});
          else resolve(result || {});
        });
      } catch (_) {
        resolve({});
      }
    });
  }

  function promisifySet(obj) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.set(obj, function () {
          resolve(!chrome.runtime.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  YTSP.normalizePrefs = function (raw) {
    var defaults = defaultPrefs();
    var src = raw && typeof raw === "object" ? raw : {};

    var known = {};
    constants.TABS.forEach(function (t) { known[t] = true; });

    var order = [];
    var seen = {};
    var incomingOrder = Array.isArray(src.tabOrder) ? src.tabOrder : defaults.tabOrder;
    incomingOrder.forEach(function (tab) {
      if (known[tab] && !seen[tab]) {
        order.push(tab);
        seen[tab] = true;
      }
    });
    constants.TABS.forEach(function (tab) {
      if (!seen[tab]) order.push(tab);
    });

    var visibility = defaultVisibility();
    var srcVis = src.tabVisibility && typeof src.tabVisibility === "object" ? src.tabVisibility : {};
    order.forEach(function (tab) {
      if (typeof srcVis[tab] === "boolean") visibility[tab] = srcVis[tab];
      // Tabs the user has never configured stay at their default-off value
      else if (constants.DEFAULT_HIDDEN_TABS && constants.DEFAULT_HIDDEN_TABS.has(tab)) {
        visibility[tab] = false;
      }
    });
    if (!order.some(function (tab) { return visibility[tab]; })) {
      visibility[order[0]] = true;
    }

    var width = typeof src.playerWidthPercent === "number" && isFinite(src.playerWidthPercent)
      ? src.playerWidthPercent
      : defaults.playerWidthPercent;
    width = Math.max(0.15, Math.min(1, width));

    // Capture is opt-in, matching the popup/options schema.
    var rememberPerChannel = src.rememberPerChannel === true;

    var minSidebar = typeof src.minSidebarWidth === "number" && isFinite(src.minSidebarWidth)
      ? Math.round(src.minSidebarWidth)
      : defaults.minSidebarWidth;
    minSidebar = Math.max(200, Math.min(480, minSidebar));

    return withFeatures({
      enabled: src.enabled !== false,
      playerWidthPercent: width,
      tabOrder: order,
      tabVisibility: visibility,
      rememberPerChannel: rememberPerChannel,
      minSidebarWidth: minSidebar,
      smoothResize: src.smoothResize !== false,
    }, src);
  };

  function applyToState(prefs, mode) {
    YTSP.prefsState.storageMode = mode === "permanent" ? "permanent" : "session";
    YTSP.prefsState.enabled = prefs.enabled !== false;
    YTSP.prefsState.playerWidthPercent = prefs.playerWidthPercent;
    YTSP.prefsState.tabOrder = prefs.tabOrder.slice();
    YTSP.prefsState.tabVisibility = Object.assign({}, prefs.tabVisibility);
    YTSP.prefsState.rememberPerChannel = prefs.rememberPerChannel === true;
    YTSP.prefsState.minSidebarWidth = prefs.minSidebarWidth;
    YTSP.prefsState.smoothResize = prefs.smoothResize !== false;
    YTSP.featureState = withFeatures({}, prefs);
    /*
     * prefsState is the GLOBAL default, but the live width belongs to whatever
     * owns the page right now: while a channel layout is active it supplies the
     * width, and overwriting it here is what made the pane resize to the global
     * width and snap back a moment later.
     *
     * loadPrefs runs on every chrome.storage change (reloadPrefsAndApply applies
     * the layout synchronously and only re-resolves the channel afterwards), so
     * any write from the popup or Settings — toggling the dgg tab is one — used
     * to slide the whole pane.  In 1.8.0 there were no channel layouts, so the
     * global width was always the live width and the same code was a no-op.
     */
    var layout = YTSP.channelProfileState && YTSP.channelProfileState.active;
    if (layout && typeof layout.playerWidthPercent === "number") {
      state.playerWidthPercent = layout.playerWidthPercent;
    } else {
      state.playerWidthPercent = prefs.playerWidthPercent;
    }
    state.enabled = YTSP.prefsState.enabled;
    // Reflect enable flag on chrome immediately if UI already exists
    if (state.isUIReady && YTSP.dom) {
      if (!state.enabled) {
        if (YTSP.dom.tabBar) YTSP.dom.tabBar.style.display = "none";
        if (YTSP.dom.resizeBar) YTSP.dom.resizeBar.style.display = "none";
      } else {
        if (YTSP.dom.tabBar) YTSP.dom.tabBar.style.display = "";
        if (YTSP.dom.resizeBar) YTSP.dom.resizeBar.style.display = "";
      }
    }
  }

  function prefsPayload() {
    return Object.assign({}, YTSP.featureState, {
      enabled: YTSP.prefsState.enabled !== false,
      playerWidthPercent: YTSP.prefsState.playerWidthPercent,
      tabOrder: YTSP.prefsState.tabOrder.slice(),
      tabVisibility: Object.assign({}, YTSP.prefsState.tabVisibility),
      rememberPerChannel: YTSP.prefsState.rememberPerChannel === true,
      minSidebarWidth: YTSP.prefsState.minSidebarWidth || DEFAULT_MIN_SIDEBAR,
      smoothResize: YTSP.prefsState.smoothResize !== false,
    });
  }

  // ── Effective prefs (global prefs + optional channel-profile overlay) ──
  // A channel profile (see channel-profiles.js) replaces tab order/visibility
  // for the video's channel.  Every existing consumer of getVisibleTabs() /
  // isTabVisible() therefore becomes profile-aware without further changes.

  function activeChannelProfile() {
    var overlay = YTSP.channelProfileState;
    return overlay && overlay.active ? overlay.active : null;
  }

  YTSP.isChannelProfileActive = function () {
    return !!activeChannelProfile();
  };

  YTSP.getEffectiveTabOrder = function () {
    var profile = activeChannelProfile();
    if (profile && Array.isArray(profile.tabOrder) && profile.tabOrder.length) {
      return profile.tabOrder;
    }
    return YTSP.prefsState.tabOrder;
  };

  YTSP.getEffectiveTabVisibility = function () {
    var profile = activeChannelProfile();
    if (profile && profile.tabVisibility) return profile.tabVisibility;
    return YTSP.prefsState.tabVisibility;
  };

  YTSP.getVisibleTabs = function () {
    var order = YTSP.getEffectiveTabOrder();
    var visibility = YTSP.getEffectiveTabVisibility();
    return order.filter(function (tab) {
      return visibility[tab] !== false;
    });
  };

  YTSP.isTabVisible = function (tab) {
    return YTSP.getEffectiveTabVisibility()[tab] !== false &&
      YTSP.getEffectiveTabOrder().indexOf(tab) !== -1;
  };

  YTSP.isExtensionEnabled = function () {
    return YTSP.prefsState.enabled !== false;
  };

  function migrateLegacyWidth(prefs) {
    try {
      var legacy = sessionStorage.getItem(LEGACY_WIDTH_KEY);
      if (legacy != null && legacy !== "") {
        var parsed = parseFloat(legacy);
        if (isFinite(parsed)) {
          prefs.playerWidthPercent = Math.max(0.15, Math.min(1, parsed));
        }
        sessionStorage.removeItem(LEGACY_WIDTH_KEY);
      }
    } catch (_) {}
    return prefs;
  }

  /**
   * Read path: today's defaults, applied to whatever is stored, so the popup,
   * Settings and a YouTube tab all agree even if the service worker has not
   * done its own pass yet.  Nothing is forced — an explicit choice is read as
   * it stands.
   */
  YTSP.loadPrefs = function () {
    return promisifyGet([STORAGE_MODE_KEY, PREFS_KEY, SCHEMA_VERSION_KEY]).then(function (result) {
      var mode = result[STORAGE_MODE_KEY] === "session" ? "session" : "permanent";
      var hadStored = !!result[PREFS_KEY];
      var prefs = YTSP.normalizePrefs(result[PREFS_KEY]);
      if (!hadStored) prefs = migrateLegacyWidth(prefs);
      applyToState(prefs, mode);
      return prefs;
    });
  };

  YTSP.savePrefs = function (partial) {
    var merged = YTSP.normalizePrefs(Object.assign(prefsPayload(), partial || {}));
    applyToState(merged, YTSP.prefsState.storageMode);
    var payload = {};
    payload[PREFS_KEY] = prefsPayload();
    return promisifySet(payload);
  };

  /**
   * Snapshot the layout currently in effect (tab set, order, width) as the
   * GLOBAL default — the layout every channel without its own profile uses.
   *
   * Called by the popup's explicit "Save as global default" action, which is
   * the only way to redefine the global arrangement while a channel profile is
   * active (otherwise popup edits would go to the profile).
   */
  YTSP.saveGlobalLayoutFromCurrent = function () {
    return YTSP.savePrefs({
      tabOrder: YTSP.getEffectiveTabOrder(),
      tabVisibility: YTSP.getEffectiveTabVisibility(),
      playerWidthPercent: state.playerWidthPercent,
    }).then(function () {
      return typeof YTSP.releaseSessionLayer === "function" ? YTSP.releaseSessionLayer() : null;
    }).then(function () { return true; });
  };

  /** Reset tab order, visibility, and width to defaults (keeps other settings). */
  YTSP.resetLayoutPrefs = function () {
    return YTSP.savePrefs({
      tabOrder: constants.TABS.slice(),
      tabVisibility: defaultVisibility(),
      playerWidthPercent: constants.DEFAULT_PLAYER_WIDTH_FRAC,
    });
  };

  YTSP.setStorageMode = function (mode) {
    mode = mode === "permanent" ? "permanent" : "session";
    applyToState(prefsPayload(), mode);
    var obj = {};
    obj[STORAGE_MODE_KEY] = mode;
    obj[PREFS_KEY] = prefsPayload();
    return promisifySet(obj).then(function () { return mode; });
  };

  function tabsConfigChanged(prev, next) {
    if (!prev || !next) return true;
    if (prev.tabOrder.join("\0") !== next.tabOrder.join("\0")) return true;
    var keys = constants.TABS;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (!!prev.tabVisibility[k] !== !!next.tabVisibility[k]) return true;
    }
    return false;
  }

  YTSP.applyPrefsToUI = function (options) {
    if (!state.isUIReady) return;
    options = options || {};
    var rebuildTabs = options.rebuildTabs !== false;

    if (!YTSP.isExtensionEnabled()) {
      if (typeof YTSP.removeLayout === "function") YTSP.removeLayout();
      if (domHideChrome) domHideChrome(true);
      return;
    }
    if (domHideChrome) domHideChrome(false);

    if (rebuildTabs && typeof YTSP.rebuildTabBar === "function") {
      YTSP.rebuildTabBar();
    }

    var visible = YTSP.getVisibleTabs();
    if (visible.length && visible.indexOf(state.activeTab) === -1) {
      if (typeof YTSP.switchTab === "function") {
        YTSP.switchTab(visible[0], { force: true });
      } else {
        state.activeTab = visible[0];
      }
    }

    if (state.isOnWatchPage && typeof YTSP.applyLayout === "function") {
      YTSP.applyLayout({ animate: !!options.animate });
    }

    if (typeof YTSP.updateTabBarScroll === "function") {
      requestAnimationFrame(YTSP.updateTabBarScroll);
    }
  };

  var dom = YTSP.dom;
  function domHideChrome(hide) {
    if (dom.tabBar) dom.tabBar.style.display = hide ? "none" : "";
    if (dom.resizeBar) dom.resizeBar.style.display = hide ? "none" : "";
  }

  YTSP.reloadPrefsAndApply = function (forceRebuildTabs) {
    var prev = {
      tabOrder: YTSP.prefsState.tabOrder.slice(),
      tabVisibility: Object.assign({}, YTSP.prefsState.tabVisibility),
      enabled: YTSP.prefsState.enabled,
    };

    return YTSP.loadPrefs().then(function () {
      var next = {
        tabOrder: YTSP.prefsState.tabOrder,
        tabVisibility: YTSP.prefsState.tabVisibility,
        enabled: YTSP.prefsState.enabled,
      };
      var rebuild = forceRebuildTabs === true ||
        tabsConfigChanged(prev, next) ||
        prev.enabled !== next.enabled;
      YTSP.applyPrefsToUI({ rebuildTabs: rebuild, animate: true });

      if (!YTSP.isExtensionEnabled() || !state.isOnWatchPage) return;

      // Re-apply the channel layout: loadPrefs just restored the global values.
      if (typeof YTSP.resolveChannelProfileForCurrentVideo === "function") {
        YTSP.resolveChannelProfileForCurrentVideo({ keepTab: true });
      }
    });
  };

  YTSP.setupPrefsListener = function () {
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, areaName) {
        if (areaName !== "local") return;
        if (!changes[STORAGE_MODE_KEY] && !changes[PREFS_KEY]) return;
        if (changes[PREFS_KEY] || changes[STORAGE_MODE_KEY]) {
          YTSP.reloadPrefsAndApply(true);
        }
      });
    }

    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {
        if (!message || message.type !== MSG_PREFS_CHANGED) return;
        YTSP.reloadPrefsAndApply(true).then(function () {
          try { sendResponse({ ok: true }); } catch (_) {}
        });
        return true;
      });
    }
  };

  YTSP.loadStoredWidth = function () {
    return YTSP.loadPrefs();
  };

  /**
   * Store the split.  `percent` is for a deliberate value (the double-click
   * reset): the live width may have been clamped to keep the sidebar usable,
   * and storing the clamped number would shrink the player on a wider window.
   */
  YTSP.saveWidth = function (percent) {
    var viewportWidth = document.documentElement.clientWidth;
    if (viewportWidth > 0) {
      state.playerWidthPercent = typeof percent === "number"
        ? percent
        : state.playerWidth / viewportWidth;
      // The width belongs to whatever the user is looking at: on a video that
      // is the video's channel (channel-profiles.js creates a layer if needed),
      // otherwise the global default.  Nothing here can overwrite the global
      // default while the user is setting up a channel.
      if (typeof YTSP.recordChannelWidth === "function") {
        return YTSP.recordChannelWidth(state.playerWidthPercent);
      }
      return YTSP.savePrefs({ playerWidthPercent: state.playerWidthPercent });
    }
    return Promise.resolve();
  };

  // ── Channel identity helpers (shared with channel-profiles.js) ─

  function isUcChannelId(id) {
    return typeof id === "string" && /^UC[\w-]{20,}$/i.test(id);
  }

  function pickCanonicalChannelId(ids) {
    if (!ids || !ids.length) return null;
    for (var i = 0; i < ids.length; i++) {
      if (isUcChannelId(ids[i])) return ids[i];
    }
    return ids[0];
  }

  YTSP.getVideoId = function () {
    try {
      return new URLSearchParams(location.search).get("v") || null;
    } catch (_) {
      return null;
    }
  };

  YTSP.getChannelIds = function () {
    var ucs = [];
    var others = [];
    var seen = {};

    function add(id) {
      if (!id || seen[id]) return;
      seen[id] = true;
      if (isUcChannelId(id)) ucs.push(id);
      else others.push(id);
    }

    var meta = document.querySelector('meta[itemprop="channelId"]');
    if (meta && meta.content) add(meta.content);

    var links = document.querySelectorAll(
      "ytd-video-owner-renderer a[href], #owner a[href], ytd-watch-metadata a[href], #channel-name a[href]"
    );
    for (var i = 0; i < links.length; i++) {
      var href = links[i].href || "";
      var ch = href.match(/\/channel\/(UC[\w-]+)/i);
      if (ch) add(ch[1]);
      var handle = href.match(/\/@([\w.-]+)/);
      if (handle) add("@" + handle[1]);
      var user = href.match(/\/user\/([\w.-]+)/);
      if (user) add("user:" + user[1]);
      var c = href.match(/\/c\/([\w.-]+)/);
      if (c) add("c:" + c[1]);
    }

    return ucs.concat(others);
  };

  /**
   * The one channel this page belongs to.  Audio Defender keys its per-channel
   * settings off this (content/audio.js), and it is the id a channel layout is
   * stored under, so both agree on which channel "here" means.
   */
  YTSP.getChannelId = function () {
    return pickCanonicalChannelId(YTSP.getChannelIds());
  };

  // ── Shared helpers for channel-profiles.js ────────────────────
  YTSP.isUcChannelId = isUcChannelId;
  YTSP.pickCanonicalChannelId = pickCanonicalChannelId;
  YTSP.SCHEMA_VERSION = SCHEMA_VERSION;

})();
