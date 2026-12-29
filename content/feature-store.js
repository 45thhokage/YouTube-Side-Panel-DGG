/**
 * feature-store.js — live feature settings for the document_start content
 * scripts (playback-tweaks, row-fixer, playlist-duration).
 *
 *   YTSPFeatureStore.subscribe(fn)  calls fn(features, previous) once with the
 *   defaults, again when chrome.storage answers, and on every later change to
 *   ytspPrefs.  `features` is shared/feature-prefs.js normalize() output.
 */
(function () {
  "use strict";

  if (window.YTSPFeatureStore) return;
  var F = window.YTSPFeatures;
  var PREFS_KEY = "ytspPrefs";
  var current = F.defaults();
  var listeners = [];

  function set(raw) {
    var prev = current;
    current = F.normalize(raw);
    listeners.forEach(function (fn) {
      try { fn(current, prev); } catch (e) { console.warn("[YTSP]", e); }
    });
  }

  window.YTSPFeatureStore = {
    get: function () { return current; },
    subscribe: function (fn) {
      listeners.push(fn);
      try { fn(current, null); } catch (e) { console.warn("[YTSP]", e); }
    },
  };

  try {
    chrome.storage.local.get([PREFS_KEY], function (result) {
      if (chrome.runtime.lastError) return;
      set(result && result[PREFS_KEY]);
    });
    chrome.storage.onChanged.addListener(function (changes, areaName) {
      if (areaName !== "local" || !changes[PREFS_KEY]) return;
      set(changes[PREFS_KEY].newValue);
    });
  } catch (_) {
    // Extension context gone (extension reloaded); keep the last values.
  }
})();
