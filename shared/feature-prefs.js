/**
 * shared/feature-prefs.js — the page features that live alongside the side
 * panel, stored as fields of `ytspPrefs` (chrome.storage.local).
 *
 * ONE definition for the popup, Settings and every content script:
 *   - shared/prefs-lib.js and content/prefs.js merge normalizeFeatures() into
 *     their own normalizePrefs(), so no writer ever drops these fields;
 *   - content/playback-tweaks.js, content/row-fixer.js and
 *     content/playlist-duration.js read them straight from storage.
 *
 * Every field is flat (boolean or integer) so a page can bind a control to it
 * by key alone: FEATURE_FIELDS lists type, default and range for each one.
 */
(function (global) {
  "use strict";

  /**
   * type "bool": on/off.  type "int": whole number clamped to [min, max].
   * group: which feature the field belongs to (for building UI sections).
   * master: true on the field that switches its whole group on or off.
   */
  var FEATURE_FIELDS = {
    // ── Playback ─────────────────────────────────────────────
    killChannelAutoplay:   { group: "playback", type: "bool", def: true },
    hideEmbedPauseOverlay: { group: "playback", type: "bool", def: true },

    // ── Playlist duration (playlist pages + watch-page playlist panel) ──
    playlistDuration:        { group: "playlist", type: "bool", def: true, master: true },
    /** Also show "at 1.25x / 1.5x / 1.75x / 2x" times. */
    playlistDurationSpeeds:  { group: "playlist", type: "bool", def: true },
    /** Sort buttons on playlist pages (duration, views, upload date, channel). */
    playlistSort:            { group: "playlist", type: "bool", def: true },

    // ── Row Fixer (home, subscriptions, channel grids) ───────
    rowFixer:                { group: "rows", type: "bool", def: true, master: true },
    /** Fewer items per row on narrow windows (≤640 / ≤768 / ≤1000 px). */
    rowDynamic:              { group: "rows", type: "bool", def: false },
    rowVideosPerRow:         { group: "rows", type: "int", def: 5, min: 1, max: 10 },
    rowPostsPerRow:          { group: "rows", type: "int", def: 3, min: 1, max: 6 },
    rowShortsPerRow:         { group: "rows", type: "int", def: 9, min: 2, max: 20 },
    rowChannelVideosPerRow:  { group: "rows", type: "int", def: 4, min: 1, max: 10 },
    rowChannelShortsPerRow:  { group: "rows", type: "int", def: 8, min: 2, max: 20 },
    rowChannelWide:          { group: "rows", type: "bool", def: false },
    rowHideAvatars:          { group: "rows", type: "bool", def: false },
    rowFullTitles:           { group: "rows", type: "bool", def: true },
    rowHideShorts:           { group: "rows", type: "bool", def: false },
  };

  var FEATURE_KEYS = Object.keys(FEATURE_FIELDS);

  function defaultFeatures() {
    var out = {};
    FEATURE_KEYS.forEach(function (k) { out[k] = FEATURE_FIELDS[k].def; });
    return out;
  }

  function normalizeField(key, value) {
    var f = FEATURE_FIELDS[key];
    if (!f) return undefined;
    if (f.type === "bool") return typeof value === "boolean" ? value : f.def;
    var n = typeof value === "number" ? value : parseInt(value, 10);
    if (!isFinite(n)) return f.def;
    return Math.max(f.min, Math.min(f.max, Math.round(n)));
  }

  /** Feature fields of `src` (ytspPrefs or a partial), each valid or its default. */
  function normalizeFeatures(src) {
    var s = src && typeof src === "object" ? src : {};
    var out = {};
    FEATURE_KEYS.forEach(function (k) { out[k] = normalizeField(k, s[k]); });
    return out;
  }

  global.YTSPFeatures = {
    FIELDS: FEATURE_FIELDS,
    KEYS: FEATURE_KEYS,
    defaults: defaultFeatures,
    normalize: normalizeFeatures,
    normalizeField: normalizeField,
  };
})(typeof self !== "undefined" ? self : this);
