/**
 * dgg-frame.js — runs inside the destiny.gg chat iframe (all frames, early).
 *
 * Two jobs, both of which only the chat's own document can do:
 *
 *   1. Session.  A cross-site frame's requests do not carry the user's Lax
 *      session cookie, and with third-party cookies blocked the frame reads a
 *      jar of its own, partitioned by the top-level site.  The only writer that
 *      is guaranteed to land in that jar is the frame's own document, so this
 *      script asks the service worker for the session and re-issues it as
 *      `SameSite=None; Secure` through `document.cookie`.  It only writes
 *      cookies the document can faithfully reproduce: never httpOnly (the
 *      document cannot write those, and their values must not be handed to a
 *      scripting context) and never a scope change.
 *
 *   2. Mentions.  People @-mention the user in the chat and the chat says
 *      nothing about it outside its own log, which the panel cannot reach.  So
 *      this script watches the log, judges each row through
 *      shared/dgg-mentions.js, and reports a mention (and a read) to the worker,
 *      which relays it to the tab that paints the badge on the Dgg chip.
 *      Nothing but a count ever leaves this frame — no message text, no
 *      nickname, no session.
 */
(function () {
  "use strict";

  var Dgg = window.YTSPDggSession || null;
  var Mentions = window.YTSPDggMentions || null;

  // Only the chat frame needs any of this.  A normal destiny.gg tab already has
  // its session in the jar its own requests read, and nobody badges it; leave
  // it alone.
  var isFrame = false;
  try { isFrame = window.top !== window.self; } catch (_) { isFrame = true; }
  if (!isFrame) return;

  var MSG_FRAME_SESSION = "ytsp-dgg-frame-session";
  var MSG_FRAME_REPORT = "ytsp-dgg-frame-report";
  var MSG_MENTION = "ytsp-dgg-mention";
  var MSG_MENTIONS_SEEN = "ytsp-dgg-mentions-seen";

  function send(type, extra) {
    var message = { type: type };
    var key;
    for (key in extra || {}) {
      if (Object.prototype.hasOwnProperty.call(extra, key)) message[key] = extra[key];
    }
    try {
      chrome.runtime.sendMessage(message, function () {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }

  /* ── session cookies ────────────────────────────────────────────────── */

  var host = "";
  try { host = location.hostname; } catch (_) {}

  function writeSessionCookies(cookies) {
    var wrote = 0;
    (cookies || []).forEach(function (cookie) {
      var serialized = Dgg.serializeDocumentCookie(cookie, host);
      if (!serialized) return;
      try {
        document.cookie = serialized;
        wrote++;
      } catch (_) {}
    });
    return wrote;
  }

  function startSessionBridge() {
    try {
      chrome.runtime.sendMessage({ type: MSG_FRAME_SESSION }, function (response) {
        void chrome.runtime.lastError;
        if (!response || response.ok !== true || !response.cookies) {
          send(MSG_FRAME_REPORT, { ok: false, wrote: 0 });
          return;
        }
        send(MSG_FRAME_REPORT, { ok: true, wrote: writeSessionCookies(response.cookies) });
      });
    } catch (_) {
      send(MSG_FRAME_REPORT, { ok: false, wrote: 0 });
    }
  }

  /* ── unread mentions ────────────────────────────────────────────────── */

  /** The chat's main window; every message row ends up inside it. */
  var LOG_SELECTOR = "#chat-win-main";
  /** Message rows, whatever kind (chat, event, notice), share this prefix. */
  var ROW_CLASS = /(^|\s)msg-/;
  /** Rows the judgement actually counts. */
  var CHAT_ROW_SELECTOR = ".msg-chat";
  /** Set on every row already judged, so no row is ever counted twice. */
  var COUNTED_ATTR = "data-ytsp-mentioned";

  var state = Mentions ? Mentions.createState() : null;
  var logObserver = null;

  /** The subset of a row the judgement needs, read out of the DOM. */
  function readRow(row) {
    var time = null;
    var timeEl = row.querySelector ? row.querySelector("time") : null;
    if (timeEl && timeEl.getAttribute) {
      var value = parseInt(timeEl.getAttribute("data-unixtimestamp"), 10);
      if (isFinite(value) && value > 0) time = value;
    }
    return {
      classes: String(row.className || "").split(/\s+/),
      mentioned: row.getAttribute ? row.getAttribute("data-mentioned") : "",
      username: row.getAttribute ? row.getAttribute("data-username") : "",
      timeMs: time,
    };
  }

  /**
   * Judge one freshly added row, and report it when it is a mention the user
   * has not seen.  A row is marked the moment it is judged, so a mutation that
   * touches it again cannot count it twice.
   */
  function considerRow(row) {
    if (!row || typeof row.className !== "string") return;
    if (!ROW_CLASS.test(row.className)) return;
    if (row.getAttribute(COUNTED_ATTR) === "1") return;
    if (row.setAttribute) row.setAttribute(COUNTED_ATTR, "1");

    if (Mentions.judge(state, readRow(row)) !== "mention") return;
    Mentions.recordMention(state);
    // A count, and nothing else: the badge is all this is for.
    send(MSG_MENTION);
  }

  function handleAdded(node) {
    if (!node || typeof node.className !== "string") return;
    if (ROW_CLASS.test(node.className)) {
      considerRow(node);
      return;
    }
    if (typeof node.querySelectorAll !== "function") return;
    var rows = node.querySelectorAll(CHAT_ROW_SELECTOR);
    for (var i = 0; i < rows.length; i++) considerRow(rows[i]);
  }

  function watchMentions(log) {
    if (logObserver || !log || typeof MutationObserver !== "function") return false;
    var rows = log.querySelectorAll(CHAT_ROW_SELECTOR);
    var backlog = [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].setAttribute) rows[i].setAttribute(COUNTED_ATTR, "1");
      backlog.push(readRow(rows[i]));
    }
    Mentions.markBacklog(state, backlog);

    logObserver = new MutationObserver(function (mutations) {
      for (var m = 0; m < mutations.length; m++) {
        var added = mutations[m].addedNodes || [];
        for (var n = 0; n < added.length; n++) handleAdded(added[n]);
      }
    });
    logObserver.observe(log, { childList: true, subtree: true });
    return true;
  }

  /**
   * The log belongs to the chat app, which mounts long after this script runs
   * at document_start: wait for it, then watch it.
   */
  function startMentionWatch() {
    if (typeof document.querySelector !== "function") return;
    var log = document.querySelector(LOG_SELECTOR);
    if (log) {
      watchMentions(log);
      return;
    }
    if (typeof MutationObserver !== "function") return;

    var root = document.documentElement || document.body;
    if (!root) {
      // This script runs at document_start: there is nothing to observe yet.
      document.addEventListener("DOMContentLoaded", startMentionWatch);
      return;
    }
    var waiting = new MutationObserver(function () {
      var found = document.querySelector(LOG_SELECTOR);
      if (!found) return;
      waiting.disconnect();
      watchMentions(found);
    });
    waiting.observe(root, { childList: true, subtree: true });
  }

  /**
   * A click or a keystroke in the chat means the user is looking at it, which is
   * exactly what the badge was waiting for.
   */
  function watchForReading() {
    function seen() {
      if (!Mentions.resetPending(state)) return;
      send(MSG_MENTIONS_SEEN);
    }
    document.addEventListener("pointerdown", seen, true);
    document.addEventListener("keydown", seen, true);
  }

  if (Dgg) startSessionBridge();
  if (Mentions) {
    startMentionWatch();
    watchForReading();
  }
})();
