/**
 * shared/prefs-lib.js — Pref schema + chrome.storage helpers for popup/options.
 * Keep keys/defaults in sync with content/prefs.js.
 *
 * ONE per-channel system: `ytspChannelProfiles` holds a channel's whole layout
 * (tabs, their order, player width, opening tab) for every channel that has one.
 * Channels without a layout use the global default in `ytspPrefs`.  The old
 * silent store (`ytspMemory`) is migrated into it once by background.js.
 */
(function (global) {
  "use strict";

  var ALL_TABS = [
    "description", "comments", "ycs", "chapters",
    "transcript", "ask", "related", "playlist", "chat", "dgg",
  ];

  /**
   * What a tab's row reads in the popup's and Settings' Tabs list.  Ids stay
   * lowercase (they are keys); only the name the user sees is spelled out.
   * Keep in sync with TAB_LABELS in content/core.js.
   */
  var TAB_LABELS = { dgg: "Dgg" };

  var STORAGE_MODE_KEY = "ytspStorageMode";
  var PREFS_KEY = "ytspPrefs";
  /** Removed from the schema — read once to migrate its entries into layouts. */
  var LEGACY_MEMORY_KEY = "ytspMemory";
  /** Channel layouts, keyed by canonical channel id (see content/channel-profiles.js). */
  var PROFILES_KEY = "ytspChannelProfiles";
  /** Named layout presets (templates you can apply to any channel). */
  var PRESETS_KEY = "ytspLayoutPresets";
  /** Written by background.js after a schema migration has run. */
  var SCHEMA_VERSION_KEY = "ytspSchemaVersion";
  var MSG_PREFS_CHANGED = "ytsp-prefs-changed";
  /** Cap the channel-layout map (keep in sync with content/channel-profiles.js). */
  var PROFILES_MAX = 80;
  var PRESETS_MAX = 50;

  var DEFAULT_WIDTH = 0.75;
  /** The default before schema v3 — moved forward once (see runSchemaMigrations). */
  var OLD_DEFAULT_WIDTH = 0.55;
  var DEFAULT_MIN_SIDEBAR = 280;
  /** Tabs hidden by default — keep in sync with content/core.js DEFAULT_HIDDEN_TABS */
  var DEFAULT_HIDDEN_TABS = ["dgg"];

  /**
   * Current schema version, stamped by runSchemaMigrations() so the one-time
   * tidy-up of an old payload happens once.  "Remember each channel
   * automatically" is a plain default now (OFF) and a stored value is read as it
   * stands, so no version forces that switch either way.
   *
   * v3 made preferences permanent by default and widened the default player.
   */
  var SCHEMA_VERSION = 3;

  /** The name a tab's row shows (the id itself when it has no spelling of its own). */
  function tabLabel(tab) {
    return TAB_LABELS[tab] || tab;
  }

  function defaultVisibility() {
    var vis = {};
    ALL_TABS.forEach(function (t) { vis[t] = DEFAULT_HIDDEN_TABS.indexOf(t) === -1; });
    return vis;
  }

  /**
   * Page features (row fixer, playlist duration, playback tweaks) live in
   * shared/feature-prefs.js; merged in here so every save keeps them.
   * Optional so the test sandboxes that load this file alone still work.
   */
  function features() { return global.YTSPFeatures || null; }
  function withFeatures(prefs, src) {
    var F = features();
    return F ? Object.assign(prefs, F.normalize(src)) : prefs;
  }

  function defaultPrefs() {
    return withFeatures({
      enabled: true,
      playerWidthPercent: DEFAULT_WIDTH,
      tabOrder: ALL_TABS.slice(),
      tabVisibility: defaultVisibility(),
      /**
       * Off by default: edits apply to the session until the user saves the
       * layout or applies a preset. The popup/Settings switch opts into capture.
       */
      rememberPerChannel: false,
      minSidebarWidth: DEFAULT_MIN_SIDEBAR,
      smoothResize: true,
    }, null);
  }

  function normalizePrefs(raw) {
    var defaults = defaultPrefs();
    var src = raw && typeof raw === "object" ? raw : {};
    var known = {};
    ALL_TABS.forEach(function (t) { known[t] = true; });

    var order = [];
    var seen = {};
    var incoming = Array.isArray(src.tabOrder) ? src.tabOrder : defaults.tabOrder;
    incoming.forEach(function (tab) {
      if (known[tab] && !seen[tab]) {
        order.push(tab);
        seen[tab] = true;
      }
    });
    ALL_TABS.forEach(function (tab) {
      if (!seen[tab]) order.push(tab);
    });

    var visibility = defaultVisibility();
    var srcVis = src.tabVisibility && typeof src.tabVisibility === "object" ? src.tabVisibility : {};
    order.forEach(function (tab) {
      if (typeof srcVis[tab] === "boolean") visibility[tab] = srcVis[tab];
      else if (DEFAULT_HIDDEN_TABS.indexOf(tab) !== -1) visibility[tab] = false;
    });
    if (!order.some(function (tab) { return visibility[tab]; })) {
      visibility[order[0]] = true;
    }

    var width = typeof src.playerWidthPercent === "number" && isFinite(src.playerWidthPercent)
      ? src.playerWidthPercent
      : defaults.playerWidthPercent;
    width = Math.max(0.15, Math.min(1, width));

    // Capture is opt-in; preserve an explicit saved choice.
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
  }

  function resetLayoutFields(prefs) {
    var base = normalizePrefs(prefs);
    base.tabOrder = ALL_TABS.slice();
    base.tabVisibility = defaultVisibility();
    base.playerWidthPercent = DEFAULT_WIDTH;
    return base;
  }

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

  function loadState() {
    return storageGet([STORAGE_MODE_KEY, PREFS_KEY, SCHEMA_VERSION_KEY]).then(function (local) {
      var mode = local[STORAGE_MODE_KEY] === "session" ? "session" : "permanent";
      return { mode: mode, prefs: normalizePrefs(local[PREFS_KEY]) };
    });
  }

  /**
   * One-time schema pass, run by background.js on install/startup/wake: fold an
   * old payload through today's normalizer (dropping fields that no longer
   * exist) and stamp the version so it never runs again.  It does not touch
   * an explicit `rememberPerChannel` choice — capture is OFF by default and whatever is stored is
   * the user's choice, whichever way it points.
   *
   * v3, once: the installer used to write "this session" into every new install,
   * so a stored `session` was not something the user picked — it becomes
   * permanent.  A global width still sitting on the old 55% default moves to
   * the new one.  Channel layouts and presets keep the width they were given.
   */
  function runSchemaMigrations() {
    return storageGet([SCHEMA_VERSION_KEY, PREFS_KEY, STORAGE_MODE_KEY]).then(function (data) {
      var current = typeof data[SCHEMA_VERSION_KEY] === "number" ? data[SCHEMA_VERSION_KEY] : 1;
      if (current >= SCHEMA_VERSION) return { migrated: false, from: current };

      var payload = {};
      if (data[PREFS_KEY]) {
        payload[PREFS_KEY] = normalizePrefs(data[PREFS_KEY]);
        if (current < 3 && Math.abs(payload[PREFS_KEY].playerWidthPercent - OLD_DEFAULT_WIDTH) < 1e-9) {
          payload[PREFS_KEY].playerWidthPercent = DEFAULT_WIDTH;
        }
      }
      if (current < 3 && data[STORAGE_MODE_KEY] === "session") {
        payload[STORAGE_MODE_KEY] = "permanent";
      }
      payload[SCHEMA_VERSION_KEY] = SCHEMA_VERSION;

      return storageSet(payload).then(function () {
        return { migrated: true, from: current, to: SCHEMA_VERSION };
      });
    });
  }

  function saveFull(mode, prefs) {
    var normalized = normalizePrefs(prefs);
    return storageSet({
      ytspStorageMode: mode === "permanent" ? "permanent" : "session",
      ytspPrefs: normalized,
    }).then(function (ok) {
      return notifyYouTubeTabs().then(function () {
        return { ok: ok, prefs: normalized, mode: mode };
      });
    });
  }

  function notifyYouTubeTabs() {
    return new Promise(function (resolve) {
      try {
        chrome.tabs.query({ url: ["https://www.youtube.com/*"] }, function (tabs) {
          if (chrome.runtime.lastError || !tabs || !tabs.length) {
            resolve();
            return;
          }
          var pending = tabs.length;
          tabs.forEach(function (tab) {
            if (!tab.id) {
              if (--pending === 0) resolve();
              return;
            }
            chrome.tabs.sendMessage(tab.id, { type: MSG_PREFS_CHANGED }, function () {
              void chrome.runtime.lastError;
              if (--pending === 0) resolve();
            });
          });
        });
      } catch (_) {
        resolve();
      }
    });
  }

  function openOptionsPage() {
    if (chrome.runtime.openOptionsPage) {
      chrome.runtime.openOptionsPage();
    } else {
      window.open(chrome.runtime.getURL("options.html"));
    }
  }

  function isUcChannelId(id) {
    return typeof id === "string" && /^UC[\w-]{20,}$/i.test(id);
  }

  /** Prefer UC… as the single storage key the extension uses. */
  function pickCanonicalChannelId(ids) {
    if (!ids || !ids.length) return null;
    for (var i = 0; i < ids.length; i++) {
      if (isUcChannelId(ids[i])) return ids[i];
    }
    return ids[0];
  }

  /**
   * Merge layout entries that belong to the same channel: the newest layout
   * wins for the layout fields, while labels and aliases are unioned.
   */
  function mergeChannelEntries(entries) {
    var list = (entries || []).filter(Boolean);
    if (!list.length) return normalizeProfile({});

    list = list.slice().sort(function (a, b) {
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    var merged = normalizeProfile(list[0]);
    var aliases = [];
    var seen = {};
    var label = merged.label || null;

    list.forEach(function (entry) {
      if (!label && entry.label) label = entry.label;
      (entry.aliases || []).forEach(function (a) {
        if (a && !seen[a]) { seen[a] = true; aliases.push(a); }
      });
    });
    // Prefer a real name for display; fall back to an @handle
    if (!label) {
      for (var i = 0; i < aliases.length; i++) {
        if (aliases[i].charAt(0) === "@") { label = aliases[i]; break; }
      }
    }

    merged.label = label;
    merged.aliases = aliases;
    return merged;
  }

  /**
   * Collapse related channel keys into one canonical UC… (or best) entry.
   * relatedIds: ids known to be the same channel (from the page). If omitted,
   * merges only via existing alias links.
   */
  function consolidateChannels(channels, relatedIds) {
    var map = channels && typeof channels === "object" ? Object.assign({}, channels) : {};
    relatedIds = Array.isArray(relatedIds) ? relatedIds.filter(Boolean) : [];

    function entryAliases(key, entry) {
      var set = {};
      set[key] = true;
      if (entry && Array.isArray(entry.aliases)) {
        entry.aliases.forEach(function (a) { if (a) set[a] = true; });
      }
      return set;
    }

    // Build merge groups from relatedIds that exist in map or as aliases
    if (relatedIds.length) {
      var groupKeys = {};
      relatedIds.forEach(function (id) {
        if (map[id]) groupKeys[id] = true;
      });
      Object.keys(map).forEach(function (key) {
        var entry = map[key];
        var als = entryAliases(key, entry);
        relatedIds.forEach(function (id) {
          if (als[id]) groupKeys[key] = true;
        });
      });
      var keys = Object.keys(groupKeys);
      if (keys.length) {
        var entries = keys.map(function (k) { return map[k]; });
        var merged = mergeChannelEntries(entries);
        // All related ids become aliases except canonical
        var allIds = {};
        keys.forEach(function (k) { allIds[k] = true; });
        relatedIds.forEach(function (id) { allIds[id] = true; });
        merged.aliases.forEach(function (a) { allIds[a] = true; });

        var canonical = pickCanonicalChannelId(Object.keys(allIds));
        if (canonical) {
          delete allIds[canonical];
          merged.aliases = Object.keys(allIds);
          // Prefer @ as label
          merged.aliases.forEach(function (a) {
            if (a.charAt(0) === "@") merged.label = merged.label || a;
          });
          keys.forEach(function (k) { delete map[k]; });
          // Remove any alias keys that still exist as separate entries
          merged.aliases.forEach(function (a) { delete map[a]; });
          map[canonical] = merged;
        }
      }
    }

    // Second pass: merge entries that point at each other via aliases
    var changed = true;
    while (changed) {
      changed = false;
      var keys2 = Object.keys(map);
      outer: for (var i = 0; i < keys2.length; i++) {
        for (var j = i + 1; j < keys2.length; j++) {
          var a = keys2[i];
          var b = keys2[j];
          if (!map[a] || !map[b]) continue;
          var setA = entryAliases(a, map[a]);
          var setB = entryAliases(b, map[b]);
          var overlap = Object.keys(setA).some(function (k) { return setB[k]; });
          if (!overlap) continue;
          var merged2 = mergeChannelEntries([map[a], map[b]]);
          var union = Object.assign({}, setA, setB);
          var canonical2 = pickCanonicalChannelId(Object.keys(union)) || a;
          delete union[canonical2];
          merged2.aliases = Object.keys(union);
          delete map[a];
          delete map[b];
          merged2.aliases.forEach(function (al) { delete map[al]; });
          map[canonical2] = merged2;
          changed = true;
          break outer;
        }
      }
    }

    return map;
  }

  /**
   * Fold the removed `ytspMemory` store into channel layouts.
   *
   * Memory only ever held a width and an opening tab, so each entry becomes a
   * layout carrying the global default's tabs (that is what the channel showed)
   * plus that width/opening tab.  Channels the user added by hand in Settings
   * stay saved layouts; silently remembered ones become automatic.  Runs once,
   * and is a no-op once the legacy key is gone.
   */
  function migrateMemoryToChannelLayouts() {
    return storageGet([LEGACY_MEMORY_KEY, PREFS_KEY, PROFILES_KEY]).then(function (data) {
      var legacy = data[LEGACY_MEMORY_KEY];
      if (!legacy || typeof legacy !== "object") return { migrated: 0 };

      var prefs = normalizePrefs(data[PREFS_KEY]);
      var layouts = normalizeProfiles(data[PROFILES_KEY]);
      var old = consolidateChannels(legacy.channels || {}, null);
      var migrated = 0;

      Object.keys(old).forEach(function (key) {
        if (layouts[key]) return;
        var entry = old[key] || {};
        layouts[key] = normalizeProfile({
          tabOrder: prefs.tabOrder,
          tabVisibility: prefs.tabVisibility,
          playerWidthPercent: entry.playerWidthPercent,
          activeTab: entry.activeTab,
          label: entry.label || null,
          aliases: entry.aliases || [],
          draft: !(entry.addedManually || entry.manual),
          updatedAt: entry.updatedAt || Date.now(),
        });
        migrated++;
      });

      var payload = {};
      payload[PROFILES_KEY] = pruneProfiles(layouts);
      // Rewrite prefs too, so the removed `memoryMode` field stops being carried.
      // (Only when prefs exist — never resurrect them in session mode.)
      if (data[PREFS_KEY]) payload[PREFS_KEY] = prefs;

      return storageSet(payload).then(function () {
        return storageRemove([LEGACY_MEMORY_KEY]).then(function () {
          return { migrated: migrated };
        });
      });
    });
  }

  // ── Layout presets ───────────────────────────────────────────
  // A preset is a named template — tab set, their order, the player width and
  // the tab that opens — that can be applied to the global default or to any
  // single channel.  The built-ins are seeded into storage once, so they behave
  // exactly like presets the user made: renameable, deleteable, restorable.

  function newPresetId(name) {
    var slug = String(name || "layout")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24);
    return "preset-" + (slug || "layout") + "-" + Date.now().toString(36) +
      "-" + Math.random().toString(36).slice(2, 6);
  }

  function normalizePreset(raw, fallbackId) {
    var src = raw && typeof raw === "object" ? raw : {};
    // Reuse the channel-layout rules wholesale: known tabs only, at least one
    // visible, the width clamped, and an opening tab that is always available.
    var base = normalizeProfile(src);
    var name = typeof src.name === "string" ? src.name.trim().slice(0, 60) : "";
    var id = typeof src.id === "string" && src.id ? src.id : (fallbackId || newPresetId(name));
    return {
      id: id,
      name: name || "Untitled preset",
      builtIn: src.builtIn === true,
      tabOrder: base.tabOrder,
      tabVisibility: base.tabVisibility,
      playerWidthPercent: base.playerWidthPercent,
      activeTab: base.activeTab,
      updatedAt: typeof src.updatedAt === "number" ? src.updatedAt : 0,
    };
  }

  function normalizePresets(raw) {
    var out = {};
    if (!raw || typeof raw !== "object") return out;
    Object.keys(raw).forEach(function (key) {
      var item = raw[key];
      if (!key || !item || typeof item !== "object") return;
      var preset = normalizePreset(item, key);
      out[preset.id] = preset;
    });
    return prunePresets(out);
  }

  function prunePresets(map) {
    var keys = Object.keys(map);
    if (keys.length <= PRESETS_MAX) return map;
    keys.sort(function (a, b) {
      return (map[a].updatedAt || 0) - (map[b].updatedAt || 0);
    });
    for (var i = 0; i < keys.length - PRESETS_MAX; i++) delete map[keys[i]];
    return map;
  }

  /** One template: `show` is the tab set, in the order it should appear. */
  function presetSpec(id, name, show, openTab, width) {
    var order = show.concat(ALL_TABS.filter(function (t) { return show.indexOf(t) === -1; }));
    var visibility = {};
    ALL_TABS.forEach(function (t) { visibility[t] = show.indexOf(t) !== -1; });
    return normalizePreset({
      id: id,
      name: name,
      builtIn: true,
      tabOrder: order,
      tabVisibility: visibility,
      playerWidthPercent: width,
      activeTab: openTab,
    }, id);
  }

  /**
   * Shipped preset widths.
   *
   * A preset is mostly about how big the video is, so these are deliberately
   * roomier than the global default.  "Default" is the one exception: it turns
   * the most tabs on, so it leaves a little more room for them.
   */
  var PRESET_WIDTH = 0.75;
  var PRESET_WIDTH_WIDE = 0.8;

  function builtInPresets() {
    return [
      presetSpec("builtin-default", "Default", [
        "description", "comments", "ycs", "chapters",
        "transcript", "ask", "related", "playlist", "chat",
      ], "description", PRESET_WIDTH),
      presetSpec("builtin-live-chat", "Live chat", [
        "chat", "dgg", "description",
      ], "chat", PRESET_WIDTH_WIDE),
      presetSpec("builtin-music", "Music", [
        "related", "description", "comments",
      ], "related", PRESET_WIDTH_WIDE),
      presetSpec("builtin-minimal", "Minimal", ["comments"], "comments", PRESET_WIDTH_WIDE),
    ];
  }

  /**
   * Version of the preset store itself (the layout schema is versioned apart).
   *
   * Bumping this is what re-syncs the shipped presets on the next read, so it is
   * also what makes a change to builtInPresets() reach an install that already
   * ran an earlier tidy-up — the refresh is gated on the version.
   *
   * v2 retired the Reading preset and widened the shipped ones.
   * v3 widened Live chat and turned comments on in Music.
   */
  var PRESET_STORE_VERSION = 3;

  function defaultPresetStore() {
    var items = {};
    builtInPresets().forEach(function (preset) { items[preset.id] = preset; });
    return { version: PRESET_STORE_VERSION, seeded: true, items: items };
  }

  /**
   * Bring the shipped presets up to date without ever touching the user's own.
   *
   * The only preset this edits is one nobody has changed: seeding writes
   * `updatedAt: 0`, while every rename or edit stamps a real time, so a preset
   * the user made their own is left exactly as it is.  A missing preset is never
   * resurrected here — deleting a built-in has to stick, and Restore is how the
   * user asks for them back.
   */
  function refreshBuiltInPresets(items) {
    var specs = {};
    builtInPresets().forEach(function (preset) { specs[preset.id] = preset; });

    // v2 retired the Reading preset.
    var reading = items["builtin-reading"];
    if (reading && (reading.updatedAt || 0) === 0) delete items["builtin-reading"];

    Object.keys(specs).forEach(function (id) {
      var current = items[id];
      if (!current || (current.updatedAt || 0) !== 0) return;
      items[id] = specs[id];
    });
    return items;
  }

  /**
   * `seeded` is what makes a deleted built-in stay deleted: a store that has
   * been seeded is never topped up again, so an empty list means the user
   * removed them all (Restore brings them back on purpose).
   */
  function normalizePresetStore(raw) {
    var src = raw && typeof raw === "object" ? raw : null;
    var version = src && typeof src.version === "number" ? src.version : 1;
    var out = {
      version: PRESET_STORE_VERSION,
      seeded: src ? src.seeded === true : false,
      items: src ? normalizePresets(src.items) : {},
    };
    if (version < PRESET_STORE_VERSION) refreshBuiltInPresets(out.items);
    if (!out.seeded) {
      builtInPresets().forEach(function (preset) {
        if (!out.items[preset.id]) out.items[preset.id] = preset;
      });
      out.seeded = true;
    }
    return out;
  }

  function savePresets(store) {
    var normalized = normalizePresetStore(store);
    var payload = {};
    payload[PRESETS_KEY] = normalized;
    return storageSet(payload).then(function () { return normalized; });
  }

  function loadPresets() {
    return storageGet([PRESETS_KEY]).then(function (result) {
      var stored = result[PRESETS_KEY];
      var store = normalizePresetStore(stored);
      // Write the seeding (and the v2 tidy-up) back on first read, so deleting
      // a built-in sticks and the retired preset is gone for good.
      if (!stored || stored.seeded !== true || stored.version !== PRESET_STORE_VERSION) {
        return savePresets(store);
      }
      return store;
    });
  }

  /** A preset's layout fields, in the shape the prefs/layout stores use. */
  function presetLayout(preset) {
    var base = normalizePreset(preset);
    return {
      tabOrder: base.tabOrder.slice(),
      tabVisibility: Object.assign({}, base.tabVisibility),
      playerWidthPercent: base.playerWidthPercent,
      activeTab: base.activeTab,
    };
  }

  function makePresetFromLayout(name, layout) {
    return normalizePreset({
      id: newPresetId(name),
      name: name,
      builtIn: false,
      tabOrder: layout.tabOrder,
      tabVisibility: layout.tabVisibility,
      playerWidthPercent: layout.playerWidthPercent,
      activeTab: layout.activeTab,
      updatedAt: Date.now(),
    });
  }

  /**
   * Edit one preset in place — the tabs it turns on, their order, the player
   * width and the tab it opens.  Settings edits a preset with the same controls
   * as a channel layout, so this is the storage half of that: the returned
   * store is normalized, and the edit stamps `updatedAt` so a later import that
   * merges cannot quietly undo it.
   */
  function updatePreset(store, id, patch) {
    var next = normalizePresetStore(store);
    var current = next.items[id];
    if (!current) return next;
    var merged = Object.assign({}, current, patch || {});
    merged.updatedAt = Date.now();
    next.items[id] = normalizePreset(merged, id);
    return next;
  }

  // ── Backup: export / import everything ───────────────────────

  var BACKUP_FORMAT = "youtube-side-panel-backup";
  var BACKUP_VERSION = 1;

  function extensionVersion() {
    try {
      if (chrome && chrome.runtime && chrome.runtime.getManifest) {
        return chrome.runtime.getManifest().version || null;
      }
    } catch (_) {}
    return null;
  }

  /** Everything the extension stores, as one plain object. */
  function buildBackup() {
    return Promise.all([
      loadState(),
      loadChannelProfiles(),
      loadPresets(),
    ]).then(function (parts) {
      return {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        extensionVersion: extensionVersion(),
        exportedAt: new Date().toISOString(),
        storageMode: parts[0].mode,
        prefs: parts[0].prefs,
        layouts: parts[1],
        presets: parts[2],
      };
    });
  }

  /** Parse + identify a backup file without touching storage. */
  function parseBackup(text) {
    var data;
    try {
      data = JSON.parse(String(text == null ? "" : text));
    } catch (_) {
      return { ok: false, error: "That file is not valid JSON" };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, error: "That file does not contain a backup" };
    }
    if (data.format !== BACKUP_FORMAT) {
      return { ok: false, error: "Not a YouTube Side Panel backup file" };
    }
    return { ok: true, data: data };
  }

  function mergeLayoutMaps(local, incoming) {
    var out = Object.assign({}, local || {});
    Object.keys(incoming || {}).forEach(function (key) {
      var mine = out[key];
      var theirs = incoming[key];
      if (!mine || (theirs.updatedAt || 0) > (mine.updatedAt || 0)) out[key] = theirs;
    });
    return out;
  }

  function mergePresetStores(local, incoming) {
    var out = normalizePresetStore(local);
    var items = Object.assign({}, out.items);
    Object.keys(incoming.items || {}).forEach(function (id) {
      var theirs = incoming.items[id];
      if (!items[id] || (theirs.updatedAt || 0) > (items[id].updatedAt || 0)) items[id] = theirs;
    });
    out.items = items;
    return out;
  }

  /**
   * Write a backup file over this browser's data.
   *
   *   replace — the file becomes the truth: global default, every channel layout
   *             and every preset move, along with the storage mode.
   *   merge   — keep this browser's global default and add the file's channel
   *             layouts and presets, newest layout per channel winning.
   */
  function applyBackup(data, options) {
    options = options || {};
    var mode = options.mode === "merge" ? "merge" : "replace";
    var incomingPrefs = data && data.prefs ? normalizePrefs(data.prefs) : null;
    var incomingLayouts = normalizeProfiles(data && data.layouts);
    var incomingPresets = normalizePresetStore(data && data.presets);

    return loadState().then(function (current) {
      var nextPrefs = (mode === "replace" && incomingPrefs) ? incomingPrefs : current.prefs;
      var nextMode = (mode === "replace" && data && data.storageMode === "permanent")
        ? "permanent"
        : current.mode;

      return loadChannelProfiles().then(function (existing) {
        var layouts = mode === "merge"
          ? mergeLayoutMaps(existing, incomingLayouts)
          : incomingLayouts;

        return loadPresets().then(function (existingPresets) {
          var presets = mode === "merge"
            ? mergePresetStores(existingPresets, incomingPresets)
            : incomingPresets;

          return saveFull(nextMode, nextPrefs).then(function (result) {
            return saveChannelProfiles(layouts).then(function (savedLayouts) {
              return savePresets(presets).then(function (savedPresets) {
                // Stamp the schema so the v2 default flip cannot re-run over a
                // file that was written before it.
                var payload = {};
                payload[SCHEMA_VERSION_KEY] = SCHEMA_VERSION;
                return storageSet(payload).then(function () {
                  return notifyYouTubeTabs().then(function () {
                    return {
                      mode: mode,
                      storageMode: result.mode,
                      restoredLayouts: Object.keys(incomingLayouts).length,
                      totalLayouts: Object.keys(savedLayouts).length,
                      totalPresets: Object.keys(savedPresets.items).length,
                    };
                  });
                });
              });
            });
          });
        });
      });
    });
  }

  // ── Channel profiles ─────────────────────────────────────────
  // The only per-channel system: enabled tabs, their order, player width and
  // the tab that opens by default.  A channel without one uses the global prefs.

  function normalizeProfile(raw) {
    var src = raw && typeof raw === "object" ? raw : {};

    var known = {};
    ALL_TABS.forEach(function (t) { known[t] = true; });

    var order = [];
    var seen = {};
    var incoming = Array.isArray(src.tabOrder) ? src.tabOrder : [];
    incoming.forEach(function (tab) {
      if (known[tab] && !seen[tab]) {
        order.push(tab);
        seen[tab] = true;
      }
    });
    ALL_TABS.forEach(function (tab) {
      if (!seen[tab]) order.push(tab);
    });

    var srcVis = src.tabVisibility && typeof src.tabVisibility === "object"
      ? src.tabVisibility
      : {};
    var visibility = {};
    order.forEach(function (tab) {
      if (typeof srcVis[tab] === "boolean") visibility[tab] = srcVis[tab];
      else visibility[tab] = DEFAULT_HIDDEN_TABS.indexOf(tab) === -1;
    });
    if (!order.some(function (tab) { return visibility[tab]; })) {
      visibility[order[0]] = true;
    }

    var width = typeof src.playerWidthPercent === "number" && isFinite(src.playerWidthPercent)
      ? src.playerWidthPercent
      : DEFAULT_WIDTH;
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
      // true = created by editing a channel on the page, not saved explicitly.
      draft: src.draft === true,
      updatedAt: typeof src.updatedAt === "number" ? src.updatedAt : 0,
    };
  }

  function normalizeProfiles(raw) {
    var out = {};
    if (!raw || typeof raw !== "object") return out;
    Object.keys(raw).forEach(function (key) {
      var profile = raw[key];
      if (!key || !profile || typeof profile !== "object") return;
      out[key] = normalizeProfile(profile);
    });
    return out;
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

  /** Best display name for a profile: real name, then @handle, then key. */
  function profileDisplayName(key, profile) {
    if (!profile) return key;
    if (profile.label) return profile.label;
    var aliases = profile.aliases || [];
    for (var i = 0; i < aliases.length; i++) {
      if (aliases[i].charAt(0) === "@") return aliases[i];
    }
    return key;
  }

  function findProfile(map, relatedIds) {
    map = map || {};
    relatedIds = Array.isArray(relatedIds) ? relatedIds : [];
    for (var i = 0; i < relatedIds.length; i++) {
      if (map[relatedIds[i]]) return { key: relatedIds[i], profile: map[relatedIds[i]] };
    }
    var keys = Object.keys(map);
    for (var k = 0; k < keys.length; k++) {
      var aliases = map[keys[k]].aliases || [];
      for (var r = 0; r < relatedIds.length; r++) {
        if (aliases.indexOf(relatedIds[r]) !== -1) return { key: keys[k], profile: map[keys[k]] };
      }
    }
    return null;
  }

  function loadChannelProfiles() {
    return storageGet([PROFILES_KEY]).then(function (result) {
      return normalizeProfiles(result[PROFILES_KEY]);
    });
  }

  function saveChannelProfiles(profiles) {
    var normalized = pruneProfiles(normalizeProfiles(profiles));
    var payload = {};
    payload[PROFILES_KEY] = normalized;
    return storageSet(payload).then(function () { return normalized; });
  }

  /**
   * Parse a channel id from a UC… id, /channel/URL, or @handle URL (handle kept as @handle key).
   */
  function parseChannelRef(input) {
    if (!input || typeof input !== "string") return null;
    var s = input.trim();
    if (!s) return null;

    // Bare channel id
    if (/^UC[\w-]{20,}$/i.test(s)) return { id: s, label: null };

    try {
      var url = s.indexOf("://") === -1 && s.indexOf("youtube.com") !== -1
        ? new URL("https://" + s.replace(/^\/\//, ""))
        : new URL(s, "https://www.youtube.com");
      var path = url.pathname || "";

      var ch = path.match(/\/channel\/(UC[\w-]+)/i);
      if (ch) return { id: ch[1], label: null };

      var handle = path.match(/\/@([\w.-]+)/);
      if (handle) return { id: "@" + handle[1], label: "@" + handle[1] };

      var user = path.match(/\/user\/([\w.-]+)/);
      if (user) return { id: "user:" + user[1], label: user[1] };

      var c = path.match(/\/c\/([\w.-]+)/);
      if (c) return { id: "c:" + c[1], label: c[1] };
    } catch (_) {
      // not a URL
    }

    // @handle bare
    if (/^@[\w.-]+$/.test(s)) return { id: s, label: s };

    // Fallback: treat as opaque id if looks safe
    if (/^[\w.-]{3,64}$/.test(s)) return { id: s, label: s };
    return null;
  }

  function channelPageBase(ref) {
    if (isUcChannelId(ref.id)) {
      return "https://www.youtube.com/channel/" + ref.id;
    }
    if (ref.id && ref.id.charAt(0) === "@") {
      return "https://www.youtube.com/" + ref.id;
    }
    if (ref.id && ref.id.indexOf("user:") === 0) {
      return "https://www.youtube.com/user/" + ref.id.slice(5);
    }
    if (ref.id && ref.id.indexOf("c:") === 0) {
      return "https://www.youtube.com/c/" + ref.id.slice(2);
    }
    if (ref.label && ref.label.charAt(0) === "@") {
      return "https://www.youtube.com/" + ref.label;
    }
    return null;
  }

  /**
   * Only these surfaces:
   *  1) channel home
   *  2) about (description / primary links)
   *  3) channels tab (featured channels section)
   */
  function channelPageTargets(ref) {
    var base = channelPageBase(ref);
    if (!base) return [];
    return [
      { url: base, kind: "home" },
      { url: base + "/about", kind: "about" },
      { url: base + "/channels", kind: "featured" },
    ];
  }

  function extractYtInitialData(html) {
    if (!html) return null;
    var patterns = [
      /var\s+ytInitialData\s*=\s*(\{.+?\})\s*;\s*<\/script>/s,
      /window\["ytInitialData"\]\s*=\s*(\{.+?\})\s*;\s*<\/script>/s,
      /ytInitialData\s*=\s*(\{.+?\})\s*;\s*<\/script>/s,
    ];
    for (var i = 0; i < patterns.length; i++) {
      var m = html.match(patterns[i]);
      if (!m) continue;
      try {
        return JSON.parse(m[1]);
      } catch (_) {}
    }
    return null;
  }

  function textFromRuns(obj) {
    if (!obj) return null;
    if (typeof obj === "string") return obj;
    if (obj.simpleText) return obj.simpleText;
    if (Array.isArray(obj.runs)) {
      return obj.runs.map(function (r) { return r.text || ""; }).join("");
    }
    return null;
  }

  /**
   * Normalize vanity URLs / handles to "@name".
   * e.g. "http://www.youtube.com/@destiny" → "@destiny"
   */
  function normalizeHandle(value) {
    if (value == null) return null;
    var s = String(value).trim();
    if (!s) return null;
    var m = s.match(/@([\w.-]+)/);
    if (m) return "@" + m[1];
    // bare handle only (no scheme/path)
    if (/^[\w.-]{2,64}$/.test(s) && s.indexOf("/") === -1) return "@" + s;
    return null;
  }

  function addDiscovered(into, id, label) {
    if (!id) return;
    if (isUcChannelId(id)) {
      if (!into[id]) into[id] = { id: id, label: null };
      if (label && !into[id].label) into[id].label = String(label).trim() || null;
      return;
    }
    // @handle fallback only when no UC is known yet
    if (typeof id === "string" && id.charAt(0) === "@") {
      if (!into[id]) into[id] = { id: id, label: id };
    }
  }

  function channelIdFromNav(nav) {
    if (!nav) return null;
    var be = nav.browseEndpoint || (nav.commandMetadata && nav.commandMetadata.webCommandMetadata);
    if (nav.browseEndpoint && nav.browseEndpoint.browseId) {
      return nav.browseEndpoint.browseId;
    }
    if (nav.commandMetadata && nav.commandMetadata.webCommandMetadata &&
        nav.commandMetadata.webCommandMetadata.url) {
      var u = nav.commandMetadata.webCommandMetadata.url;
      var m = String(u).match(/\/channel\/(UC[\w-]+)/i);
      if (m) return m[1];
      var h = String(u).match(/\/@([\w.-]+)/);
      if (h) return "@" + h[1];
    }
    return null;
  }

  /** Featured channel cards only (home shelves + Channels tab). */
  function collectFeaturedFromYtData(data, into) {
    into = into || {};

    function walk(node, depth, inFeaturedContext) {
      if (!node || depth > 50) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1, inFeaturedContext);
        return;
      }
      if (typeof node !== "object") return;

      var titleText = textFromRuns(node.title) || textFromRuns(node.header) || "";
      var nextFeatured = inFeaturedContext;
      if (titleText && /feature/i.test(titleText)) nextFeatured = true;

      // Explicit channel cards — treat as featured when in a featured shelf,
      // or always when it's a dedicated channel/grid channel renderer on
      // home/channels surfaces (YouTube uses these for featured channels).
      var cr = node.channelRenderer || node.gridChannelRenderer;
      if (cr) {
        var cid = cr.channelId || channelIdFromNav(cr.navigationEndpoint);
        var label = textFromRuns(cr.title);
        if (cid) addDiscovered(into, cid, label);
      }

      for (var k in node) {
        if (Object.prototype.hasOwnProperty.call(node, k)) {
          walk(node[k], depth + 1, nextFeatured);
        }
      }
    }

    walk(data, 0, false);
    return into;
  }

  /**
   * About page only: description / primary links (not every UC id on the page).
   */
  function collectAboutDescriptionLinks(data, into) {
    into = into || {};

    function addUrl(url, label) {
      if (!url) return;
      var u = String(url);
      // YouTube often prefixes redirects
      u = u.replace(/^https?:\/\/(www\.)?youtube\.com\/redirect\?.*q=([^&]+).*/i, function (_, __, q) {
        try { return decodeURIComponent(q); } catch (e) { return u; }
      });
      var ch = u.match(/\/channel\/(UC[\w-]+)/i);
      if (ch) {
        addDiscovered(into, ch[1], label || null);
        return;
      }
      var h = u.match(/(?:youtube\.com\/|\/\/)@([\w.-]+)/i);
      if (h) addDiscovered(into, "@" + h[1], label || ("@" + h[1]));
    }

    function walk(node, depth) {
      if (!node || depth > 50) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (typeof node !== "object") return;

      // Classic about metadata primary links
      if (node.channelAboutFullMetadataRenderer) {
        var meta = node.channelAboutFullMetadataRenderer;
        var links = meta.primaryLinks || [];
        for (var li = 0; li < links.length; li++) {
          var link = links[li];
          var title = textFromRuns(link.title);
          var href = link.navigationEndpoint && (
            (link.navigationEndpoint.urlEndpoint && link.navigationEndpoint.urlEndpoint.url) ||
            (link.navigationEndpoint.commandMetadata &&
              link.navigationEndpoint.commandMetadata.webCommandMetadata &&
              link.navigationEndpoint.commandMetadata.webCommandMetadata.url)
          );
          addUrl(href, title);
        }
        // Description text may embed channel URLs
        var desc = textFromRuns(meta.description);
        if (desc) {
          var re = /https?:\/\/(?:www\.)?youtube\.com\/(?:channel\/(UC[\w-]+)|@([\w.-]+))/gi;
          var m;
          while ((m = re.exec(desc)) !== null) {
            if (m[1]) addDiscovered(into, m[1], null);
            if (m[2]) addDiscovered(into, "@" + m[2], "@" + m[2]);
          }
        }
      }

      // Newer about view models
      if (node.aboutChannelViewModel && node.aboutChannelViewModel.links) {
        var avLinks = node.aboutChannelViewModel.links;
        if (Array.isArray(avLinks)) {
          avLinks.forEach(function (l) {
            addUrl(l.channelExternalLinkViewModel && l.channelExternalLinkViewModel.link &&
              l.channelExternalLinkViewModel.link.content, null);
            addUrl(l.url || l.link || (l.commandRuns && l.commandRuns[0] && l.commandRuns[0].onTap), null);
          });
        }
      }

      // Generic urlEndpoint only when it looks like a YouTube channel link
      if (node.urlEndpoint && node.urlEndpoint.url) {
        var u = String(node.urlEndpoint.url);
        if (/youtube\.com\/(channel\/UC|@)/i.test(u) || /\/channel\/UC/i.test(u)) {
          addUrl(u, null);
        }
      }

      for (var k in node) {
        if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k], depth + 1);
      }
    }

    walk(data, 0);
    return into;
  }

  /**
   * Home page: featured channel cards only (channelRenderer / gridChannelRenderer).
   */
  function collectHomeFeatured(data, into) {
    return collectFeaturedFromYtData(data, into);
  }

  /**
   * Name + id of the channel page itself (what the user added).
   * Linked/featured cards already carry titles; the main UC… id does not
   * unless we read channel header / metadata.
   */
  function extractOwnerChannelMeta(data, html) {
    var meta = { id: null, title: null, handle: null };

    function consider(id, title, handle) {
      if (id && isUcChannelId(id) && !meta.id) meta.id = id;
      if (title && !meta.title) {
        var t = String(title).trim();
        // Don't treat a vanity URL as the channel title
        if (t && !/^https?:\/\//i.test(t) && t.indexOf("youtube.com") === -1) {
          meta.title = t;
        }
      }
      if (handle && !meta.handle) {
        meta.handle = normalizeHandle(handle);
      }
    }

    function walk(node, depth) {
      if (!node || depth > 40) return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }
      if (typeof node !== "object") return;

      if (node.channelMetadataRenderer) {
        var cm = node.channelMetadataRenderer;
        consider(
          cm.externalId || cm.channelId,
          cm.title,
          cm.vanityChannelUrl || cm.ownerUrls && cm.ownerUrls[0]
        );
      }

      if (node.c4TabbedHeaderRenderer) {
        var h = node.c4TabbedHeaderRenderer;
        consider(
          h.channelId,
          textFromRuns(h.title) || h.title,
          h.channelHandleText && textFromRuns(h.channelHandleText)
        );
      }

      if (node.pageHeaderViewModel && node.pageHeaderViewModel.title) {
        var pt = node.pageHeaderViewModel.title;
        var pTitle = textFromRuns(pt) || (pt.content && pt.content) || null;
        if (pTitle) consider(null, pTitle, null);
      }

      // Dynamic header metadata used on some channel layouts
      if (node.topicChannelDetailsRenderer) {
        var t = node.topicChannelDetailsRenderer;
        consider(t.channelId, textFromRuns(t.title), null);
      }

      if (node.channelAboutFullMetadataRenderer) {
        var ab = node.channelAboutFullMetadataRenderer;
        consider(
          ab.channelId,
          textFromRuns(ab.title) || ab.title && ab.title.simpleText,
          null
        );
      }

      if (node.microformatDataRenderer) {
        var mf = node.microformatDataRenderer;
        // urlCanonical often contains /@handle or /channel/UC
        if (mf.urlCanonical) {
          var uc = String(mf.urlCanonical).match(/\/channel\/(UC[\w-]+)/i);
          if (uc) consider(uc[1], mf.title || null, null);
          var hh = String(mf.urlCanonical).match(/\/@([\w.-]+)/);
          if (hh) consider(null, mf.title || null, "@" + hh[1]);
        }
        if (mf.title) consider(null, mf.title, null);
      }

      for (var k in node) {
        if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k], depth + 1);
      }
    }

    if (data) walk(data, 0);

    // HTML fallbacks
    if (html) {
      if (!meta.title) {
        var og = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i);
        if (og) {
          var t = og[1]
            .replace(/ - YouTube$/i, "")
            .replace(/&#39;/g, "'")
            .replace(/&amp;/g, "&")
            .replace(/&quot;/g, '"')
            .trim();
          if (t) meta.title = t;
        }
      }
      if (!meta.id) {
        var browse = html.match(/"browseId"\s*:\s*"(UC[\w-]{20,})"/);
        if (browse) meta.id = browse[1];
      }
      if (!meta.id) {
        var ext = html.match(/"externalId"\s*:\s*"(UC[\w-]{20,})"/);
        if (ext) meta.id = ext[1];
      }
      if (!meta.handle) {
        var van = html.match(/"vanityChannelUrl"\s*:\s*"([^"]+)"/);
        if (van) meta.handle = normalizeHandle(van[1]);
      }
    }

    return meta;
  }

  /**
   * Discover related channels from:
   *  - home page featured channel cards
   *  - about page description / primary links
   *  - featured channels (channels tab cards)
   * Does not bulk-scrape every UC id on the page.
   */
  function discoverRelatedChannels(ref) {
    var targets = channelPageTargets(ref);
    if (!targets.length) {
      return Promise.resolve([{ id: ref.id, label: ref.label || null, primary: true }]);
    }

    return Promise.all(targets.map(function (t) {
      return fetch(t.url, {
        credentials: "omit",
        redirect: "follow",
        headers: { "Accept": "text/html" },
      }).then(function (res) {
        if (!res.ok) return { kind: t.kind, html: "" };
        return res.text().then(function (html) {
          return { kind: t.kind, html: html };
        });
      }).catch(function () {
        return { kind: t.kind, html: "" };
      });
    })).then(function (pages) {
      var found = {};
      var owner = { id: null, title: null, handle: null };

      pages.forEach(function (page) {
        if (!page.html) return;
        var data = extractYtInitialData(page.html);
        // Prefer home/about for the main channel's own name
        if (page.kind === "home" || page.kind === "about") {
          var o = extractOwnerChannelMeta(data, page.html);
          if (o.id && !owner.id) owner.id = o.id;
          if (o.title && !owner.title) owner.title = o.title;
          if (o.handle && !owner.handle) owner.handle = o.handle;
        }
        if (!data) return;
        if (page.kind === "about") {
          collectAboutDescriptionLinks(data, found);
        } else if (page.kind === "home") {
          collectHomeFeatured(data, found);
        } else if (page.kind === "featured") {
          collectFeaturedFromYtData(data, found);
        }
      });

      // Resolve primary id (typed UC… wins; otherwise page owner id)
      var primaryId = isUcChannelId(ref.id) ? ref.id : (owner.id || ref.id);
      var primaryLabel = ref.label || owner.title || owner.handle || null;

      if (!found[primaryId]) {
        found[primaryId] = { id: primaryId, label: primaryLabel };
      } else if (!found[primaryId].label && primaryLabel) {
        found[primaryId].label = primaryLabel;
      }
      // Always prefer the page title for the main channel when we got one
      if (owner.title) found[primaryId].label = owner.title;
      else if (!found[primaryId].label && owner.handle) found[primaryId].label = owner.handle;

      found[primaryId].primary = true;
      if (owner.handle && owner.handle !== primaryId) {
        var aliases = found[primaryId].aliases || [];
        if (aliases.indexOf(owner.handle) === -1) aliases.push(owner.handle);
        // Store handle on the object for upsert (aliases field used later by save path)
        found[primaryId]._handle = owner.handle;
      }

      var list = [];
      Object.keys(found).forEach(function (key) {
        var item = found[key];
        if (isUcChannelId(item.id) || item.primary) list.push(item);
      });

      var seen = {};
      var out = [];
      list.forEach(function (item) {
        if (seen[item.id]) {
          if (item.label && !seen[item.id].label) seen[item.id].label = item.label;
          if (item.primary) {
            seen[item.id].primary = true;
            if (item.label) seen[item.id].label = item.label;
          }
          return;
        }
        seen[item.id] = item;
        out.push(item);
      });

      out.sort(function (a, b) {
        if (a.primary && !b.primary) return -1;
        if (!a.primary && b.primary) return 1;
        var la = (a.label || a.id).toLowerCase();
        var lb = (b.label || b.id).toLowerCase();
        return la < lb ? -1 : la > lb ? 1 : 0;
      });

      return out.length ? out : [{ id: primaryId, label: primaryLabel, primary: true }];
    });
  }

  function formatBytes(n) {
    if (n == null || !isFinite(n) || n < 0) return "—";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + " KB";
    return (n / (1024 * 1024)).toFixed(2) + " MB";
  }

  function estimateBytes(value) {
    try {
      return new Blob([JSON.stringify(value)]).size;
    } catch (_) {
      try {
        return unescape(encodeURIComponent(JSON.stringify(value))).length;
      } catch (__) {
        return 0;
      }
    }
  }

  /**
   * Measure storage for the prefs, channel-layout and preset keys.
   * Uses chrome.storage.local.getBytesInUse when available.
   */
  function getStorageUsage() {
    return new Promise(function (resolve) {
      var keys = [STORAGE_MODE_KEY, PREFS_KEY, PROFILES_KEY, PRESETS_KEY];
      var fallback = function () {
        storageGet(keys).then(function (data) {
          var prefsBytes = estimateBytes({
            mode: data[STORAGE_MODE_KEY],
            prefs: data[PREFS_KEY],
          });
          var layoutsBytes = estimateBytes(data[PROFILES_KEY] || {});
          var presetsBytes = estimateBytes(data[PRESETS_KEY] || {});
          resolve({
            prefsBytes: prefsBytes,
            layoutsBytes: layoutsBytes,
            presetsBytes: presetsBytes,
            totalBytes: prefsBytes + layoutsBytes + presetsBytes,
            quotaBytes: chrome.storage.local.QUOTA_BYTES || 5242880,
            estimated: true,
          });
        });
      };

      if (!chrome.storage.local.getBytesInUse) {
        fallback();
        return;
      }

      try {
        chrome.storage.local.getBytesInUse([STORAGE_MODE_KEY, PREFS_KEY], function (prefsBytes) {
          if (chrome.runtime.lastError) {
            fallback();
            return;
          }
          chrome.storage.local.getBytesInUse([PROFILES_KEY], function (layoutsBytes) {
            if (chrome.runtime.lastError) {
              fallback();
              return;
            }
            chrome.storage.local.getBytesInUse([PRESETS_KEY], function (presetsBytes) {
              if (chrome.runtime.lastError) presetsBytes = 0;
              resolve({
                prefsBytes: prefsBytes || 0,
                layoutsBytes: layoutsBytes || 0,
                presetsBytes: presetsBytes || 0,
                totalBytes: (prefsBytes || 0) + (layoutsBytes || 0) + (presetsBytes || 0),
                quotaBytes: chrome.storage.local.QUOTA_BYTES || 5242880,
                estimated: false,
              });
            });
          });
        });
      } catch (_) {
        fallback();
      }
    });
  }

  function storageRemove(keys) {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.remove(keys, function () {
          resolve(!chrome.runtime.lastError);
        });
      } catch (_) {
        resolve(false);
      }
    });
  }

  global.YTSPPrefs = {
    ALL_TABS: ALL_TABS,
    STORAGE_MODE_KEY: STORAGE_MODE_KEY,
    PREFS_KEY: PREFS_KEY,
    PROFILES_KEY: PROFILES_KEY,
    PRESETS_KEY: PRESETS_KEY,
    SCHEMA_VERSION: SCHEMA_VERSION,
    SCHEMA_VERSION_KEY: SCHEMA_VERSION_KEY,
    runSchemaMigrations: runSchemaMigrations,
    DEFAULT_HIDDEN_TABS: DEFAULT_HIDDEN_TABS,
    presetLayout: presetLayout,
    updatePreset: updatePreset,
    PRESET_STORE_VERSION: PRESET_STORE_VERSION,
    builtInPresets: builtInPresets,
    defaultPresetStore: defaultPresetStore,
    normalizePreset: normalizePreset,
    normalizePresets: normalizePresets,
    loadPresets: loadPresets,
    savePresets: savePresets,
    makePresetFromLayout: makePresetFromLayout,
    newPresetId: newPresetId,
    BACKUP_FORMAT: BACKUP_FORMAT,
    buildBackup: buildBackup,
    parseBackup: parseBackup,
    applyBackup: applyBackup,
    normalizeProfile: normalizeProfile,
    normalizeProfiles: normalizeProfiles,
    pruneProfiles: pruneProfiles,
    profileDisplayName: profileDisplayName,
    findProfile: findProfile,
    loadChannelProfiles: loadChannelProfiles,
    saveChannelProfiles: saveChannelProfiles,
    TAB_LABELS: TAB_LABELS,
    tabLabel: tabLabel,
    MSG_PREFS_CHANGED: MSG_PREFS_CHANGED,
    DEFAULT_WIDTH: DEFAULT_WIDTH,
    DEFAULT_MIN_SIDEBAR: DEFAULT_MIN_SIDEBAR,
    defaultPrefs: defaultPrefs,
    defaultVisibility: defaultVisibility,
    normalizePrefs: normalizePrefs,
    /** shared/feature-prefs.js (FIELDS/KEYS/normalize), or null if not loaded. */
    FEATURES: global.YTSPFeatures || null,
    resetLayoutFields: resetLayoutFields,
    loadState: loadState,
    saveFull: saveFull,
    notifyYouTubeTabs: notifyYouTubeTabs,
    openOptionsPage: openOptionsPage,
    storageGet: storageGet,
    storageSet: storageSet,
    storageRemove: storageRemove,
    migrateMemoryToChannelLayouts: migrateMemoryToChannelLayouts,
    parseChannelRef: parseChannelRef,
    discoverRelatedChannels: discoverRelatedChannels,
    formatBytes: formatBytes,
    getStorageUsage: getStorageUsage,
    isUcChannelId: isUcChannelId,
    pickCanonicalChannelId: pickCanonicalChannelId,
    mergeChannelEntries: mergeChannelEntries,
    consolidateChannels: consolidateChannels,
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
