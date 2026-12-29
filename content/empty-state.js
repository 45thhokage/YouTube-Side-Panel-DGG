/**
 * empty-state.js — says why a tab is blank
 *
 * Several tabs show something YouTube only provides for some videos (chapters,
 * live chat, a playlist queue…).  Without this the panel is simply empty, which
 * looks like the extension failed.  The note lives in #ytsp-app, over the empty
 * panel, and never touches YouTube's own elements.
 */
(function () {
  "use strict";

  var YTSP = window.YTSP;
  var state = YTSP.state;
  var dom = YTSP.dom;

  /** YouTube fills panels in late; do not call one empty before it had a chance. */
  var GRACE_MS = 1400;
  /** The transcript is fetched on demand, after a click made for the user. */
  var TRANSCRIPT_GRACE_MS = 9000;

  var NOTES = {
    chapters: ["No chapters", "This video isn't split into chapters."],
    transcript: ["No transcript", "YouTube has no transcript for this video."],
    ask: ["Ask isn't available", "YouTube offers Ask on some videos, and only when you're signed in."],
    related: ["No related videos", "YouTube hasn't suggested anything for this video."],
    playlist: ["No playlist", "Play a video from a playlist and its queue shows up here."],
    chat: ["No live chat", "Chat appears on live streams, and on replays that kept theirs."],
    ycs: ["YCS isn't here", "This tab shows the YCS comment search extension when it's installed."],
  };

  var note = null;
  var timer = null;
  /** The tab + video being shown, and since when. */
  var shownKey = null;
  var shownSince = 0;

  function hasContent(tab) {
    var config = YTSP.tabConfig[tab];
    if (config.zone === "panel") {
      var shown = document.querySelector("#panels [data-ytsp-visible]");
      if (!shown) return false;
      return tab !== "transcript" || YTSP.transcriptPanelHasContent(shown);
    }
    var secondary = document.querySelector("#secondary-inner.ytd-watch-flexy");
    if (!secondary) return false;
    // The layout gives the chat container the full height, so its size proves
    // nothing; the frame inside it does.
    if (tab === "chat") return !!secondary.querySelector("ytd-live-chat-frame:not([hidden])");
    return Array.prototype.some.call(secondary.children, function (child) {
      return child.style.display !== "none" && child.offsetHeight > 0;
    });
  }

  function hide() {
    if (note) note.hidden = true;
  }

  function show(tab) {
    if (!note) {
      note = document.createElement("div");
      note.id = "ytsp-empty";
      note.setAttribute("role", "status");
      note.appendChild(document.createElement("strong"));
      note.appendChild(document.createElement("span"));
      dom.app.appendChild(note);
    }
    note.children[0].textContent = NOTES[tab][0];
    note.children[1].textContent = NOTES[tab][1];
    if (dom.tabBar) {
      note.style.left = dom.tabBar.style.left;
      note.style.width = dom.tabBar.style.width;
    }
    note.hidden = false;
  }

  /** Runs on every layout pass (see applyTabVisibility), so it stays cheap. */
  YTSP.updateEmptyState = function () {
    var tab = state.activeTab;
    if (!dom.app || !NOTES[tab]) {
      clearTimeout(timer);
      shownKey = null;
      hide();
      return;
    }

    var key = tab + "|" + (YTSP.getVideoId ? YTSP.getVideoId() : "");
    if (key !== shownKey) {
      shownKey = key;
      shownSince = Date.now();
      hide();
    }
    clearTimeout(timer);
    if (hasContent(tab)) {
      hide();
      return;
    }
    var wait = shownSince + (tab === "transcript" ? TRANSCRIPT_GRACE_MS : GRACE_MS) - Date.now();
    if (wait > 0) {
      timer = setTimeout(YTSP.updateEmptyState, wait);
      return;
    }
    show(tab);
  };
})();
