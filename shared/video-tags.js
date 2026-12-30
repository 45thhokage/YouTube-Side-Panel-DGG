/** Read the requested video's tags from watch-page data without executing it. */
(function (global) {
  "use strict";

  /**
   * YouTube writes this object as JSON, or (seen in Firefox) as a JavaScript
   * literal with bare keys.  Strings are matched first so their text is left alone.
   */
  function parseObject(text) {
    try { return JSON.parse(text); } catch (_) {}
    return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g,
      function (all, before, key) { return key ? before + '"' + key + '":' : all; }));
  }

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
            var response = parseObject(html.slice(start, i + 1));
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
