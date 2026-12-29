/** Read the requested video's tags from watch-page data without executing it. */
(function (global) {
  "use strict";

  function parseWatchPage(html, videoId) {
    var assignments = /\bytInitialPlayerResponse\s*=\s*/g;
    var match;
    while ((match = assignments.exec(html))) {
      var start = assignments.lastIndex;
      if (html[start] !== "{") continue;
      var depth = 0;
      var quoted = false;
      var escaped = false;
      for (var i = start; i < html.length; i++) {
        var ch = html[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') quoted = false;
        } else if (ch === '"') quoted = true;
        else if (ch === "{") depth++;
        else if (ch === "}" && --depth === 0) {
          try {
            var response = JSON.parse(html.slice(start, i + 1));
            var details = response.videoDetails;
            if (!details || details.videoId !== videoId) break;
            if (details.keywords !== undefined && !Array.isArray(details.keywords)) break;
            return Array.from(new Set((details.keywords || []).filter(function (tag) {
              return typeof tag === "string" && tag.trim().length > 0;
            })));
          } catch (_) { break; }
        }
      }
    }
    throw new Error("Video tags are unavailable. Try again.");
  }

  async function fetchTags(videoId) {
    if (typeof videoId !== "string" || !/^[\w-]{11}$/.test(videoId)) {
      throw new Error("Open a YouTube video to view its tags.");
    }
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 15000);
    try {
      var response = await fetch("https://www.youtube.com/watch?v=" + encodeURIComponent(videoId), {
        signal: controller.signal,
        credentials: "include",
      });
      if (!response.ok) throw new Error("Could not load video tags. Try again.");
      return parseWatchPage(await response.text(), videoId);
    } catch (error) {
      if (error.name === "AbortError") throw new Error("Loading tags timed out. Try again.");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  global.YTSPVideoTags = { parseWatchPage: parseWatchPage, fetchTags: fetchTags };
})(typeof self !== "undefined" ? self : globalThis);
