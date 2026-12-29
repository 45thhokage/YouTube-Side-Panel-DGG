/** Inline description tags. Fetches on demand and ignores replies from earlier videos. */
(function () {
  "use strict";

  var YTSP = window.YTSP;
  var panel;
  var heading;
  var status;
  var list;
  var retry;
  var videoId = null;
  var tags = [];
  var phase = "idle";
  var errorText = "";
  var generation = 0;
  var requestTimer;

  function currentVideoId() {
    if (location.pathname !== "/watch" && location.pathname !== "/watch/") return null;
    return new URLSearchParams(location.search).get("v");
  }

  function render() {
    if (!panel) return;
    heading.textContent = "Tags";
    panel.setAttribute("aria-busy", phase === "loading" ? "true" : "false");
    retry.hidden = phase !== "error";
    status.textContent = phase === "loading" ? "Loading tags..." :
      phase === "error" ? errorText :
      tags.length ? "" : "This video has no tags.";
    status.hidden = !status.textContent;
    list.replaceChildren();
    tags.forEach(function (tag, index) {
      if (index) list.appendChild(document.createTextNode(", "));
      var button = document.createElement("button");
      button.type = "button";
      button.textContent = tag;
      button.title = "Copy tag: " + tag;
      button.setAttribute("aria-label", "Copy tag: " + tag);
      button.addEventListener("click", function () { copy(tag, "Tag copied."); });
      list.appendChild(button);
    });
  }

  async function copy(text, confirmation) {
    var expectedGeneration = generation;
    try {
      await navigator.clipboard.writeText(text);
      if (expectedGeneration === generation) {
        status.textContent = confirmation;
        status.hidden = false;
      }
    } catch (_) {
      if (expectedGeneration === generation) {
        status.hidden = false;
        status.textContent = "Could not copy tags. Select the tag text and copy it manually.";
      }
    }
  }

  function load(id) {
    videoId = id;
    tags = [];
    phase = "loading";
    var expectedGeneration = ++generation;
    var settled = false;
    clearTimeout(requestTimer);
    render();

    function finish(response) {
      if (settled || expectedGeneration !== generation) return;
      settled = true;
      clearTimeout(requestTimer);
      if (currentVideoId() !== id) return;
      if (!response || response.videoId !== id || response.error || !Array.isArray(response.tags)) {
        phase = "error";
        errorText = response && response.error || "Could not load video tags. Try again.";
      } else {
        tags = response.tags.filter(function (tag) { return typeof tag === "string"; });
        phase = "ready";
      }
      render();
    }

    requestTimer = setTimeout(function () {
      finish({ videoId: id, error: "Loading tags timed out. Try again." });
    }, 18000);
    try {
      chrome.runtime.sendMessage({ type: "ytsp-get-video-tags", videoId: id }, function (response) {
        var failed = chrome.runtime.lastError;
        finish(failed ? null : response);
      });
    } catch (_) { finish(null); }
  }

  YTSP.ensureDescriptionTags = function () {
    var parent = document.querySelector("#below #description-inner") ||
      document.querySelector("#below #description");
    if (!parent) return;
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "ytsp-tags";
      panel.setAttribute("aria-label", "Video tags");
      heading = document.createElement("span");
      heading.className = "ytsp-tags-label";
      status = document.createElement("p");
      status.className = "ytsp-tags-status";
      status.setAttribute("role", "status");
      list = document.createElement("div");
      list.className = "ytsp-tags-list";
      retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Try again";
      retry.addEventListener("click", function () { load(currentVideoId()); });
      var content = document.createElement("div");
      content.className = "ytsp-tags-content";
      content.append(list, status, retry);
      panel.append(heading, content);
      render();
    }
    if (panel.parentNode !== parent) parent.appendChild(panel);
    var id = currentVideoId();
    if (id !== videoId || phase === "idle") load(id);
    return panel;
  };
})();
