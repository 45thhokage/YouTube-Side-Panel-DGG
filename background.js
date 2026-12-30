/* Background service worker — Manifest V3.
 * Firefox runs this as an event page instead: importScripts does not exist
 * there, and its manifest (scripts/build-firefox.js) lists the same files. */

// Classic MV3 worker: load the shared cookie logic before anything else.
// Guarded so a missing module degrades to "no session bridge" instead of
// taking the whole worker (and with it the extension's prefs) down.
try { importScripts("shared/dgg-session.js"); } catch (_) {}
// The shared schema/normalisation, so the migrations below cannot drift from
// the pages that read the same keys.  Guarded for the same reason.
try { importScripts("shared/feature-prefs.js"); } catch (_) {}
try { importScripts("shared/prefs-lib.js"); } catch (_) {}
if (typeof importScripts === "function") importScripts("shared/video-tags.js");

var DggSession = self.YTSPDggSession || null;

var STORAGE_MODE_KEY = "ytspStorageMode";
var PREFS_KEY = "ytspPrefs";

/**
 * Session mode: prefs live in chrome.storage.local (content scripts can read
 * them). Wipe ytspPrefs when the browser starts only in explicit session mode.
 * Channel layouts and presets are always kept until the user clears them.
 */
function clearSessionPrefsIfNeeded() {
  chrome.storage.local.get([STORAGE_MODE_KEY], function (result) {
    if (chrome.runtime.lastError) return;
    var mode = result[STORAGE_MODE_KEY] === "session" ? "session" : "permanent";
    if (mode === "permanent") return;
    chrome.storage.local.remove([PREFS_KEY], function () {
      void chrome.runtime.lastError;
    });
  });
}

/* ────────────────────────────────────────────────────────────────────
 * destiny.gg session bridge
 *
 * The dgg tab is a destiny.gg iframe under youtube.com, so it is a
 * cross-site frame: the user's session cookie (set without a SameSite
 * attribute, i.e. Lax) is not attached to the frame's requests, and when
 * third-party cookies are blocked the frame reads a jar partitioned by
 * the top-level site anyway.  The chat authenticates at its connection
 * handshake, so this has to be fixed before it connects.
 *
 * The rules:
 *   - the authentic session lives in the unpartitioned jar; a copy that
 *     only exists in a partitioned (panel) jar is never a source
 *   - re-issue each destiny.gg cookie as SameSite=None; Secure, keeping
 *     its name, value, scope, path, httpOnly and expiry
 *   - write a copy into the jar the frame reads, aimed at each jar it
 *     might be in
 *   - keep up with new logins / rotated tokens via cookies.onChanged
 *   - report booleans and counts only; never a cookie value
 * ──────────────────────────────────────────────────────────────────── */

var MSG_SESSION_SYNC = "ytsp-dgg-session-sync";
var MSG_FRAME_SESSION = "ytsp-dgg-frame-session";
var MSG_FRAME_REPORT = "ytsp-dgg-frame-report";
/**
 * Sent by content/dgg-frame.js from inside the chat frame: a chat message
 * mentions the user, or the user read the chat.  Both are relayed to the tab's
 * content script, which owns the badge on the Dgg chip — a cross-site frame
 * cannot paint anything in the panel itself.
 */
var MSG_DGG_MENTION = "ytsp-dgg-mention";
var MSG_DGG_MENTIONS_SEEN = "ytsp-dgg-mentions-seen";
var DGG_SYNC_DEBOUNCE_MS = 300;

var dggSyncTimer = null;
var dggSyncInFlight = false;
var dggSyncAgain = false;
/** CookiePartitionKey of the jar the dgg frame reads, once we have seen it. */
var dggFrameKey = null;

function dggCookiesGetAll(filter) {
  return new Promise(function (resolve) {
    if (!chrome.cookies || !chrome.cookies.getAll) {
      resolve([]);
      return;
    }
    try {
      chrome.cookies.getAll(filter, function (list) {
        void chrome.runtime.lastError;
        resolve(Array.isArray(list) ? list : []);
      });
    } catch (_) {
      resolve([]);
    }
  });
}

function dggCookieSet(details) {
  return new Promise(function (resolve) {
    if (!chrome.cookies || !chrome.cookies.set) {
      resolve(false);
      return;
    }
    try {
      chrome.cookies.set(details, function (cookie) {
        var err = chrome.runtime.lastError;
        resolve(!err && !!cookie);
      });
    } catch (_) {
      resolve(false);
    }
  });
}

/**
 * The partition key of the jar a sender reads from.  Chrome can report it
 * directly (cookies.getPartitionKey); otherwise it is derived from the
 * sender tab's top-level URL, which is exactly what a youtube.com page is.
 */
