/**
 * tabs.js — Tab switching and sidebar child visibility
 *
 * Manages which content is visible in the sidebar panel when the user
  * clicks a tab button.  Also intercepts native YouTube button clicks
  * (Ask, Chapters, Transcript) to auto-switch to the corresponding tab.
 *
 * Each tab in tabConfig describes its zone and matching logic:
 *   zone "below"     — show #below (description / comments sections)
 *   zone "secondary" — show #secondary-inner, filtering children by match()
 *   zone "panel"     — hide #secondary-inner, show the matching engagement panel
 */
(function () {
  "use strict";

  var YTSP = window.YTSP;
  var constants = YTSP.constants;
  var state = YTSP.state;
  var dom = YTSP.dom;

  var tabConfig = {
    description: {
      zone: "below",
      expand: true,
    },
    comments: {
      zone: "below",
    },
    ycs: {
      zone: "secondary",
      match: function (element) {
        return element.id === "plasmo-yck-root-sidebar" ||
               (element.id && element.id.indexOf("plasmo-yck-root-") === 0);
      },
    },
    related: {
      zone: "secondary",
      match: function (element) { return element.id === "related"; },
    },
    playlist: {
      zone: "secondary",
      match: function (element) {
        return element.id === "playlist" ||
               element.tagName === "YTD-PLAYLIST-PANEL-RENDERER" ||
               !!element.querySelector("ytd-playlist-panel-renderer");
      },
    },
    chat: {
      zone: "secondary",
      match: function (element) {
        return element.id === "chat" ||
               element.tagName === "YTD-LIVE-CHAT-FRAME" ||
               !!element.querySelector("ytd-live-chat-frame");
      },
    },
    dgg: {
      zone: "secondary",
      // Deferred lookup: dgg.js loads after tabs.js
      activator: function () {
        if (typeof YTSP.ensureDggChat === "function") YTSP.ensureDggChat();
      },
    },
    chapters: {
      zone: "panel",
      detector: YTSP.isChapterPanel,
      activator: YTSP.tryActivateChaptersPanel,
    },
    transcript: {
      zone: "panel",
      detector: YTSP.isTranscriptPanel,
      activator: YTSP.tryActivateTranscriptPanel,
    },
    ask: {
      zone: "panel",
      detector: YTSP.isAskPanel,
      activator: YTSP.tryActivateAskPanel,
    },
  };

  YTSP.tabConfig = tabConfig;

  var TAB_SCROLL_STEP = 160;
  /** Breathing room left beside a chip the strip scrolls into view. */
  var TAB_CHIP_MARGIN = 8;
  /** The edge arrows lie over the strip: a chip under one is not in view. */
  var TAB_NAV_WIDTH = 28;

  /**
   * Bring one chip into view by scrolling the tab strip only, and do nothing at
   * all when it is already fully visible.  `scrollIntoView` centred the chip on
   * every switch, which slid the row sideways under the pointer — and a click
   * that lands on a moving chip is a click the chip never sees.
   */
  YTSP.revealTabChip = function (button) {
    var strip = dom.tabScroll;
    if (!strip || !button ||
        typeof button.getBoundingClientRect !== "function" ||
        typeof strip.getBoundingClientRect !== "function") {
      return false;
    }

    var chipRect = button.getBoundingClientRect();
    var stripRect = strip.getBoundingClientRect();
    var arrows = dom.tabBar && dom.tabBar.classList;
    var left = stripRect.left +
      (arrows && arrows.contains("ytsp-can-scroll-left") ? TAB_NAV_WIDTH : 0);
    var right = stripRect.right -
      (arrows && arrows.contains("ytsp-can-scroll-right") ? TAB_NAV_WIDTH : 0);
    if (chipRect.left >= left && chipRect.right <= right) return false;

    var delta = chipRect.right > right
      ? chipRect.right - (stripRect.right - TAB_NAV_WIDTH) + TAB_CHIP_MARGIN
      : chipRect.left - (stripRect.left + TAB_NAV_WIDTH) - TAB_CHIP_MARGIN;
    strip.scrollLeft += delta;
    return true;
  };

  /**
   * Horizontal scroll polish for the tab bar:
   * - wheel (vertical) → horizontal scroll while hovering tabs
   * - absolute edge arrows (left arrow scrolls content rightward / scrollLeft--, etc.)
   * - arrow visibility tracks whether more content exists on each side
   */
  YTSP.setupTabBarScroll = function () {
    var tabBar = dom.tabBar;
    var scrollEl = dom.tabScroll;
    var navLeft = dom.tabNavLeft;
    var navRight = dom.tabNavRight;
    if (!tabBar || !scrollEl || !navLeft || !navRight) return;

    function updateNavVisibility() {
      var maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
      var canScroll = maxScroll > 1;
      var atStart = scrollEl.scrollLeft <= 1;
      var atEnd = scrollEl.scrollLeft >= maxScroll - 1;

      tabBar.classList.toggle("ytsp-can-scroll-left", canScroll && !atStart);
      tabBar.classList.toggle("ytsp-can-scroll-right", canScroll && !atEnd);
    }

    function scrollBy(delta) {
      scrollEl.scrollBy({ left: delta, behavior: "smooth" });
    }

    // Vertical mouse wheel → horizontal scroll (premium trackpad-friendly tabs)
    scrollEl.addEventListener("wheel", function (event) {
      if (scrollEl.scrollWidth <= scrollEl.clientWidth + 1) return;
      // Prefer vertical delta; fall back to horizontal if already horizontal
      var delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX)
        ? event.deltaY
        : event.deltaX;
      if (!delta) return;
      event.preventDefault();
      scrollEl.scrollLeft += delta;
      updateNavVisibility();
    }, { passive: false });

    // Left edge button: content shifts right (scrollLeft decreases)
    navLeft.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      scrollBy(-TAB_SCROLL_STEP);
    });

    // Right edge button: content shifts left (scrollLeft increases)
    navRight.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      scrollBy(TAB_SCROLL_STEP);
    });

    scrollEl.addEventListener("scroll", updateNavVisibility, { passive: true });

    if (typeof ResizeObserver !== "undefined") {
      // A narrower panel must not push the open tab's chip out of the strip.
      // Only a real change of width counts: an edge arrow coming or going changes
      // the strip's padding, which lands here too, and revealing the chip then
      // undid every scroll the moment it began.
      var knownWidth = tabBar.offsetWidth;
      var ro = new ResizeObserver(function () {
        updateNavVisibility();
        if (tabBar.offsetWidth === knownWidth) return;
        knownWidth = tabBar.offsetWidth;
        YTSP.revealTabChip(dom.tabBtns[state.activeTab]);
      });
      ro.observe(scrollEl);
      ro.observe(tabBar);
    }

    YTSP.updateTabBarScroll = updateNavVisibility;
    updateNavVisibility();
  };

  // applyTabVisibility runs on every layout pass.  Writing a value an element
  // already has still counts as a DOM change (and YouTube's elements react to
  // their attributes being set), so every write below is skipped when it would
  // change nothing.
  function setDisplay(element, value) {
    if (element.style.display !== value) element.style.display = value;
  }

  function showPanel(element) {
    var expanded = "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED";
    setDisplay(element, "flex");
    if (element.style.flexDirection !== "column") element.style.flexDirection = "column";
    if (element.getAttribute("data-ytsp-visible") === null) element.setAttribute("data-ytsp-visible", "");
    if (element.getAttribute("hidden") !== null) element.removeAttribute("hidden");
    if (element.style.visibility !== "visible") element.style.visibility = "visible";
    if (element.getAttribute("visibility") !== expanded) element.setAttribute("visibility", expanded);
  }

  function hidePanel(element) {
    setDisplay(element, "none");
    if (element.getAttribute("data-ytsp-visible") !== null) element.removeAttribute("data-ytsp-visible");
  }

  function resetPanel(element) {
    element.style.display = "";
    element.style.flexDirection = "";
    element.style.visibility = "";
    element.removeAttribute("data-ytsp-visible");
  }

  YTSP.switchTab = function (tab, options) {
    options = options || {};
    if (typeof YTSP.isTabVisible === "function" && !YTSP.isTabVisible(tab)) {
      if (!options.force) return;
    }
    if (tab === state.activeTab && !options.force) return;
    if (state.activeTab === "transcript" && tab !== "transcript" &&
        typeof YTSP.resetTranscriptActivation === "function") {
      YTSP.resetTranscriptActivation();
    }
    if (dom.tabBtns[state.activeTab]) dom.tabBtns[state.activeTab].classList.remove("active");
    state.activeTab = tab;
    if (dom.tabBtns[tab]) dom.tabBtns[tab].classList.add("active");

    // Landing on the Dgg tab is reading the chat, which is what its
    // unread-mention badge was waiting for.
    if (tab === "dgg" && typeof YTSP.clearDggMentions === "function") {
      YTSP.clearDggMentions();
    }

    var activeButton = dom.tabBtns[tab];
    if (activeButton) {
      if (typeof YTSP.revealTabChip !== "function" ||
          !YTSP.revealTabChip(activeButton)) {
        // Never centre the row on a chip that is already in view, and never
        // scroll the page around it either.
        if (typeof activeButton.scrollIntoView === "function") {
          activeButton.scrollIntoView({ inline: "nearest", block: "nearest" });
        }
      }
    }

    var config = tabConfig[tab];
    if (config && config.activator) config.activator();

    if (typeof YTSP.applyLayout === "function") YTSP.applyLayout();

    if (tab === "description") setTimeout(YTSP.autoExpandDescription, 250);

    // Where an edit lands is not decided here: channel-profiles.js watches the
    // layout and stores it against the channel when the user has asked for that
    // (rememberPerChannel), otherwise the edit is session-only until it is
    // saved.  The removed ytspMemory store used to be written from this spot.
  };

  YTSP.applyTabVisibility = function () {
    var tab = state.activeTab;
    var config = tabConfig[tab];
    if (!config) return;

    if (tab === "description" && typeof YTSP.ensureDescriptionTags === "function") {
      YTSP.ensureDescriptionTags();
    }

    var below = document.querySelector("#below.ytd-watch-flexy");
    if (below) {
      var belowChildren = Array.from(below.children);
      if (config.zone === "below") {
        if (tab === "description") {
          belowChildren.forEach(function (child) {
            setDisplay(child, (child.querySelector("ytd-watch-metadata") || child.id === "alerts") ? "" : "none");
          });
        } else {
          belowChildren.forEach(function (child) {
            setDisplay(child, child.querySelector("#comments") ? "" : "none");
          });
        }
      } else {
        belowChildren.forEach(function (child) { setDisplay(child, ""); });
      }
    }

    var secondaryInner = document.querySelector("#secondary-inner.ytd-watch-flexy");
    if (!secondaryInner) return;
    var secondaryChildren = Array.from(secondaryInner.children);

    var panelsContainer = YTSP.getPanelsContainer();
    var panelChildren = panelsContainer ? Array.from(panelsContainer.children) : [];

    if (config.zone === "secondary") {
      panelChildren.forEach(hidePanel);
      // YouTube rebuilds #secondary-inner on SPA navigation; recreate the
      // DGG iframe when the dgg tab is active and it disappeared.
      if (tab === "dgg" && typeof YTSP.ensureDggChat === "function") {
        YTSP.ensureDggChat();
      }
      secondaryChildren.forEach(function (child) {
        // The DGG iframe and its read-only notice are extension-owned: show
        // them only on the dgg tab, keep the iframe (hidden) in the DOM on
        // other tabs so the chat stays connected.
        if (child.id === "ytsp-dgg-chat" || child.id === "ytsp-dgg-notice") {
          setDisplay(child, tab === "dgg" ? "" : "none");
          return;
        }
        setDisplay(child, (config.match && config.match(child)) ? "" : "none");
      });
    } else if (config.zone === "panel") {
      secondaryChildren.forEach(function (child) { setDisplay(child, "none"); });

      // YouTube keeps multiple shells that match the same detector (empty + real).
      // Showing all of them stacks N full-height panels — empty "loading" on top,
      // real content only after scrolling. Pick one; hide the rest.
      var matches = panelChildren.filter(function (child) {
        return config.detector(child);
      });
      var chosen = null;
      if (tab === "transcript" && typeof YTSP.pickBestTranscriptPanel === "function") {
        chosen = YTSP.pickBestTranscriptPanel(matches);
      } else if (matches.length) {
        chosen = matches[0];
        for (var mi = 0; mi < matches.length; mi++) {
          if ((matches[mi].textContent || "").trim().length > 40) {
            chosen = matches[mi];
            break;
          }
        }
      }

      panelChildren.forEach(function (child) {
        if (chosen && child === chosen) showPanel(child);
        else hidePanel(child);
      });

      // Transcript shells often exist empty; showPanel alone never fetches segments.
      // Keep calling the activator until content arrives (it self-guards re-clicks).
      if (config.activator) {
        if (!chosen) {
          config.activator();
        } else if (
          tab === "transcript" &&
          typeof YTSP.transcriptPanelHasContent === "function" &&
          !YTSP.transcriptPanelHasContent(chosen)
        ) {
          config.activator();
        }
      }
    } else if (config.zone === "below") {
      panelChildren.forEach(hidePanel);
      secondaryChildren.forEach(function (child) { setDisplay(child, ""); });
    } else {
      secondaryChildren.forEach(function (child) { setDisplay(child, ""); });
      panelChildren.forEach(resetPanel);
    }

    if (typeof YTSP.updateEmptyState === "function") YTSP.updateEmptyState();
  };

  YTSP.setupNativeButtonInterceptors = function () {
    document.addEventListener("click", function (event) {
      if (!state.isOnWatchPage) return;
      if (event.target.closest("#ytsp-app")) return;

      if (YTSP.isAskButtonClick(event.target)) {
        setTimeout(function () { YTSP.switchTab("ask"); }, 150);
        return;
      }
      if (YTSP.isChaptersButtonClick(event.target)) {
        setTimeout(function () { YTSP.switchTab("chapters"); }, 150);
        return;
      }
      if (YTSP.isTranscriptButtonClick(event.target)) {
        if (YTSP._transcriptProgrammaticClick) return;
        // YouTube is already opening/fetching — activator must not re-click.
        YTSP._transcriptUserOpened = true;
        setTimeout(function () { YTSP.switchTab("transcript"); }, 150);
      }
    }, true);
  };

  YTSP.setupEngagementPanelObserver = function () {
    YTSP.observers.engagementPanel = new MutationObserver(function (mutations) {
      if (!state.isOnWatchPage) return;
      for (var i = 0; i < mutations.length; i++) {
        var mutation = mutations[i];
        if (mutation.type === "attributes" && mutation.attributeName === "visibility") {
          var panel = mutation.target;
          if (panel.tagName === "YTD-ENGAGEMENT-PANEL-SECTION-LIST-RENDERER") {
            if (panel.getAttribute("visibility") === "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED") {
              if (YTSP.isAskPanel(panel) && state.activeTab !== "ask") YTSP.switchTab("ask");
              else if (YTSP.isChapterPanel(panel) && state.activeTab !== "chapters") YTSP.switchTab("chapters");
              else if (YTSP.isTranscriptPanel(panel) && state.activeTab !== "transcript") YTSP.switchTab("transcript");
            }
          }
        }
      }
    });
    YTSP.observers.engagementPanel.observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ["visibility"],
    });
  };

  /**
   * Open the description.  Only ever searches the description's own element:
   * #below also holds the comments, whose "Read more" buttons match the same
   * selectors, and those must never be clicked for the user.
   */
  YTSP.autoExpandDescription = function () {
    // Runs from timers, so the user may have moved on already.
    if (state.activeTab !== "description") return;
    var metadata = document.querySelector("#below ytd-watch-metadata") ||
      document.querySelector("ytd-watch-metadata");
    if (!metadata) return;

    var selectors = [
      "#description-inner #expand",
      "ytd-text-inline-expander #expand",
      "ytd-expander #expand",
      "tp-yt-paper-button#more",
      "ytd-expand-button-renderer button",
      "ytd-text-inline-expander tp-yt-paper-button[class*='more']",
    ];

    for (var i = 0; i < selectors.length; i++) {
      var button = metadata.querySelector(selectors[i]);
      if (button && button.offsetParent !== null) { button.click(); return; }
    }

    var allButtons = metadata.querySelectorAll("button, tp-yt-paper-button");
    for (var j = 0; j < allButtons.length; j++) {
      var text = (allButtons[j].textContent || "").trim().toLowerCase();
      var label = (allButtons[j].getAttribute("aria-label") || "").toLowerCase();
      if ((text === "more" || label.indexOf("show more") !== -1 || label.indexOf("expand") !== -1) &&
          allButtons[j].offsetParent !== null) {
        allButtons[j].click();
        return;
      }
    }
  };

})();
