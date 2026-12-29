/**
 * playback-tweaks.js — two small playback fixes, both on by default.
 *
 *   killChannelAutoplay   (after the "Kill YouTube Channel Video Autoplay" userscript,
 *                          greasyfork.org/scripts/399862)
 *     The featured video at the top of a channel's Home tab
 *     (ytd-channel-video-player-renderer) starts playing on its own.  Pause
 *     it whenever it starts loading or starting by itself.  Once the viewer
 *     clicks or presses a key inside that player, it is left alone.
 *
 *   hideEmbedPauseOverlay (after the "Remove YT Embed Pause Overlay" userscript,
 *                          greasyfork.org/scripts/29187)
 *     A paused embedded player (/embed/…, also on other sites) covers the
 *     video with a "More videos" strip.  Hide it with a stylesheet, which is
 *     present only while the setting is on, so it also catches overlays
 *     YouTube creates later.
 *
 * Runs in the isolated world at document_start in every frame; settings come
 * from content/feature-store.js (defaults until storage answers).
 */
(function () {
  "use strict";

  var isTop = window.top === window;
  var isEmbed = /^\/embed\//.test(location.pathname);
  if (!isTop && !isEmbed) return; // live chat and other YouTube iframes

  var flags = { killChannelAutoplay: true, hideEmbedPauseOverlay: true };

  // ── Embed pause overlay ───────────────────────────────────────

  var STYLE_ID = "ytsp-hide-embed-pause-overlay";
  var EMBED_CSS =
    ".ytp-pause-overlay, .ytp-pause-overlay-container" +
    " { display: none !important; }";

  function applyEmbedStyle() {
    if (!isEmbed) return;
    var existing = document.getElementById(STYLE_ID);
    if (!flags.hideEmbedPauseOverlay) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    var style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = EMBED_CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  // ── Channel trailer autoplay ──────────────────────────────────

  var CHANNEL_PLAYER = "ytd-channel-video-player-renderer";
  /** Videos the viewer has interacted with; never paused again. */
  var engaged = new WeakSet();

  function channelVideo(el) {
    if (!el || el.tagName !== "VIDEO" || typeof el.closest !== "function") return null;
    return el.closest(CHANNEL_PLAYER) ? el : null;
  }

  function markEngaged(event) {
    var target = event.target;
    if (!target || typeof target.closest !== "function") return;
    var player = target.closest(CHANNEL_PLAYER);
    if (!player) return;
    var videos = player.querySelectorAll("video");
    for (var i = 0; i < videos.length; i++) engaged.add(videos[i]);
  }

  function stopAutoplay(event) {
    if (!flags.killChannelAutoplay) return;
    var video = channelVideo(event.target);
    if (!video || engaged.has(video)) return;
    try { video.pause(); } catch (_) {}
  }

  if (isTop && !isEmbed) {
    // Media events do not bubble, but capture listeners on the document
    // still see them for every <video> in the page.
    document.addEventListener("loadstart", stopAutoplay, true);
    document.addEventListener("play", stopAutoplay, true);
    document.addEventListener("pointerdown", markEngaged, true);
    document.addEventListener("keydown", markEngaged, true);
  }

  window.YTSPFeatureStore.subscribe(function (f) {
    flags.killChannelAutoplay = f.killChannelAutoplay;
    flags.hideEmbedPauseOverlay = f.hideEmbedPauseOverlay;
    applyEmbedStyle();
  });
})();
