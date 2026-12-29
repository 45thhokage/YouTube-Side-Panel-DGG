/**
 * dgg-mentions.js — the chat frame's judgement call: was I mentioned, and is
 * this row one I have not already counted?
 *
 * The chat runs in a cross-site frame the panel cannot inspect, so the only
 * thing that can read its log is that frame's own content script
 * (content/dgg-frame.js).  The verdict — which rows are this frame's own, which
 * mention the user, which are history, and which are the site re-rendering rows
 * it already showed — lives here, with no DOM, no timers and no chrome.*, so it
 * can be asserted on its own.
 *
 * Two signals, in order of trust:
 *
 *   - `msg-highlight` is the site's own "this message mentions you" verdict, the
 *     same one behind the chat's unread-mentions count.  It is the user's
 *     "Highlight when mentioned" setting, on by default, and it needs no
 *     nickname of ours; and
 *   - `data-mentioned` lists the nicknames a row mentions, which is matched
 *     against the nicknames this frame has been seen to post as (`msg-own`
 *     rows).  That keeps mentions working for a user who turned the highlight
 *     off, at the cost of knowing who you are only once you have said something.
 *
 * Runs in the content script (and in the harness) and exposes YTSPDggMentions.
 */
(function (global) {
  "use strict";

  /** The site's own "this message mentions you" verdict. */
  var MENTION_CLASS = "msg-highlight";
  /** A row this frame itself posted. */
  var OWN_CLASS = "msg-own";
  /** A row the site fetched to fill the log, not one that just arrived. */
  var BACKLOG_CLASS = "msg-historical";
  /** Nicknames the chat hands out look like this and nothing else. */
  var NICK_RE = /^\w{3,20}$/;

  /**
   * The per-page bookkeeping.  `newestMs` is a high-water mark: the site
   * re-renders its whole log when a chat setting changes, and a re-rendered row
   * is never newer than the newest row already seen.
   */
  function createState() {
    return { ownNicks: {}, newestMs: 0, pending: 0 };
  }

  function hasClass(classes, name) {
    return (classes || []).indexOf(name) !== -1;
  }

  /**
   * Learn a nickname this frame posts as.  Returns true when it is new — the
   * caller cannot know the user's nickname up front, so it is learned from the
   * rows they post.
   */
  function noteNick(state, value) {
    var nick = String(value == null ? "" : value).toLowerCase();
    if (!NICK_RE.test(nick) || state.ownNicks[nick]) return false;
    state.ownNicks[nick] = true;
    return true;
  }

  /** The nicknames learned so far. */
  function ownNicks(state) {
    return Object.keys(state.ownNicks);
  }

  /**
   * The two signals, in order of trust.  A row this frame posted is never a
   * mention of itself.
   */
  function isMentionOfMine(state, input) {
    if (hasClass(input.classes, OWN_CLASS)) return false;
    if (hasClass(input.classes, MENTION_CLASS)) return true;
    var mentioned = String(input.mentioned || "").toLowerCase();
    if (!mentioned) return false;
    var names = mentioned.split(/\s+/);
    var nicks = ownNicks(state);
    for (var i = 0; i < nicks.length; i++) {
      if (names.indexOf(nicks[i]) !== -1) return true;
    }
    return false;
  }

  /** The row's send time, or null when it carries none. */
  function rowTime(value) {
    return typeof value === "number" && isFinite(value) && value > 0 ? value : null;
  }

  /**
   * Judge one row that has just appeared.
   *
   * @param {object} state from createState()
   * @param {object} input {classes, mentioned, username, timeMs}
   * @return {string} "mention" | "repeat" | "history" | "silent"
   */
  function judge(state, input) {
    input = input || {};
    var classes = input.classes || [];

    if (hasClass(classes, OWN_CLASS)) noteNick(state, input.username);

    var time = rowTime(input.timeMs);
    if (time !== null) {
      // Not newer than the newest row already seen: a re-render, never a new
      // mention.  Judged before the backlog test, because a backlog the site
      // re-renders is still a re-render.
      if (time <= state.newestMs) return "repeat";
      state.newestMs = time;
    }
    if (hasClass(classes, BACKLOG_CLASS)) return "history";
    return isMentionOfMine(state, input) ? "mention" : "silent";
  }

  /**
   * Everything already in the log when the frame starts watching is history:
   * pulling the chat must not raise a badge by itself.  The newest of those
   * timestamps is the mark later re-renders are compared against.
   *
   * @return {number} the high-water mark after marking
   */
  function markBacklog(state, inputs) {
    (inputs || []).forEach(function (input) {
      if (hasClass(input.classes, OWN_CLASS)) noteNick(state, input.username);
      var time = rowTime(input.timeMs);
      if (time !== null && time > state.newestMs) state.newestMs = time;
    });
    return state.newestMs;
  }

  /** Count a mention that has been reported and not yet read. */
  function recordMention(state) {
    state.pending = (state.pending || 0) + 1;
    return state.pending;
  }

  /**
   * The user has read the chat: drop whatever was waiting.
   * @return {boolean} whether there was anything to drop
   */
  function resetPending(state) {
    if (!state.pending) return false;
    state.pending = 0;
    return true;
  }

  global.YTSPDggMentions = {
    MENTION_CLASS: MENTION_CLASS,
    OWN_CLASS: OWN_CLASS,
    BACKLOG_CLASS: BACKLOG_CLASS,
    NICK_RE: NICK_RE,
    createState: createState,
    noteNick: noteNick,
    ownNicks: ownNicks,
    isMentionOfMine: isMentionOfMine,
    judge: judge,
    markBacklog: markBacklog,
    recordMention: recordMention,
    resetPending: resetPending,
  };
})(typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : window));