function dggPartitionKeyFor(sender) {
  return new Promise(function (resolve) {
    if (!DggSession) {
      resolve(null);
      return;
    }
    var tab = sender && sender.tab;
    if (chrome.cookies && chrome.cookies.getPartitionKey && tab &&
        typeof tab.id === "number" && typeof sender.frameId === "number") {
      try {
        chrome.cookies.getPartitionKey({ tabId: tab.id, frameId: sender.frameId }, function (key) {
          void chrome.runtime.lastError;
          if (key && typeof key.topLevelSite === "string" && key.topLevelSite) resolve(key);
          else resolve(dggPartitionKeyFromUrl(tab.url));
        });
        return;
      } catch (_) {}
    }
    resolve(dggPartitionKeyFromUrl(tab && tab.url));
  });
}

function dggPartitionKeyFromUrl(url) {
  if (!DggSession || !url) return null;
  var candidates = DggSession.partitionCandidates(url);
  if (!candidates.length) return null;
  // Chrome keys partitioned cookies by the top-level site (scheme + eTLD+1).
  return { topLevelSite: candidates[candidates.length - 1] };
}

/**
 * Rewrite the authentic session cookies in place and copy them into the
 * frame's jar (when one is known).  Resolves with counts only.
 */
function runDggSessionSync(frameKey) {
  if (!DggSession) {
    return Promise.resolve({ ok: false, found: 0, rewrote: 0, copied: 0, failed: 0, changed: false });
  }

  // Pass the browser's own key through untouched: dropping the
  // cross-site-ancestor bit would aim the copy at a jar the frame is not in.
  var jarKey = frameKey && frameKey.topLevelSite ? frameKey : null;

  return dggCookiesGetAll({ domain: DggSession.DGG_DOMAIN }).then(function (sources) {
    var jars = [{ partitionKey: null, cookies: sources }];
    var prepared = Promise.resolve();

    if (jarKey) {
      prepared = prepared.then(function () {
        return dggCookiesGetAll({
          domain: DggSession.DGG_DOMAIN,
          partitionKey: jarKey,
        }).then(function (cookies) {
          jars.push({ partitionKey: jarKey, cookies: cookies });
        });
      });
    }

    return prepared.then(function () {
      var plan = DggSession.planSessionSync(sources, jars);
      var rewrote = 0;
      var copied = 0;
      var failed = 0;
      var writes = Promise.resolve();

      plan.actions.forEach(function (action) {
        writes = writes.then(function () {
          return dggCookieSet(action.details).then(function (ok) {
            if (!ok) { failed++; return; }
            if (action.kind === "copy") copied++; else rewrote++;
          });
        });
      });

      return writes.then(function () {
        return DggSession.summaryOf({
          ok: failed === 0,
          found: plan.found,
          rewrote: rewrote,
          copied: copied,
          failed: failed,
          changed: plan.changed,
        });
      });
    });
  }).catch(function () {
    return DggSession.summaryOf({ ok: false, failed: 1 });
  });
}

/** Coalesce bursts of cookie changes into one sync. */
function scheduleDggSessionSync(frameKey) {
  if (frameKey) dggFrameKey = frameKey;
  if (dggSyncTimer !== null) clearTimeout(dggSyncTimer);
  dggSyncTimer = setTimeout(function () {
    dggSyncTimer = null;
    runDggSessionSyncQueued();
  }, DGG_SYNC_DEBOUNCE_MS);
}

function runDggSessionSyncQueued() {
  if (dggSyncInFlight) {
    dggSyncAgain = true;
    return;
  }
  dggSyncInFlight = true;
  var finish = function () {
    dggSyncInFlight = false;
    if (dggSyncAgain) {
      dggSyncAgain = false;
      runDggSessionSyncQueued();
    }
  };
  runDggSessionSync(dggFrameKey).then(finish, finish);
}

if (chrome.cookies && chrome.cookies.onChanged) {
  chrome.cookies.onChanged.addListener(function (change) {
    try {
      if (!DggSession || !DggSession.isSessionCookieChange(change)) return;
      // A new login or a rotated token; make it eligible again.  Our own
      // writes never land here, so this cannot loop.
      scheduleDggSessionSync(null);
    } catch (_) {}
  });
}

