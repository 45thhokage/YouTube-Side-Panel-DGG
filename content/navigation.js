/**
 * navigation.js — SPA navigation detection, watch-page gate, observers
 *
 * Detects when the user navigates to/from /watch, gates layout
 * activation, and sets up DOM + fullscreen observers.
 */
(function () {
  "use strict";

  var YTSP = window.YTSP;
  var constants = YTSP.constants;
  var state = YTSP.state;
  var dom = YTSP.dom;

  function onNav() {
    if (isWatchPathname(location.pathname) !== state.isOnWatchPage) {
      checkWatchPage();
      return;
    }
    setTimeout(checkWatchPage, constants.NAV_DEBOUNCE_MS);
  }

  /**
   * Parts of the watch page that churn constantly and never change which
   * sections the layout has to show or hide: the player's own controls (every
   * pause, hover and caption line), the nodes this extension adds, and the
   * rows of the long lists.  A change inside one of them must not trigger a
   * layout pass — that is what made the page crawl after a few videos.
   */
  var NOISY_SUBTREES = [
    "#movie_player",
    ".html5-video-player",
    "#ytsp-app",
    "#ytsp-tags",
    "ytd-comments #contents",
    "ytd-playlist-panel-renderer #items",
    "ytd-watch-next-secondary-results-renderer #items",
    "ytd-watch-next-secondary-results-renderer #contents",
  ].join(", ");

  function mutationsMatter(mutations) {
    if (!mutations || !mutations.length) return true;
    for (var i = 0; i < mutations.length; i++) {
      var target = mutations[i].target;
      if (!target || typeof target.closest !== "function") return true;
      if (!target.closest(NOISY_SUBTREES)) return true;
    }
    return false;
  }

  /** The ytd-watch-flexy the DOM observer is attached to (null when none). */
  var observedFlexy = null;

  function startDomObserver() {
    var watchFlexy = document.querySelector("ytd-watch-flexy");
    // Already watching this element: leave the observer (and its timer) alone.
    if (YTSP.observers.dom && watchFlexy && watchFlexy === observedFlexy) return;

    stopDomObserver();

    var observer = new MutationObserver(function (mutations) {
      if (!state.isOnWatchPage || state.isFullscreen) return;
      if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) return;
      if (!mutationsMatter(mutations)) return;
      clearTimeout(observer._timer);
      observer._timer = setTimeout(function () {
        if (YTSP.observers.dom !== observer) return;
        if (state.isOnWatchPage && !state.isFullscreen) YTSP.applyLayout();
      }, constants.LAYOUT_DEBOUNCE_MS);
    });
    YTSP.observers.dom = observer;

    if (watchFlexy) {
      observer.observe(watchFlexy, { childList: true, subtree: true });
      observedFlexy = watchFlexy;
    }
  }

  function stopDomObserver() {
    if (YTSP.observers.dom) {
      clearTimeout(YTSP.observers.dom._timer);
      YTSP.observers.dom.disconnect();
      YTSP.observers.dom = null;
    }
    observedFlexy = null;
  }

  /**
   * Check whether we are on a watch page and apply or remove layout.
   *
   * On activate: wait only for the watch container. The description and
   * channel metadata may arrive later; neither should delay the layout.
   * On deactivate: tears down layout and stops the DOM observer.
   */
  /** Exact watch-page paths only — do not match /watchlist or other /watch… routes. */
  function isWatchPathname(pathname) {
    return pathname === "/watch" || pathname === "/watch/";
  }

  /** Monotonic generation so stale async restores cannot finish after a newer activation. */
  var activateGeneration = 0;
  var activateTimer = null;

  function activateWatchLayout() {
    if (!state.isOnWatchPage) return;
    if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) {
      YTSP.removeLayout();
      if (dom && dom.tabBar) dom.tabBar.style.display = "none";
      if (dom && dom.resizeBar) dom.resizeBar.style.display = "none";
      return;
    }

    var videoId = typeof YTSP.getVideoId === "function" ? YTSP.getVideoId() : null;
    var videoChanged = videoId && videoId !== state.lastVideoId;
    if (videoId) state.lastVideoId = videoId;

    // New video needs a fresh native "Show transcript" click if on that tab.
    if (videoChanged && typeof YTSP.resetTranscriptActivation === "function") {
      YTSP.resetTranscriptActivation();
      if (typeof YTSP.markTranscriptLeftover === "function") YTSP.markTranscriptLeftover();
    }

    if (activateTimer !== null) {
      clearTimeout(activateTimer);
      activateTimer = null;
    }
    var generation = ++activateGeneration;
    var expectedId = videoId;

    function stillCurrent() {
      if (!state.isOnWatchPage) return false;
      if (generation !== activateGeneration) return false;
      if (expectedId && typeof YTSP.getVideoId === "function" && YTSP.getVideoId() !== expectedId) {
        return false;
      }
      return true;
    }

    function finishActivate() {
      if (!stillCurrent()) return;
      YTSP.applyLayout({ animate: !!videoChanged, kick: true });
      startDomObserver();
      if (state.activeTab === "description") setTimeout(YTSP.autoExpandDescription, 600);
    }

    /** Resolve saved channel settings without blocking the initial layout. */
    function restoreForVideo() {
      if (typeof YTSP.resolveChannelProfileForCurrentVideo === "function") {
        return YTSP.resolveChannelProfileForCurrentVideo();
      }
      return Promise.resolve(false);
    }

    var needRestore = !!videoChanged || state.profileResolvedVideoId !== expectedId;

    // Paint with the loaded preferences while channel metadata is pending.
    // The DOM observer fills in sections that YouTube mounts afterwards.
    finishActivate();

    if (needRestore) {
      activateTimer = setTimeout(function () {
        activateTimer = null;
        if (!stillCurrent()) return;
        var settled = function () {
          if (!stillCurrent()) return;
          state.profileResolvedVideoId = expectedId;
          finishActivate();
        };
        restoreForVideo().then(settled).catch(settled);
      }, 0);
    }
  }

  function checkWatchPage() {
    var onWatch = isWatchPathname(location.pathname);

    if (onWatch && !state.isOnWatchPage) {
      state.isOnWatchPage = true;
      state.lastVideoId = null;
      state.profileResolvedVideoId = null;
      YTSP.waitForElement(function () { return document.querySelector("ytd-watch-flexy"); }, 10000)
        .then(function (watchFlexy) {
          if (!watchFlexy || !state.isOnWatchPage) return;
          activateWatchLayout();
        });
    } else if (onWatch && state.isOnWatchPage) {
      // SPA video → video while staying on /watch
      activateWatchLayout();
    } else if (!onWatch && state.isOnWatchPage) {
      state.isOnWatchPage = false;
      state.lastVideoId = null;
      state.profileResolvedVideoId = null;
      if (activateTimer !== null) {
        clearTimeout(activateTimer);
        activateTimer = null;
      }
      activateGeneration++;
      // Drop any channel overlay so the next video starts from global prefs.
      if (typeof YTSP.clearChannelProfile === "function") YTSP.clearChannelProfile();
      YTSP.removeLayout();
      stopDomObserver();
    }
  }
  YTSP.checkWatchPage = checkWatchPage;

  YTSP.setupNavigationListener = function () {
    document.addEventListener("yt-navigate-finish", onNav);
    document.addEventListener("yt-page-data-updated", onNav);

    // YouTube's SPA router may use pushState or replaceState depending
    // on the navigation type -- intercept both.
    var lastUrl = location.href;
    function checkUrlChanged() {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        setTimeout(checkWatchPage, constants.NAV_DEBOUNCE_MS);
      }
    }

    var originalPushState = history.pushState.bind(history);
    history.pushState = function () {
      originalPushState.apply(history, arguments);
      checkUrlChanged();
    };

    var originalReplaceState = history.replaceState.bind(history);
    history.replaceState = function () {
      originalReplaceState.apply(history, arguments);
      checkUrlChanged();
    };

    window.addEventListener("popstate", checkUrlChanged);
  };

  /**
   * Fallback observer on ytd-page-manager that catches SPA navigations
   * missed by YouTube's custom events and history API interceptors.
   *
   * When YouTube navigates between page types (watch → channel, search,
   * etc.) it swaps the active child of ytd-page-manager.  We detect that
   * swap and check the URL pathname to decide whether to apply or remove
   * the sidebar layout.
   */
  /**
   * Is there anything for the fallback observer to correct?  It fires for
   * every DOM change on the page, so re-running the activation each time
   * rebuilt the whole layout a couple of times a second for as long as the
   * video played.  Only a navigation the events missed needs a re-check.
   */
  function navigationMissed() {
    if (isWatchPathname(location.pathname) !== state.isOnWatchPage) return true;
    if (!state.isOnWatchPage || state.isFullscreen) return false;
    if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) return false;

    var videoId = typeof YTSP.getVideoId === "function" ? YTSP.getVideoId() : null;
    if (videoId && videoId !== state.lastVideoId) return true;

    // YouTube replaced the watch element (or it was not there yet).
    var watchFlexy = document.querySelector("ytd-watch-flexy");
    if (watchFlexy && watchFlexy !== observedFlexy) return true;

    // Something stripped the layout marker.
    var body = document.body;
    if (watchFlexy && body && typeof body.hasAttribute === "function" &&
        !body.hasAttribute("ytsp-active")) {
      return true;
    }
    return false;
  }

  YTSP.setupPagePresenceObserver = function () {
    var timer = null;
    var observer = new MutationObserver(function () {
      // Enter/leave watch pages immediately, even during a burst of DOM work.
      // Debouncing entry can otherwise keep postponing the first activation.
      if (isWatchPathname(location.pathname) !== state.isOnWatchPage) {
        clearTimeout(timer);
        timer = null;
        checkWatchPage();
        return;
      }
      // One pending check is enough; do not re-arm it for every mutation.
      if (timer !== null) return;
      timer = setTimeout(function () {
        timer = null;
        if (navigationMissed()) checkWatchPage();
      }, 500);
    });

    // Observe both ytd-page-manager (for child swaps) and the hidden
    // attribute on ytd-watch-flexy, which YouTube toggles during some
    // SPA transitions without modifying the child list.
    var target = document.querySelector("ytd-page-manager") || document.documentElement;
    observer.observe(target, { childList: true, attributes: true, attributeFilter: ["hidden"], subtree: true });
  };

  YTSP.setupFullscreenListener = function () {
    document.addEventListener("fullscreenchange", function () {
      var wasFullscreen = state.isFullscreen;
      state.isFullscreen = !!document.fullscreenElement;
      if (wasFullscreen !== state.isFullscreen) {
        if (state.isFullscreen) {
          YTSP.removeLayout();
        } else if (state.isOnWatchPage) {
          setTimeout(function () {
            if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) return;
            YTSP.applyLayout();
          }, 300);
        }
      }
    });
  };

  YTSP.listenForWindowResize = function () {
    window.addEventListener("resize", function () {
      if (!state.isOnWatchPage) return;
      if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) return;
      YTSP.applyLayout();
    });

    // The player is centred against its own height, which is only final once
    // the video reports its dimensions.  Player DOM changes no longer trigger
    // a layout pass, so listen for that directly (media events do not bubble,
    // hence the capture phase).
    document.addEventListener("loadedmetadata", function (event) {
      if (!event || !event.target || event.target.tagName !== "VIDEO") return;
      if (!state.isOnWatchPage || state.isFullscreen) return;
      if (typeof YTSP.isExtensionEnabled === "function" && !YTSP.isExtensionEnabled()) return;
      YTSP.applyLayout({ kick: true });
    }, true);
  };

})();
