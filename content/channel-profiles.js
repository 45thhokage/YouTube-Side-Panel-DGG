/**
 * channel-profiles.js — Per-channel layout profiles
 *
 * A channel profile is a bundle of layout settings for ONE YouTube channel:
 * which tabs are enabled, their order, the player width, and which tab opens by
 * default.  It is the ONLY per-channel system — the old silent `ytspMemory`
 * store was folded into it (see background.js) and there is no memory layer to
 * fall back to.
 *
 * Precedence while a profile is active:
 *   channel profile field  >  global prefs field
 *
 * Whether edits are STORED here follows `prefsState.rememberPerChannel` (off by
 * default), which decides between writing a layer for the channel and holding
 * it for the session only (see isRememberingChannels).  Either way the layer is
 * applied to the page, and the popup's "Save layout" or a preset promotes it to
 * a saved layout.  Presets (a named template store) reach this module only by
 * writing the same map, which the options page and popup do directly.
 *
 * Schema (keep in sync with shared/prefs-lib.js):
 *   ytspChannelProfiles: {
 *     "<canonicalChannelId>": {
 *       tabOrder:           [tab, ...],
 *       tabVisibility:      { tab: boolean },
 *       playerWidthPercent: number,          // 0.15 – 1
 *       activeTab:          tab,             // default tab for this channel
 *       label:              string | null,   // channel display name
 *       aliases:            [id, ...],       // @handle / user: / c: forms
 *       draft:              boolean,         // created by an edit, not saved yet
 *       updatedAt:          number
 *     }
 *   }
 *
 * The overlay itself lives in YTSP.channelProfileState; content/prefs.js reads
 * it in getEffectiveTabOrder()/getEffectiveTabVisibility() so every existing
 * consumer of getVisibleTabs()/isTabVisible() becomes profile-aware for free.
 *
 * Layering rule (the whole point of this module):
 *   every layout change made while a video is open belongs to THAT video's
 *   channel; the global default is only written when the user asks for it
 *   (options page, or the popup's explicit global actions).  Channels without
 *   a layer therefore keep the global default no matter what other channels
 *   were set up — nothing an edit here can leak sideways.
 */