if (chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
    if (!message || typeof message.type !== "string") return;

    if (message.type === "ytsp-get-video-tags") {
      YTSPVideoTags.fetchTags(message.videoId).then(function (tags) {
        sendResponse({ videoId: message.videoId, tags: tags });
      }, function (error) {
        sendResponse({ videoId: message.videoId, error: error.message || "Could not load video tags. Try again." });
      });
      return true;
    }

    if (message.type === MSG_SESSION_SYNC) {
      dggPartitionKeyFor(sender).then(function (key) {
        if (key) dggFrameKey = key;
        return runDggSessionSync(key || dggFrameKey);
      }).then(function (result) {
        try { sendResponse(result); } catch (_) {}
      }, function () {
        try { sendResponse(DggSession.summaryOf({ ok: false, failed: 1 })); } catch (_) {}
      });
      return true;
    }

    if (message.type === MSG_FRAME_SESSION) {
      dggPartitionKeyFor(sender).then(function (key) {
        if (key) dggFrameKey = key;
        return runDggSessionSync(key || dggFrameKey).then(function (result) {
          return dggCookiesGetAll({ domain: DggSession.DGG_DOMAIN }).then(function (sources) {
            var payload = DggSession.frameCookiePayloadFrom(sources);
            return { ok: result.ok === true, count: payload.length, cookies: payload };
          });
        });
      }).then(function (response) {
        try { sendResponse(response); } catch (_) {}
      }, function () {
        try { sendResponse({ ok: false, count: 0, cookies: [] }); } catch (_) {}
      });
      return true;
    }

    if (message.type === MSG_FRAME_REPORT) {
      // Diagnostics only: how many cookies the frame's document wrote.
      try { sendResponse({ ok: true }); } catch (_) {}
      return true;
    }

    if (message.type === MSG_DGG_MENTION || message.type === MSG_DGG_MENTIONS_SEEN) {
      // From inside the chat frame, which knows only that it was mentioned.
      // The badge belongs to the tab's content script: relay, and relay a
      // frame with no tab behind it nowhere.
      var mentionedIn = sender && sender.tab ? sender.tab.id : null;
      if (typeof mentionedIn === "number" && chrome.tabs && chrome.tabs.sendMessage) {
        try {
          chrome.tabs.sendMessage(mentionedIn, { type: message.type }, function () {
            void chrome.runtime.lastError;
          });
        } catch (_) {}
      }
      try { sendResponse({ ok: true }); } catch (_) {}
      return true;
    }
    return;
  });
}

/* ────────────────────────────────────────────────────────────────────
 * Layout migrations
 *
 * The per-video / per-channel "layout memory" store (ytspMemory) is gone in
 * favour of channel layouts, so whatever it held is folded into the new store
 * once, and the schema marker records that the stored prefs have been through
 * today's normalizer.  Both are idempotent: they return immediately once there
 * is nothing left to do, so they are safe on every startup, install and wake-up.
 * ──────────────────────────────────────────────────────────────────── */

function migrateLayoutMemory() {
  if (typeof YTSPPrefs === "undefined" || !YTSPPrefs.migrateMemoryToChannelLayouts) return;
  YTSPPrefs.migrateMemoryToChannelLayouts().then(function (result) {
    if (!result || !result.migrated) return;
    console.log(
      "YouTube Side Panel: moved " + result.migrated + " remembered channel" +
      (result.migrated === 1 ? "" : "s") + " into channel layouts."
    );
  }).catch(function () {
    // Never let a migration failure break the worker.
  });
}

/**
 * One pass per worker start, shared by every caller: whatever clears or reads
 * the prefs has to see them after the migration, never halfway through it.
 */
var schemaPass = null;

function migrateSchema() {
  if (typeof YTSPPrefs === "undefined" || !YTSPPrefs.runSchemaMigrations) return Promise.resolve();
  if (schemaPass) return schemaPass;
  schemaPass = YTSPPrefs.runSchemaMigrations().then(function (result) {
    if (!result || !result.migrated) return;
    console.log(
      "YouTube Side Panel: applied schema migration v" + result.from + " \u2192 v" + result.to + "."
    );
  }).catch(function () {
    // Never let a migration failure break the worker.
  });
  return schemaPass;
}

chrome.runtime.onInstalled.addListener(function (details) {
  if (details.reason === "install") {
    // Nothing to write: preferences are permanent unless the user says otherwise.
    console.log("YouTube Side Panel installed.");
  } else if (details.reason === "update") {
    console.log("YouTube Side Panel updated to", chrome.runtime.getManifest().version);
  }
  migrateSchema().then(migrateLayoutMemory);
  scheduleDggSessionSync(null);
});

chrome.runtime.onStartup.addListener(function () {
  // After the migration, which turns the old forced session mode permanent —
  // clearing first would wipe the very preferences it is about to keep.
  migrateSchema().then(function () {
    clearSessionPrefsIfNeeded();
    migrateLayoutMemory();
  });
  scheduleDggSessionSync(null);
});

// Any other wake-up (opening the popup, a message) gets the same treatment: the
// worker may be started by something that never fires onStartup.
migrateSchema().then(migrateLayoutMemory);
