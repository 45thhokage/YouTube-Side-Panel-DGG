/**
 * dgg.js — DGG chat tab + "pull DGG chat" support
 *
 * The "dgg" tab (hidden by default) hosts an iframe of
 * https://www.destiny.gg/embed/chat inside #secondary-inner.
 * The iframe is created lazily and kept in the DOM (hidden) while other
 * tabs are active, so the chat session survives tab switches.
 *
 * Because the embed sits under youtube.com it is a cross-site frame, and the
 * chat authenticates at its connection handshake.  The iframe therefore loads
 * only after the service worker has made the user's destiny.gg session
 * eligible for cross-site sending and placed a copy in the jar this frame
 * reads (see shared/dgg-session.js).  If that cannot be done the chat is still
 * loaded — readable, with an honest notice — never a blank panel.
 *
 * The popup's "Pull DGG chat" button sends the ytsp-pull-dgg-chat
 * message; the handler makes the dgg tab visible (if the user hid it),
 * switches to it, and saves the preference.  If invoked outside a watch
 * page, the tab still becomes visible and auto-activates on the next
 * watch page load (activeTab state + applyTabVisibility).
 */
(function () {
  "use strict";

  var YTSP = window.YTSP;
  var state = YTSP.state;

  var DGG_IFRAME_ID = "ytsp-dgg-chat";
  var DGG_NOTICE_ID = "ytsp-dgg-notice";
  var MSG_PULL_DGG = "ytsp-pull-dgg-chat";
  var MSG_SESSION_SYNC = "ytsp-dgg-session-sync";
  /** A chat message mentions the user (relayed from content/dgg-frame.js). */
  var MSG_DGG_MENTION = "ytsp-dgg-mention";
  /** The user read the chat: whatever the badge was for has been seen. */
  var MSG_DGG_MENTIONS_SEEN = "ytsp-dgg-mentions-seen";
  var SESSION_SYNC_TIMEOUT_MS = 1500;

  /** Result of this page load's session sync, and the in-flight request. */
  var sessionInfo = null;
  var sessionPromise = null;

  function findDggFrame() {
    return document.getElementById(DGG_IFRAME_ID);
  }

  function sessionLib() {
    return window.YTSPDggSession || null;
  }

  /**
   * Ask the worker to make the destiny.gg session cookies cross-site eligible
   * and to copy them into the jar this frame reads.  Never rejects: resolves
   * with { ok, changed }, where ok:false means the chat will be readable but
   * read-only.  Runs before the embed connects.
   */
  YTSP.prepareDggSession = function () {
    if (sessionPromise) return sessionPromise;

    sessionPromise = new Promise(function (resolve) {
      var settled = false;
      function done(result) {
        if (settled) return;
        settled = true;
        sessionInfo = result && typeof result === "object"
          ? result
          : { ok: false, changed: false };
        resolve(sessionInfo);
        if (sessionInfo.ok !== true) {
          // Do not cache a failure: a later attempt may still succeed.
          setTimeout(function () { sessionPromise = null; }, 0);
        }
      }

      var timer = setTimeout(function () {
        done({ ok: false, changed: false, timeout: true });
      }, SESSION_SYNC_TIMEOUT_MS);

      try {
        chrome.runtime.sendMessage({ type: MSG_SESSION_SYNC }, function (response) {
          clearTimeout(timer);
          void chrome.runtime.lastError;
          done(response);
        });
      } catch (_) {
        clearTimeout(timer);
        done({ ok: false, changed: false });
      }
    });

    return sessionPromise;
  };

  /** True only when the worker confirmed the session is usable. */
  YTSP.dggSessionReady = function () {
    return !!sessionInfo && sessionInfo.ok === true;
  };

  /**
   * Small dismissible strip shown over the chat when the session could not be
   * prepared.  It never replaces the chat, so the tab is never blank.
   */
  YTSP.showDggNotice = function () {
    var secondaryInner = document.querySelector("#secondary-inner.ytd-watch-flexy");
    if (!secondaryInner || document.getElementById(DGG_NOTICE_ID)) return;

    var note = document.createElement("div");
    note.id = DGG_NOTICE_ID;
    note.className = "ytsp-dgg-notice";
    note.setAttribute("role", "status");

    var text = document.createElement("span");
    text.textContent = "DGG: posting may be unavailable — the browser is blocking " +
      "third-party cookies for this panel. The chat stays readable.";

    var dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "ytsp-dgg-notice-dismiss";
    dismiss.textContent = "Dismiss";
    dismiss.addEventListener("click", function () {
      if (note.parentNode) note.parentNode.removeChild(note);
    });

    note.appendChild(text);
    note.appendChild(dismiss);
    secondaryInner.appendChild(note);
  };

  /**
   * Bring the iframe up: fix the session first, then load the embed, since the
   * chat authenticates as its connection opens.
   */
  YTSP.loadDggChat = function (frame) {
    if (!frame || frame.getAttribute("data-ytsp-session-state")) return;

    frame.setAttribute("data-ytsp-session-state", "pending");
    YTSP.prepareDggSession().then(function (result) {
      frame.setAttribute("data-ytsp-prepared", result && result.ok === true ? "1" : "0");
      frame.setAttribute("data-ytsp-session-state", "ready");
      // Always load the embed: a readable chat beats a blank panel.
      frame.setAttribute("src", YTSP.constants.DGG_EMBED_URL);
      if (!YTSP.dggSessionReady()) YTSP.showDggNotice();
    });
  };

  /**
   * A chat that was already up before the session could be prepared is
   * reloaded at most once so it can handshake again.  A chat we prepared, one
   * with nothing to fix, or one we cannot fix is never disturbed.
   */
  YTSP.maybeHealDggFrame = function (frame) {
    if (!frame || frame.getAttribute("data-ytsp-heal-checked")) return;
    frame.setAttribute("data-ytsp-heal-checked", "1");

    // Mid-flight load: loadDggChat owns this frame.
    if (frame.getAttribute("data-ytsp-session-state") === "pending") return;
    if (frame.getAttribute("data-ytsp-prepared") === "1") return;

    YTSP.prepareDggSession().then(function (result) {
      var lib = sessionLib();
      var decision = lib && typeof lib.decideFrameReload === "function"
        ? lib.decideFrameReload({
            prepared: frame.getAttribute("data-ytsp-prepared") === "1",
            reloaded: frame.getAttribute("data-ytsp-reload-attempted") === "1",
            syncOk: result && result.ok === true,
            changed: !!(result && result.changed === true),
          })
        : "none";

      if (decision !== "reload") {
        if (!YTSP.dggSessionReady()) YTSP.showDggNotice();
        return;
      }
      frame.setAttribute("data-ytsp-reload-attempted", "1");
      frame.setAttribute("src", YTSP.constants.DGG_EMBED_URL);
    });
  };

  /**
   * Ensure the DGG iframe exists inside #secondary-inner.
   * Created display:none and without src; applyTabVisibility controls actual
   * visibility and loadDggChat sets src once the session is prepared.
   */
  YTSP.ensureDggChat = function () {
    var secondaryInner = document.querySelector("#secondary-inner.ytd-watch-flexy");
    if (!secondaryInner) return null;

    var frame = findDggFrame();
    if (frame && secondaryInner.contains(frame)) {
      YTSP.maybeHealDggFrame(frame);
      return frame;
    }
    if (frame) frame.remove();

    frame = document.createElement("iframe");
    frame.id = DGG_IFRAME_ID;
    frame.setAttribute("data-ytsp-dgg", "");
    frame.setAttribute("title", "DGG Chat");
    frame.setAttribute("allow", "autoplay; clipboard-write");
    frame.style.display = "none";
    secondaryInner.appendChild(frame);
    YTSP.loadDggChat(frame);
    return frame;
  };

  /**
   * Hide the iframe and its notice without destroying the chat session
   * (layout teardown).  The chat stays connected in the DOM.
   */
  YTSP.hideDggChat = function () {
    var frame = findDggFrame();
    if (frame) frame.style.display = "none";
    var notice = document.getElementById(DGG_NOTICE_ID);
    if (notice) notice.style.display = "none";
  };

  /**
   * Popup "Pull DGG chat" action: enable the dgg tab if hidden, persist
   * prefs, then switch to it (activates iframe creation + layout).
   */
  YTSP.pullDggChat = function () {
    var wasHidden = !YTSP.isTabVisible("dgg");
    var revealed = Promise.resolve(true);

    if (wasHidden) {
      if (typeof YTSP.setTabVisibleHere === "function") {
        // Which layout an edit belongs to depends on where the user is: on a
        // video it is that video's channel (channel-profiles.js creates a
        // session layer if the channel has none), and only off a video is the
        // global default written.  Writing the global default here instead
        // would leave the chip hidden whenever the channel has a layout — and
        // would redefine the default the user set up.
        revealed = YTSP.setTabVisibleHere("dgg", true);
      } else {
        // No channel layouts to speak of (a bare page, the tests): the global
        // prefs are all there is.
        YTSP.prefsState.tabVisibility = Object.assign(
          {},
          YTSP.prefsState.tabVisibility,
          { dgg: true }
        );
        if (YTSP.prefsState.tabOrder.indexOf("dgg") === -1) {
          YTSP.prefsState.tabOrder = YTSP.prefsState.tabOrder.concat(["dgg"]);
        }
        if (typeof YTSP.savePrefs === "function") {
          YTSP.savePrefs();
        }
      }
    }

    // The chat opens either way: a layout write that failed must not cost the
    // user the thing they clicked.
    return Promise.resolve(revealed).then(undefined, function () { return false; }).then(function () {
      if (wasHidden && typeof YTSP.rebuildTabBar === "function") YTSP.rebuildTabBar();
      // Pulling the chat is the user looking at it: the badge has done its job.
      if (typeof YTSP.clearDggMentions === "function") YTSP.clearDggMentions();
      YTSP.switchTab("dgg", { force: true });
      return true;
    });
  };

  /* ── unread mentions ─────────────────────────────────────────────────
   * People @-mention the user in the chat all the time, and the chat only ever
   * shows that inside its own frame.  The frame's content script reports each
   * mention through the service worker (content/dgg-frame.js); the count lives
   * here and the tab bar paints it on the Dgg chip — the only place in the
   * panel that can say anything about a cross-origin frame.
   */

  function setMentionCount(count) {
    var next = Math.max(0, Math.floor(count) || 0);
    if (next === (state.dggMentions || 0)) return;
    state.dggMentions = next;
    if (typeof YTSP.renderDggBadge === "function") YTSP.renderDggBadge();
  }

  YTSP.dggMentionCount = function () {
    return state.dggMentions || 0;
  };

  YTSP.addDggMention = function () {
    setMentionCount((state.dggMentions || 0) + 1);
  };

  /**
   * Seen: the Dgg tab was opened, or the user clicked into the chat.  Called
   * from tab-bar.js on a chip click and tabs.js on a switch to dgg as well, so
   * the routes agree.
   */
  YTSP.clearDggMentions = function () {
    setMentionCount(0);
  };

  YTSP.setupDggMessageListener = function () {
    if (chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {
        if (message && message.type === MSG_PULL_DGG) {
          YTSP.pullDggChat();
          try { sendResponse({ ok: true }); } catch (_) {}
          return true;
        }
        if (message && message.type === MSG_DGG_MENTION) {
          YTSP.addDggMention();
          try { sendResponse({ ok: true }); } catch (_) {}
          return true;
        }
        if (message && message.type === MSG_DGG_MENTIONS_SEEN) {
          YTSP.clearDggMentions();
          try { sendResponse({ ok: true }); } catch (_) {}
          return true;
        }
      });
    }
  };
})();