(function () {
  "use strict";

  var YTSP = window.YTSP;
  var constants = YTSP.constants;
  var state = YTSP.state;

  var PROFILES_KEY = "ytspChannelProfiles";
  var PROFILES_MAX = 80;
  /** How long to wait for the page to settle on the current video's channel. */
  var CHANNEL_WAIT_MS = 2000;
  var CHANNEL_POLL_MS = 110;
  /**
   * Extra identical reads required when the page gives us no way to tell which
   * video its metadata belongs to (see videoMetadataReady).
   */
  var CHANNEL_STABLE_SAMPLES = 2;
  /** One re-check after applying, in case the page was mid-SPA-navigation. */
  var CHANNEL_VERIFY_MS = 700;
  var verifyTimer = null;

  var MSG_STATUS = "ytsp-channel-profile-status";
  var MSG_SAVE = "ytsp-save-channel-profile";
  var MSG_REMOVE = "ytsp-remove-channel-profile";
  /** Per-channel tab edits from the popup (never touch the global prefs). */
  var MSG_APPLY = "ytsp-apply-channel-layout";
  /** Global-default snapshot — handled by prefs.js, not by this module. */
  var MSG_SAVE_GLOBAL = "ytsp-save-global-layout";

  /** null until loaded; { key: profile } afterwards. */
  var cache = null;
  var loadPromise = null;

  /**
   * Edits that are applied but not stored (automatic capture is off), by
   * channel key.  They win over the stored layout until they are saved, removed
   * or the page reloads — so leaving a channel and coming back, or any
   * unrelated settings change, never throws an unsaved edit away.
   */
  var sessionLayers = {};

  YTSP.CHANNEL_PROFILES_KEY = PROFILES_KEY;

  /**
   * The live overlay read by content/prefs.js.
   * Only seed it — never reset it on (re-)evaluation, or an already-applied
   * profile would be dropped and its width left on the page.
   */
  if (!YTSP.channelProfileState) {
    YTSP.channelProfileState = { activeKey: null, active: null };
  }

  // ── storage ──────────────────────────────────────────────────

  function storageGet(keys) {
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

  function storageSet(obj) {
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

  // ── normalization ────────────────────────────────────────────

  function isDefaultHidden(tab) {
    return !!(constants.DEFAULT_HIDDEN_TABS && constants.DEFAULT_HIDDEN_TABS.has(tab));
  }

  function normalizeTabOrder(raw) {
    var known = {};
    constants.TABS.forEach(function (tab) { known[tab] = true; });

    var order = [];
    var seen = {};
    var incoming = Array.isArray(raw) ? raw : [];
    incoming.forEach(function (tab) {
      if (known[tab] && !seen[tab]) {
        order.push(tab);
        seen[tab] = true;
      }
    });
    constants.TABS.forEach(function (tab) {
      if (!seen[tab]) order.push(tab);
    });
    return order;
  }

  function normalizeProfile(raw) {
    var src = raw && typeof raw === "object" ? raw : {};
    var order = normalizeTabOrder(src.tabOrder);

    var srcVis = src.tabVisibility && typeof src.tabVisibility === "object"
      ? src.tabVisibility
      : {};
    var visibility = {};
    order.forEach(function (tab) {
      if (typeof srcVis[tab] === "boolean") visibility[tab] = srcVis[tab];
      else visibility[tab] = !isDefaultHidden(tab);
    });
    // Never allow a profile with every tab hidden.
    if (!order.some(function (tab) { return visibility[tab]; })) {
      visibility[order[0]] = true;
    }

    var width = typeof src.playerWidthPercent === "number" && isFinite(src.playerWidthPercent)
      ? src.playerWidthPercent
      : constants.DEFAULT_PLAYER_WIDTH_FRAC;
    width = Math.max(0.15, Math.min(1, width));

    var activeTab = src.activeTab;
    if (order.indexOf(activeTab) === -1 || !visibility[activeTab]) {
      activeTab = null;
      for (var i = 0; i < order.length; i++) {
        if (visibility[order[i]]) { activeTab = order[i]; break; }
      }
    }

    var aliases = [];
    if (Array.isArray(src.aliases)) {
      src.aliases.forEach(function (a) {
        if (typeof a === "string" && a && aliases.indexOf(a) === -1) aliases.push(a);
      });
    }

    return {
      tabOrder: order,
      tabVisibility: visibility,
      playerWidthPercent: width,
      activeTab: activeTab || order[0],
      label: typeof src.label === "string" && src.label ? src.label : null,
      aliases: aliases,
      draft: src.draft === true,
      updatedAt: typeof src.updatedAt === "number" ? src.updatedAt : 0,
    };
  }

  function normalizeProfiles(raw) {
    var out = {};
    if (!raw || typeof raw !== "object") return out;
    Object.keys(raw).forEach(function (key) {
      if (!key) return;
      var profile = raw[key];
      if (!profile || typeof profile !== "object") return;
      out[key] = normalizeProfile(profile);
    });
    return out;
  }

  /** Newest layout wins; label prefers a real name, then @handle. */
  function mergeProfiles(entries) {
    var list = (entries || []).filter(Boolean);
    if (!list.length) return normalizeProfile({});
    list = list.slice().sort(function (a, b) {
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    var newest = list[0];
    var label = null;
    var aliases = [];
    list.forEach(function (entry) {
      if (!label && entry.label) label = entry.label;
      (entry.aliases || []).forEach(function (a) {
        if (a && aliases.indexOf(a) === -1) aliases.push(a);
      });
    });
    var merged = normalizeProfile(newest);
    merged.label = label;
    merged.aliases = aliases;
    return merged;
  }

  function pruneProfiles(map) {
    var keys = Object.keys(map);
    if (keys.length <= PROFILES_MAX) return map;
    keys.sort(function (a, b) {
      return (map[a].updatedAt || 0) - (map[b].updatedAt || 0);
    });
    var drop = keys.length - PROFILES_MAX;
    for (var i = 0; i < drop; i++) delete map[keys[i]];
    return map;
  }

  // ── loading / caching ────────────────────────────────────────

  YTSP.loadChannelProfiles = function () {
    if (cache) return Promise.resolve(cache);
    if (loadPromise) return loadPromise;
    loadPromise = storageGet([PROFILES_KEY]).then(function (result) {
      cache = normalizeProfiles(result[PROFILES_KEY]);
      loadPromise = null;
      return cache;
    });
    return loadPromise;
  };

  /**
   * What a layout looks like on the page, as one comparable string.
   *
   * chrome.storage fires onChanged for our own writes too, and treating those as
   * "somewhere else changed the layout" re-applied the whole (animated) pane on
   * every toggle.  Comparing the visible fields settles it whoever wrote them;
   * comparing the raw payload does not, because chrome.storage hands objects
   * back with their keys in a different order.
   */
  function layoutSignature(profile) {
    if (!profile) return "";
    return JSON.stringify([
      profile.tabOrder,
      profile.tabOrder.map(function (tab) { return profile.tabVisibility[tab] !== false; }),
      profile.playerWidthPercent,
    ]);
  }

  function persistProfiles(map) {
    cache = pruneProfiles(map);
    var payload = {};
    payload[PROFILES_KEY] = cache;
    return storageSet(payload).then(function () { return cache; });
  }

  // ── current channel ──────────────────────────────────────────

  /** Prefer the friendly channel name rendered on the watch page. */
  function currentChannelLabel() {
    var selectors = [
      "ytd-video-owner-renderer #channel-name a",
      "#owner #channel-name a",
      "ytd-watch-metadata #channel-name a",
      "#channel-name a",
    ];
    for (var i = 0; i < selectors.length; i++) {
      var el = document.querySelector(selectors[i]);
      if (!el) continue;
      var text = (el.textContent || "").trim();
      if (text) return text;
    }
    var meta = document.querySelector('meta[itemprop="author"]');
    if (meta && meta.content) {
      var author = String(meta.content).trim();
      if (author) return author;
    }
    return null;
  }

  /**
   * Does the page's metadata already describe `expectedVideoId`?
   *
   * true  — the metadata is this video's, so its channel id is trustworthy
   * false — the metadata still belongs to the PREVIOUS video (SPA transition)
   * null  — no signal on this page, fall back to reading the ids repeatedly
   *
   * Both signals come from the same metadata that carries the channel id, so
   * when they match, that channel id is the current video's.
   */
  function videoMetadataReady(expectedVideoId) {
    if (!expectedVideoId) return true;

    var meta = document.querySelector('meta[itemprop="videoId"]');
    if (meta && meta.content) return meta.content === expectedVideoId;

    var flexy = document.querySelector("ytd-watch-flexy");
    var attr = flexy && flexy.getAttribute ? flexy.getAttribute("video-id") : null;
    if (attr) return attr === expectedVideoId;

    return null;
  }

  /**
   * Poll until the DOM is showing the CURRENT video's channel.
   *
   * Reading ids as soon as they are non-empty is not enough: after an SPA
   * navigation the previous video's owner renderer and microformat are still
   * mounted, so an eager read hands back the OLD channel and its profile lands
   * on the new video (hidden tabs and all) with nothing left to correct it.  A
   * late answer is always better than the wrong channel's layout.
   */
  function waitForChannelIds() {
    return new Promise(function (resolve) {
      var started = Date.now();
      var expectedId = typeof YTSP.getVideoId === "function" ? YTSP.getVideoId() : null;
      var lastKey = null;
      var stable = 0;

      function attempt() {
        var ready = videoMetadataReady(expectedId);
        var ids = YTSP.getChannelIds();
        var key = ids.length ? ids.join("|") : null;

        if (key && key === lastKey) stable++;
        else stable = 0;
        lastKey = key;

        // With a video-id signal one confirming read is enough; without it,
        // insist on several identical reads before trusting the ids.
        var needed = ready === true ? 1 : CHANNEL_STABLE_SAMPLES;
        var confident = ready !== false && key && stable >= needed;

        if (confident || Date.now() - started >= CHANNEL_WAIT_MS) {
          resolve(ids.length ? ids : YTSP.getChannelIds());
          return;
        }
        setTimeout(attempt, CHANNEL_POLL_MS);
      }

      attempt();
    });
  }

  /**
   * Safety net for the SPA race above: if the page finishes switching to the
   * new video after we already applied something, land the right layer.
   *
   * Only runs when the channel that belongs here differs from the one applied,
   * so it can never undo a tab the user just opened on the same channel.
   */
  function scheduleChannelVerify(videoId) {
    if (verifyTimer !== null) clearTimeout(verifyTimer);

    verifyTimer = setTimeout(function () {
      verifyTimer = null;
      if (!state.isOnWatchPage) return;
      if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) return;
      if (videoId && typeof YTSP.getVideoId === "function" && YTSP.getVideoId() !== videoId) return;

      var ids = typeof YTSP.getChannelIds === "function" ? YTSP.getChannelIds() : [];
      if (!ids.length) return;

      YTSP.loadChannelProfiles().then(function (map) {
        var wanted = layerFor(map, ids);
        wanted = wanted ? wanted.key : null;
        var current = YTSP.channelProfileState.activeKey || null;
        if (wanted === current) return;
        return YTSP.resolveChannelProfileForCurrentVideo();
      }).catch(function () {});
    }, CHANNEL_VERIFY_MS);
  }

  YTSP.findChannelProfile = function (map, relatedIds) {
    map = map || {};
    relatedIds = Array.isArray(relatedIds) ? relatedIds : [];

    for (var i = 0; i < relatedIds.length; i++) {
      if (map[relatedIds[i]]) return { key: relatedIds[i], profile: map[relatedIds[i]] };
    }
    var keys = Object.keys(map);
    for (var k = 0; k < keys.length; k++) {
      var aliases = map[keys[k]].aliases || [];
      for (var r = 0; r < relatedIds.length; r++) {
        if (aliases.indexOf(relatedIds[r]) !== -1) {
          return { key: keys[k], profile: map[keys[k]] };
        }
      }
    }
    return null;
  };

  /** The layer this channel shows: its unsaved edits first, then its layout. */
  function layerFor(map, ids) {
    var found = YTSP.findChannelProfile(map, ids);
    var key = found ? found.key : canonicalKeyFor(ids, null);
    if (key && sessionLayers[key]) return { key: key, profile: sessionLayers[key] };
    return found;
  }

  // ── overlay apply / clear ────────────────────────────────────

  function visibleIn(profile) {
    if (!profile) return [];
    return profile.tabOrder.filter(function (tab) {
      return profile.tabVisibility[tab] !== false;
    });
  }

  /**
   * Make `profile` the active overlay: width, tab bar contents, then a tab.
   *
   * options.keepTab — stay on the tab the user is already looking at when it is
   * still available.  Arriving on a channel passes keepTab:false so the channel
   * opens the tab it remembers; a live edit (popup rows, width drag, DGG pull)
   * passes keepTab:true so nothing yanks the tab out from under the user.
   */
  function applyChannelLayout(key, profile, options) {
    options = options || {};
    // A copy: live edits mutate the overlay, and must not leak into the cache.
    profile = normalizeProfile(profile);
    YTSP.channelProfileState = { activeKey: key, active: profile };

    // Only animate when this layer actually changes the split.  Toggling the
    // dgg tab re-applies the layer, and animating a re-apply that changes
    // nothing made the whole pane visibly slide for no reason.
    var widthChanged = typeof profile.playerWidthPercent === "number" &&
      Math.abs(profile.playerWidthPercent - state.playerWidthPercent) > 1e-6;
    state.playerWidthPercent = profile.playerWidthPercent;

    if (typeof YTSP.rebuildTabBar === "function") YTSP.rebuildTabBar();

    var visible = visibleIn(profile);
    var current = state.activeTab;
    var target = visible.length ? visible[0] : null;

    if (options.keepTab !== false && visible.indexOf(current) !== -1) {
      target = current;
    } else if (visible.indexOf(profile.activeTab) !== -1) {
      target = profile.activeTab;
    }

    if (target && target !== current && typeof YTSP.switchTab === "function") {
      YTSP.switchTab(target, { force: true });
    } else if (typeof YTSP.applyLayout === "function") {
      YTSP.applyLayout({ animate: widthChanged });
    }
  }

  /** Explicit saved layout → open its default tab. */
  function applyProfile(key, profile) {
    applyChannelLayout(key, profile, { keepTab: false });
  }

  YTSP.clearChannelProfile = function () {
    var hadActive = !!(YTSP.channelProfileState && YTSP.channelProfileState.active);
    YTSP.channelProfileState = { activeKey: null, active: null };
    if (!hadActive) return;

    // Fall back to the global prefs for width and tab list.
    state.playerWidthPercent = YTSP.prefsState.playerWidthPercent;
    if (typeof YTSP.rebuildTabBar === "function") YTSP.rebuildTabBar();

    var visible = YTSP.getVisibleTabs();
    if (visible.length && visible.indexOf(state.activeTab) === -1) {
      if (typeof YTSP.switchTab === "function") {
        YTSP.switchTab(visible[0], { force: true });
      } else {
        state.activeTab = visible[0];
      }
    } else if (typeof YTSP.applyLayout === "function") {
      YTSP.applyLayout({ animate: true });
    }
  };

  /**
   * Resolve the current video's channel, then apply its profile if one exists.
   * Returns true when a profile took over (callers must skip layout memory).
   *
   * options.keepTab — a settings change landed on the video that is already
   * open, so stay on the tab being read instead of jumping to the opening tab.
   */
  YTSP.resolveChannelProfileForCurrentVideo = function (options) {
    options = options || {};
    if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) {
      return Promise.resolve(false);
    }
    if (!state.isOnWatchPage) return Promise.resolve(false);
    if (typeof YTSP.getChannelIds !== "function") return Promise.resolve(false);

    var expectedId = typeof YTSP.getVideoId === "function" ? YTSP.getVideoId() : null;

    return waitForChannelIds().then(function () {
      // Re-read after the wait: the owner renderer may have been rebuilt.
      var ids = YTSP.getChannelIds();
      // Whatever we decide, look once more once the page has settled — a
      // navigation that completed late would otherwise leave the wrong
      // channel's tabs on this video until the next one.
      scheduleChannelVerify(expectedId);
      if (!ids.length) {
        YTSP.clearChannelProfile();
        return false;
      }
      return YTSP.loadChannelProfiles().then(function (map) {
        var layer = layerFor(map, ids);
        if (!layer) {
          YTSP.clearChannelProfile();
          return false;
        }
        // Arriving on a channel opens the tab it remembers.  `draft` only means
        // "recorded automatically" now, not "mid-edit", so both kinds restore
        // their opening tab the way layout memory used to.
        applyChannelLayout(layer.key, layer.profile, { keepTab: options.keepTab === true });
        return true;
      });
    });
  };

  // ── saving / removing for the current channel ────────────────

  function canonicalKeyFor(ids, existingKey) {
    var all = [existingKey].concat(ids).filter(Boolean);
    return (typeof YTSP.pickCanonicalChannelId === "function"
      ? YTSP.pickCanonicalChannelId(all)
      : null) || ids[0] || existingKey;
  }

  function writeProfile(map, ids, profile, label, options) {
    options = options || {};
    var existing = YTSP.findChannelProfile(map, ids);
    var base = existing ? mergeProfiles([profile, existing.profile]) : profile;

    var key = canonicalKeyFor(ids, existing ? existing.key : null);
    var aliasSet = {};
    ids.forEach(function (id) {
      if (id && id !== key) aliasSet[id] = true;
    });
    (base.aliases || []).forEach(function (a) {
      if (a && a !== key) aliasSet[a] = true;
    });

    if (existing && existing.key !== key) delete map[existing.key];
    Object.keys(aliasSet).forEach(function (a) { delete map[a]; });

    // Snapshot wins for the layout fields; only reuse labels we already had.
    base.tabOrder = profile.tabOrder;
    base.tabVisibility = profile.tabVisibility;
    base.playerWidthPercent = profile.playerWidthPercent;
    base.activeTab = profile.activeTab;
    base.aliases = Object.keys(aliasSet);
    base.label = label || base.label || null;
    base.draft = typeof options.draft === "boolean" ? options.draft : !!base.draft;
    base.updatedAt = Date.now();

    map[key] = normalizeProfile(base);
    return { key: key, profile: map[key] };
  }

  /**
   * Snapshot the layout currently in effect onto the current channel.
   * Returns { key, label } on success, or null when no channel is resolvable.
   */
  YTSP.saveChannelProfileForCurrentVideo = function () {
    if (!state.isOnWatchPage) return Promise.resolve(null);

    return waitForChannelIds().then(function () {
      var ids = YTSP.getChannelIds();
      if (!ids.length) return null;

      var snapshot = normalizeProfile({
        tabOrder: YTSP.getEffectiveTabOrder(),
        tabVisibility: YTSP.getEffectiveTabVisibility(),
        playerWidthPercent: state.playerWidthPercent,
        activeTab: state.activeTab,
      });

      return YTSP.loadChannelProfiles().then(function (map) {
        var next = normalizeProfiles(map);
        // Explicit save: promotes an unsaved layer (or an implicit one made by
        // editing the page) into a saved profile for this channel.
        var written = writeProfile(next, ids, snapshot, currentChannelLabel(), { draft: false });
        delete sessionLayers[written.key];
        return persistProfiles(next).then(function () {
          applyProfile(written.key, written.profile);
          return { key: written.key, label: written.profile.label, draft: false };
        });
      });
    });
  };

  YTSP.removeChannelProfileForCurrentVideo = function () {
    return waitForChannelIds().then(function () {
      var ids = YTSP.getChannelIds();
      if (!ids.length) return false;

      return YTSP.loadChannelProfiles().then(function (map) {
        var found = YTSP.findChannelProfile(map, ids);
        delete sessionLayers[found ? found.key : canonicalKeyFor(ids, null)];
        if (!found) {
          // Nothing stored here, but a session-only layer may still be showing.
          if (!YTSP.channelProfileState.activeKey) return false;
          YTSP.clearChannelProfile();
          return true;
        }
        var next = normalizeProfiles(map);
        delete next[found.key];
        return persistProfiles(next).then(function () {
          YTSP.clearChannelProfile();
          return true;
        });
      });
    });
  };

  /**
   * Width changes (drag, double-click reset) are routed here while a profile
   * is active so the profile — not the global prefs — records them.
   */
  YTSP.updateActiveChannelProfileWidth = function (percent) {
    var key = YTSP.channelProfileState.activeKey;
    var active = YTSP.channelProfileState.active;
    if (!key || !active) return Promise.resolve(false);

    active.playerWidthPercent = Math.max(0.15, Math.min(1, percent));
    return recordActiveLayer(key, active);
  };

  /** Keep an edit made to the live layer: stored, or for this session only. */
  function recordActiveLayer(key, active) {
    active.updatedAt = Date.now();
    if (!YTSP.isRememberingChannels()) {
      sessionLayers[key] = active;
      return Promise.resolve(true);
    }
    delete sessionLayers[key];
    return YTSP.loadChannelProfiles().then(function (map) {
      var next = normalizeProfiles(map);
      next[key] = normalizeProfile(active);
      return persistProfiles(next).then(function () { return true; });
    });
  }

  /**
   * Tab visibility changes (the popup's "Pull DGG chat" unhiding the dgg tab)
   * also belong to the active profile when there is one.
   */
  YTSP.updateActiveChannelProfileVisibility = function (tab, visible) {
    var key = YTSP.channelProfileState.activeKey;
    var active = YTSP.channelProfileState.active;
    if (!key || !active || !tab) return Promise.resolve(false);

    active.tabVisibility = Object.assign({}, active.tabVisibility, { [tab]: !!visible });
    return recordActiveLayer(key, active);
  };

  // ── editing the channel you are watching ─────────────────────

  /**
   * Seed a layer from the layout currently in effect, with `overrides` applied.
   * Missing overrides are ignored rather than written as undefined — a partial
   * payload must never reset the fields it did not carry.
   */
  function snapshottedLayer(overrides) {
    var base = {
      tabOrder: YTSP.getEffectiveTabOrder(),
      tabVisibility: YTSP.getEffectiveTabVisibility(),
      playerWidthPercent: state.playerWidthPercent,
      activeTab: state.activeTab,
      draft: true,
    };
    Object.keys(overrides || {}).forEach(function (key) {
      var value = overrides[key];
      if (value === undefined || value === null) return;
      base[key] = value;
    });
    return normalizeProfile(base);
  }

  /**
   * Write `layout` onto the current channel as an unsaved layer (or update the
   * layer it already has).  Every per-channel edit made while watching goes
   * through here, and nothing in here can touch the global prefs.
   * Resolves to the written { key, profile }, or null when the page has no
   * resolvable channel.
   */
  function writeLayerForCurrentChannel(layout, label, options) {
    options = options || {};
    var apply = options.apply !== false;

    return waitForChannelIds().then(function () {
      var ids = YTSP.getChannelIds();
      if (!ids.length) return null;

      var pending = normalizeProfile(layout);
      if (label) pending.label = label;

      // Remembering off: apply it, but keep it for this session only.  The
      // popup's "Save layout for this channel" is what makes it stick — and an
      // explicit write (applying a preset) stores regardless of the setting,
      // because it is an instruction rather than a side effect of editing.
      if (!YTSP.isRememberingChannels() && options.saved !== true) {
        return YTSP.loadChannelProfiles().then(function (map) {
          var stored = YTSP.findChannelProfile(map, ids);
          var sessionKey = stored ? stored.key : canonicalKeyFor(ids, null);
          if (stored) {
            // Saving later must land on the same entry, under the same name.
            pending.aliases = stored.profile.aliases.slice();
            pending.label = pending.label || stored.profile.label;
            pending.draft = stored.profile.draft;
          }
          pending.updatedAt = Date.now();
          sessionLayers[sessionKey] = pending;
          if (apply) applyChannelLayout(sessionKey, pending, { keepTab: options.keepTab !== false });
          return { key: sessionKey, profile: pending, session: true };
        });
      }

      return YTSP.loadChannelProfiles().then(function (map) {
        var next = normalizeProfiles(map);
        var existing = YTSP.findChannelProfile(next, ids);
        var written = writeProfile(next, ids, layout, label, {
          // Editing an already-saved layout keeps it saved; a channel that
          // never had one starts as an automatic one.  `saved` is for the paths
          // that are deliberate by construction (applying a preset).
          draft: options.saved === true ? false : (existing ? !!existing.profile.draft : true),
        });
        delete sessionLayers[written.key];
        return persistProfiles(next).then(function () {
          if (apply) {
            applyChannelLayout(written.key, written.profile, { keepTab: options.keepTab !== false });
          } else {
            // Record which layer the page is showing without re-applying it: the
            // snapshot came from what is on screen, so re-applying could only
            // re-derive the player width.  (Leaving the overlay untouched also
            // made the later verify pass 'correct' it, one more needless
            // re-apply.)
            YTSP.channelProfileState = { activeKey: written.key, active: written.profile };
          }
          return written;
        });
      });
    });
  }

  function layoutFields(profile) {
    return {
      tabOrder: profile.tabOrder.slice(),
      tabVisibility: Object.assign({}, profile.tabVisibility),
      playerWidthPercent: profile.playerWidthPercent,
      activeTab: profile.activeTab,
    };
  }

  function layerResult(written) {
    return {
      ok: !!written,
      reason: written ? null : "no-channel",
      key: written ? written.key : null,
      label: written ? written.profile.label : null,
      draft: written ? !!written.profile.draft : false,
      // true = remembering is off, so this layer lives only for this session.
      session: !!(written && written.session),
      channelLabel: currentChannelLabel(),
      // What the page shows now, so the popup never has to guess the width.
      layout: written ? layoutFields(written.profile) : null,
    };
  }

  /**
   * Should page edits be stored against the channel?  Off means the popup's
   * "Save layout for this channel" is the only thing that creates a layout, and
   * anything else applies to the current session only.
   */
  YTSP.isRememberingChannels = function () {
    // normalizePrefs defaults this off; only an explicit opt-in stores edits.
    return !!(YTSP.prefsState && YTSP.prefsState.rememberPerChannel === true);
  };

  /**
   * Popup edit while watching: this channel's tab set and order, optionally a
   * whole layout (a preset: width and opening tab as well).
   * payload: { tabOrder, tabVisibility, playerWidthPercent?, activeTab?, saved? }
   */
  YTSP.applyChannelLayoutFromPopup = function (payload) {
    if (!state.isOnWatchPage) return Promise.resolve({ ok: false, reason: "not-watch" });
    payload = payload || {};

    var opensTab = typeof payload.activeTab === "string" && payload.activeTab;

    return writeLayerForCurrentChannel(
      snapshottedLayer({
        tabOrder: payload.tabOrder,
        tabVisibility: payload.tabVisibility,
        playerWidthPercent: payload.playerWidthPercent,
        activeTab: payload.activeTab,
      }),
      currentChannelLabel(),
      {
        // A preset is a deliberate choice, so it is stored as a saved layout;
        // a plain tab-row edit keeps whatever status the layer already had.
        saved: payload.saved === true,
        // Landing on the preset's opening tab is the point of applying one; a
        // tab edit must never yank the user off the tab they are reading.
        keepTab: !opensTab,
      }
    ).then(layerResult);
  };

  /**
   * The layout on screen just became the global default.  Edits that were only
   * being tried out here are now simply what every channel shows, so the
   * channel goes back to following the default.  A stored layout stays.
   */
  YTSP.releaseSessionLayer = function () {
    var key = YTSP.channelProfileState.activeKey;
    if (!key || !sessionLayers[key]) return Promise.resolve();
    return YTSP.loadChannelProfiles().then(function (map) {
      if (map[key]) return;
      delete sessionLayers[key];
      YTSP.channelProfileState = { activeKey: null, active: null };
    });
  };

  /**
   * Show/hide one tab in the context the user is in: on a video that is the
   * video's channel (creating an unsaved layer if needed), otherwise the
   * global default.  Used by the popup's "Pull DGG chat".
   */
  YTSP.setTabVisibleHere = function (tab, visible) {
    if (!state.isOnWatchPage) {
      YTSP.prefsState.tabVisibility = Object.assign(
        {},
        YTSP.prefsState.tabVisibility,
        { [tab]: !!visible }
      );
      return YTSP.savePrefs().then(function () { return true; });
    }

    if (YTSP.isChannelProfileActive() &&
        typeof YTSP.updateActiveChannelProfileVisibility === "function") {
      return YTSP.updateActiveChannelProfileVisibility(tab, visible);
    }

    var layout = snapshottedLayer();
    layout.tabVisibility = Object.assign({}, layout.tabVisibility, { [tab]: !!visible });
    return writeLayerForCurrentChannel(layout, currentChannelLabel())
      .then(function (written) { return !!written; });
  };

  /*
   * There is deliberately NO "record which tab I last opened" hook here.
   *
   * A channel's opening tab comes from an explicit save
   * (saveChannelProfileForCurrentVideo, which snapshots state.activeTab) or from
   * the per-channel editor in Settings.  Writing a layout on every chip click
   * meant chrome.storage fired onChanged for our own write, which re-applied the
   * whole pane a moment later — with the DGG iframe in the DOM by then — and
   * that is what made toggling DGG shift the layout.  1.8.0 had no such hook: a
   * chip click only switched tabs.
   */

  /**
   * Width changes (drag, double-click reset) belong to whatever the user is
   * looking at.  On a video that is the video's channel — including when it has
   * no layer yet, so the global default keeps its own width.
   */
  YTSP.recordChannelWidth = function (percent) {
    var clamped = Math.max(0.15, Math.min(1, percent));

    var overlay = YTSP.channelProfileState;
    if (overlay && overlay.activeKey && overlay.active) {
      return YTSP.updateActiveChannelProfileWidth(clamped);
    }

    if (!state.isOnWatchPage) {
      return YTSP.savePrefs({ playerWidthPercent: clamped }).then(function () { return false; });
    }

    return writeLayerForCurrentChannel(
      snapshottedLayer({ playerWidthPercent: clamped }),
      currentChannelLabel()
    ).then(function (written) {
      if (written) return true;
      // No channel to attribute the width to — fall back to the global default
      // rather than losing the resize.
      state.playerWidthPercent = clamped;
      return YTSP.savePrefs({ playerWidthPercent: clamped }).then(function () { return false; });
    });
  };

  // ── status reported to the popup ─────────────────────────────

  YTSP.getChannelProfileStatus = function () {
    var active = YTSP.channelProfileState.active;
    var label = active ? (active.label || null) : null;
    if (!label) {
      var aliases = active && active.aliases ? active.aliases : [];
      for (var i = 0; i < aliases.length; i++) {
        if (aliases[i].charAt(0) === "@") { label = aliases[i]; break; }
      }
    }
    return {
      hasProfile: !!active,
      draft: active ? !!active.draft : false,
      // true = the live layer holds edits that are not stored anywhere, so the
      // popup has to read it from here rather than from storage.
      session: !!(active && sessionLayers[YTSP.channelProfileState.activeKey]),
      layout: active ? layoutFields(active) : null,
      key: YTSP.channelProfileState.activeKey,
      label: label,
      channelLabel: currentChannelLabel(),
      onWatchPage: !!state.isOnWatchPage,
    };
  };

  /**
   * The popup's single message bridge.  It lives here because this module owns
   * the per-channel side of the popup; the global snapshot delegates to
   * content/prefs.js.
   */
  YTSP.setupChannelProfileMessageListener = function () {
    if (!chrome.runtime || !chrome.runtime.onMessage) return;
    chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {
      if (!message) return;
      var type = message.type;

      if (type === MSG_SAVE_GLOBAL) {
        if (typeof YTSP.saveGlobalLayoutFromCurrent !== "function") {
          try { sendResponse({ ok: false }); } catch (_) {}
          return true;
        }
        YTSP.saveGlobalLayoutFromCurrent().then(function (ok) {
          try { sendResponse({ ok: !!ok }); } catch (_) {}
        });
        return true;
      }

      if (type === MSG_STATUS) {
        sendResponse(YTSP.getChannelProfileStatus());
        return true;
      }

      if (type === MSG_APPLY) {
        YTSP.applyChannelLayoutFromPopup({
          tabOrder: message.tabOrder,
          tabVisibility: message.tabVisibility,
          playerWidthPercent: message.playerWidthPercent,
          activeTab: message.activeTab,
          saved: message.saved === true,
        }).then(function (result) {
          try { sendResponse(result || { ok: false }); } catch (_) {}
        });
        return true;
      }

      if (type === MSG_SAVE) {
        YTSP.saveChannelProfileForCurrentVideo().then(function (result) {
          try { sendResponse(result ? { ok: true, profile: result } : { ok: false }); } catch (_) {}
        });
        return true;
      }

      if (type === MSG_REMOVE) {
        YTSP.removeChannelProfileForCurrentVideo().then(function (ok) {
          try { sendResponse({ ok: !!ok }); } catch (_) {}
        });
        return true;
      }
    });
  };

  // ── live sync ────────────────────────────────────────────────

  function watchStoredProfiles() {
    if (!chrome.storage || !chrome.storage.onChanged) return;
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "local" || !changes[PROFILES_KEY]) return;

      var before = normalizeProfiles(changes[PROFILES_KEY].oldValue);
      cache = normalizeProfiles(changes[PROFILES_KEY].newValue);

      // Another page rewrote (or removed) a channel's stored layout: that is
      // newer than whatever was being tried out here.
      Object.keys(sessionLayers).forEach(function (key) {
        if (layoutSignature(before[key]) !== layoutSignature(cache[key])) delete sessionLayers[key];
      });

      // The page already shows this — our own write (a width drag, a tab edit),
      // or a change to some other channel.  Re-applying would fight the user.
      var active = YTSP.channelProfileState.active;
      var activeKey = YTSP.channelProfileState.activeKey;
      if (active && (sessionLayers[activeKey] ||
          layoutSignature(cache[activeKey]) === layoutSignature(active))) {
        return;
      }

      // A change from the options page / popup: land it on the open video.
      // (resolve() clears the overlay itself when this channel has no layout.)
      if (state.isOnWatchPage && typeof YTSP.isExtensionEnabled === "function" && YTSP.isExtensionEnabled()) {
        YTSP.resolveChannelProfileForCurrentVideo({ keepTab: true });
      }
    });
  }

  watchStoredProfiles();
})();
