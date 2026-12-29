/**
 * row-fixer.js — videos per row on the home, subscriptions and channel grids.
 *
 * Integrated from the "YouTube Row Fixer" extension (sapondanaisriwan,
 * github.com/sapondanaisriwan/youtube-row-fixer, MIT).  Two halves:
 *
 *   this file (isolated world)  stylesheet for avatars / full titles / Shorts /
 *                               wide channel pages / shelf sizes, and the
 *                               bridge that hands the numbers to …
 *   row-fixer-main.js (MAIN)    the patch on ytd-rich-grid-renderer that makes
 *                               YouTube lay its grid out with those numbers.
 *
 * Settings: rowFixer (master) + row* fields of shared/feature-prefs.js.
 */
(function () {
  "use strict";

  if (window.top !== window) return;

  var STYLE_ID = "ytsp-row-fixer";
  var EVT_SETTINGS = "ytsp-row-fixer-settings";
  var EVT_REQUEST = "ytsp-row-fixer-request";

  var CSS_HIDE_AVATARS = [
    ".channel-avatar.ytd-ghost-grid-renderer,",
    "#home-page-skeleton .channel-avatar,",
    ".ytLockupMetadataViewModelStandard .ytLockupMetadataViewModelAvatar,",
    ".yt-lockup-metadata-view-model--standard .yt-lockup-metadata-view-model__avatar,",
    ".yt-lockup-metadata-view-model-wiz--standard .yt-lockup-metadata-view-model-wiz__avatar,",
    "#avatar-container.ytd-rich-grid-media,",
    "ytd-rich-grid-media a#avatar-link { display: none !important; }",
  ].join("\n");

  var CSS_FULL_TITLES = [
    ".ytLockupMetadataViewModelStandard.ytLockupMetadataViewModelRichGridLegacyTypography .ytLockupMetadataViewModelTitle,",
    ".yt-lockup-metadata-view-model--standard.yt-lockup-metadata-view-model--rich-grid-legacy-typography .yt-lockup-metadata-view-model__title,",
    ".yt-lockup-metadata-view-model-wiz--standard.yt-lockup-metadata-view-model-wiz--rich-grid-legacy-typography .yt-lockup-metadata-view-model-wiz__title,",
    "ytd-grid-video-renderer #video-title.yt-simple-endpoint.ytd-grid-video-renderer,",
    "ytd-rich-grid-media[mini-mode] #video-title.yt-simple-endpoint.ytd-grid-video-renderer,",
    "ytd-grid-video-renderer #video-title.ytd-rich-grid-media,",
    "ytd-rich-grid-media[mini-mode] #video-title.ytd-rich-grid-media,",
    "#video-title.ytd-compact-video-renderer,",
    "#video-title.ytd-rich-grid-media,",
    "#video-title.ytd-video-renderer,",
    "#video-title.ytd-rich-grid-slim-media,",
    "#video-title.ytd-grid-playlist-renderer,",
    "#video-title.ytd-reel-item-renderer { max-height: unset; -webkit-line-clamp: unset; }",
  ].join("\n");

  var CSS_HIDE_SHORTS = [
    "[page-subtype='home'] ytd-rich-section-renderer:has(a[href^='/shorts/']),",
    "ytd-watch-grid ytd-rich-shelf-renderer[is-shorts],",
    "ytd-watch-flexy ytd-rich-shelf-renderer[is-shorts],",
    "ytd-watch-flexy ytd-reel-shelf-renderer,",
    "[page-subtype='subscriptions'] ytd-item-section-renderer:has(a[href^='/shorts/']),",
    "[page-subtype='subscriptions'] ytd-rich-section-renderer:has(a[href^='/shorts/']),",
    "[page-subtype='subscriptions'] ytd-grid-video-renderer:has(a[href^='/shorts/']),",
    "[page-subtype='subscriptions'] ytd-rich-item-renderer:has(a[href^='/shorts/']),",
    "[page-subtype='hashtag-landing-page'] ytd-rich-item-renderer:has(a[href^='/shorts/']),",
    "[page-subtype='channels'] ytd-item-section-renderer:has(a[href^='/shorts/']),",
    "ytd-search ytd-reel-shelf-renderer:has(a[href^='/shorts/']),",
    "ytd-search ytd-video-renderer:has(a[href^='/shorts/']) { display: none !important; }",
  ].join("\n");

  var CSS_CHANNEL_WIDE = [
    "[page-subtype='channels'] ytd-two-column-browse-results-renderer:has(ytd-rich-grid-renderer:not([is-shorts-grid])) {",
    "  max-width: 100% !important; width: 100% !important;",
    "}",
    "[page-subtype='channels'] ytd-two-column-browse-results-renderer:has(ytd-rich-grid-renderer:not([is-shorts-grid])) #primary.ytd-two-column-browse-results-renderer {",
    "  padding-inline: 20px;",
    "}",
  ].join("\n");

  function cssFor(f) {
    var parts = [];
    // Posts follow the grid's posts-per-row variable (set by row-fixer-main.js).
    parts.push(
      "ytd-rich-item-renderer[is-post] {" +
      " width: calc(100% / var(--ytd-rich-grid-posts-per-row) - var(--ytd-rich-grid-item-margin) - 0.01px) !important; }"
    );
    // Loading skeleton matches the real grid, so the page does not jump.
    var v = f.rowVideosPerRow;
    parts.push(
      "#home-page-skeleton .rich-grid-media-skeleton," +
      " #home-page-skeleton .rich-shelf-videos .rich-grid-media-skeleton.mini-mode," +
      " #home-page-skeleton #home-container-media .rich-grid-media-skeleton.mini-mode {" +
      " min-width: calc(100% / " + v + " - 1.6rem) !important;" +
      " max-width: calc(100% / " + v + " - 1.6rem) !important; }"
    );
    // Shorts shelves on home / subscriptions: N per row (YouTube's own shelf
    // layout is switched off in row-fixer-main.js while the fixer is on).
    var s = f.rowShortsPerRow;
    parts.push(
      "[page-subtype='subscriptions'] ytd-rich-shelf-renderer[is-shorts] ytd-rich-item-renderer[is-slim-media]," +
      " [page-subtype='home'] ytd-rich-shelf-renderer[is-shorts] ytd-rich-item-renderer[is-slim-media] {" +
      " width: calc(100% / " + s + " - var(--ytd-rich-grid-item-margin) - 0.01px) !important; }" +
      "\n[page-subtype='subscriptions'] ytd-rich-shelf-renderer[is-shorts] ytd-rich-item-renderer[is-slim-media]:nth-child(-n + " + s + ")," +
      " [page-subtype='home'] ytd-rich-shelf-renderer[is-shorts] ytd-rich-item-renderer[is-slim-media]:nth-child(-n + " + s + ") {" +
      " display: block !important; }"
    );
    if (f.rowHideAvatars) parts.push(CSS_HIDE_AVATARS);
    if (f.rowFullTitles) parts.push(CSS_FULL_TITLES);
    if (f.rowHideShorts) parts.push(CSS_HIDE_SHORTS);
    if (f.rowChannelWide) parts.push(CSS_CHANNEL_WIDE);
    return parts.join("\n");
  }

  function applyStyle(f) {
    var style = document.getElementById(STYLE_ID);
    if (!f.rowFixer) {
      if (style) style.remove();
      return;
    }
    if (!style) {
      style = document.createElement("style");
      style.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(style);
    }
    var css = cssFor(f);
    if (style.textContent !== css) style.textContent = css;
  }

  // <style> appended before <head> exists ends up outside it; move it in once
  // the head appears so YouTube's own sheets cannot land after it.
  document.addEventListener("DOMContentLoaded", function () {
    var style = document.getElementById(STYLE_ID);
    if (style && document.head && style.parentNode !== document.head) {
      document.head.appendChild(style);
    }
  });

  function payload(f) {
    return JSON.stringify({
      enabled: f.rowFixer,
      dynamic: f.rowDynamic,
      videos: f.rowVideosPerRow,
      posts: f.rowPostsPerRow,
      shorts: f.rowShortsPerRow,
      channelVideos: f.rowChannelVideosPerRow,
      channelShorts: f.rowChannelShortsPerRow,
    });
  }

  function send(f) {
    // Detail crosses worlds as a string; objects would arrive as null.
    window.dispatchEvent(new CustomEvent(EVT_SETTINGS, { detail: payload(f) }));
  }

  var latest = null;
  var store = window.YTSPFeatureStore;
  var ready = false;
  store.subscribe(function (f) {
    latest = f;
    applyStyle(f);
    if (ready) send(f);
  });
  // The first subscribe call is the defaults; hand settings over only once
  // storage has answered, or on request (the page script may load later).
  try {
    chrome.storage.local.get(["ytspPrefs"], function () {
      ready = true;
      send(store.get());
    });
  } catch (_) {
    ready = true;
  }
  window.addEventListener(EVT_REQUEST, function () {
    if (ready && latest) send(latest);
  });
})();
