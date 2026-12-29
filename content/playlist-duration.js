/**
 * playlist-duration.js — total playlist duration, speed estimates and sorting.
 *
 * Integrated from the "Youtube Playlist Duration Calculator" extension
 * (Vandern, github.com/nrednav/youtube-playlist-duration-calculator):
 *
 *   /playlist?list=…  a card in the playlist's info panel: total duration
 *                     (h:mm:ss), videos counted / not counted, time at faster
 *                     speeds, "Load all" for long playlists, and sorting by
 *                     duration, views, upload date or channel name.
 *   /watch?…&list=…   a line in the playlist panel: total, and what is left
 *                     from the current position of the video being played.
 *
 * Reads only what the page shows (duration badges and their aria-labels), so
 * it works for both YouTube's older Polymer list (ytd-playlist-video-renderer)
 * and the newer lockup list (yt-lockup-view-model).
 *
 * Settings: playlistDuration (master), playlistDurationSpeeds, playlistSort.
 */
(function () {
  "use strict";

  if (window.top !== window) return;

  var SPEEDS = [1.25, 1.5, 1.75, 2];
  var CARD_ID = "ytsp-pl-card";
  var LINE_ID = "ytsp-pl-line";
  var STYLE_ID = "ytsp-pl-style";
  var TICK_MS = 1000;

  var f = window.YTSPFeatureStore.get();
  var sortState = { key: null, dir: 1 };
  var loadingAll = false;
  var lastCardSig = "";
  var lastLineSig = "";

  // ── Parsing ───────────────────────────────────────────────────

  var TIME_RE = /^\s*(?:(\d+):)?(\d{1,2}):(\d{2})\s*$/;

  function parseClock(text) {
    var m = TIME_RE.exec(text || "");
    if (!m) return null;
    return (parseInt(m[1] || "0", 10) * 3600) + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
  }

  var UNIT_SECONDS = {
    second: 1, minute: 60, hour: 3600, day: 86400,
    week: 604800, month: 2629800, year: 31557600,
  };

  /** "1.5 million views" / "1,234 views" / "1.5M views" / "No views" → number. */
  function parseViews(text) {
    if (!text) return null;
    if (/\bno views\b/i.test(text)) return 0;
    var m = /([\d.,]+)\s*(thousand|million|billion|[KMB])?\s*views?\b/i.exec(text);
    if (!m) return null;
    var raw = m[1];
    var mult = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, billion: 1e9 }[(m[2] || "").toLowerCase()] || 1;
    // With a multiplier, "1,5" is a decimal comma; without one, commas group thousands.
    var n = mult > 1 ? parseFloat(raw.replace(",", ".")) : parseFloat(raw.replace(/[.,](?=\d{3}\b)/g, ""));
    return isFinite(n) ? Math.round(n * mult) : null;
  }

  /** "5 years ago" / "Streamed 3 weeks ago" → age in seconds (bigger = older). */
  function parseAge(text) {
    var m = /(\d+)\s*(second|minute|hour|day|week|month|year)s?\s+ago\b/i.exec(text || "");
    if (!m) return null;
    return parseInt(m[1], 10) * UNIT_SECONDS[m[2].toLowerCase()];
  }

  // ── Reading items ─────────────────────────────────────────────

  var BADGE_SELECTORS = [
    ".ytBadgeShapeText",
    ".yt-badge-shape__text",
    ".badge-shape-wiz__text",
    "ytd-thumbnail-overlay-time-status-renderer #text",
    "ytd-thumbnail-overlay-time-status-renderer .yt-badge-shape__text",
    "#time-status #text",
  ].join(",");

  function durationOf(item) {
    var badges = item.querySelectorAll(BADGE_SELECTORS);
    for (var i = 0; i < badges.length; i++) {
      var s = parseClock(badges[i].textContent);
      if (s != null) return s;
    }
    return null;
  }

  function metaTexts(item) {
    var out = [];
    var labelled = item.querySelectorAll("[aria-label]");
    for (var i = 0; i < labelled.length; i++) out.push(labelled[i].getAttribute("aria-label"));
    var spans = item.querySelectorAll(
      "#video-info span, #metadata-line span, .ytContentMetadataViewModelMetadataText, .yt-content-metadata-view-model__metadata-text"
    );
    for (var j = 0; j < spans.length; j++) out.push(spans[j].textContent);
    return out;
  }

  function firstParsed(texts, fn) {
    for (var i = 0; i < texts.length; i++) {
      var v = fn(texts[i]);
      if (v != null) return v;
    }
    return null;
  }

  function channelOf(item) {
    var el = item.querySelector("ytd-channel-name #text, ytd-channel-name a, #byline a, .ytd-channel-name");
    if (el && el.textContent.trim()) return el.textContent.trim();
    var avatar = item.querySelector("[aria-label^='Go to channel']");
    if (avatar) return avatar.getAttribute("aria-label").replace(/^Go to channel\s*/i, "").trim();
    var link = item.querySelector("a[href^='/@'], a[href^='/channel/']");
    return link ? link.textContent.trim() : "";
  }

  function videoIdOf(item) {
    var a = item.querySelector("a[href*='watch?v='], a[href*='/watch?']");
    if (!a) return null;
    var m = /[?&]v=([\w-]{6,})/.exec(a.getAttribute("href") || "");
    return m ? m[1] : null;
  }

  /**
   * The "load more" placeholder at the end of the list, if there is more to
   * load.  It sits INSIDE the list while another page exists; the lockup list
   * also keeps an inert one after the list, which never loads anything.
   */
  function liveContinuation(list) {
    return list.querySelector("yt-continuation-item-view-model, ytd-continuation-item-renderer");
  }

  /** The playlist page's list: { container, nodes[], hasMore }. */
  function playlistPageList() {
    var browse = document.querySelector("ytd-browse[page-subtype='playlist']:not([hidden])") || document;
    // Older Polymer list.
    var old = browse.querySelector("ytd-playlist-video-list-renderer #contents");
    if (old && old.querySelector("ytd-playlist-video-renderer")) {
      return {
        container: old,
        nodes: Array.prototype.slice.call(old.querySelectorAll(":scope > ytd-playlist-video-renderer")),
        hasMore: !!liveContinuation(old),
      };
    }
    // Newer lockup list: each item is a wrapper div inside an item section.
    var section = browse.querySelector("yt-section-list-renderer yt-item-section-renderer #contents") ||
      browse.querySelector("ytd-item-section-renderer #contents");
    if (section) {
      var nodes = Array.prototype.filter.call(section.children, function (el) {
        return !!el.querySelector("yt-lockup-view-model, ytd-playlist-video-renderer");
      });
      if (nodes.length) {
        return {
          container: section,
          nodes: nodes,
          hasMore: !!liveContinuation(section),
        };
      }
    }
    return null;
  }

  function readItems(nodes) {
    return nodes.map(function (node, i) {
      if (!node.hasAttribute("data-ytsp-order")) node.setAttribute("data-ytsp-order", String(i));
      var texts = metaTexts(node);
      return {
        node: node,
        order: parseInt(node.getAttribute("data-ytsp-order"), 10),
        seconds: durationOf(node),
        views: firstParsed(texts, parseViews),
        age: firstParsed(texts, parseAge),
        channel: channelOf(node),
        id: videoIdOf(node),
      };
    });
  }

  function declaredCount() {
    var scopes = document.querySelectorAll(
      "ytd-playlist-header-renderer .metadata-stats, ytd-playlist-byline-renderer, " +
      "ytd-playlist-sidebar-primary-info-renderer #stats, yt-page-header-renderer yt-content-metadata-view-model"
    );
    for (var i = 0; i < scopes.length; i++) {
      var m = /(\d[\d,.\s]*)\s*videos?\b/i.exec(scopes[i].textContent.replace(/ /g, " "));
      if (m) {
        var n = parseInt(m[1].replace(/[^\d]/g, ""), 10);
        if (isFinite(n)) return n;
      }
    }
    return null;
  }

  // ── Formatting ────────────────────────────────────────────────

  function pad(n) { return n < 10 ? "0" + n : String(n); }

  function fmt(total) {
    total = Math.max(0, Math.round(total));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    return h ? h + ":" + pad(m) + ":" + pad(s) : m + ":" + pad(s);
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // ── Styles ────────────────────────────────────────────────────

  var CSS = [
    "#" + CARD_ID + " { --pl-surface: var(--ytsp-chip);",
    "  --pl-cell: var(--ytsp-chip); --pl-line: var(--ytsp-line);",
    "  --pl-on: var(--ytsp-text); --pl-on-text: var(--ytsp-bg);",
    "  margin: 0 0 16px; padding: 14px 16px; border-radius: 12px; background: var(--pl-surface);",
    "  color: var(--ytsp-text); font-family: Roboto, Arial, sans-serif; }",
    "#" + CARD_ID + ".ytsp-pl-on-panel { --pl-surface: rgba(255,255,255,.12); --pl-cell: rgba(255,255,255,.1);",
    "  --pl-line: rgba(255,255,255,.24); --pl-on: #fff; --pl-on-text: #0f0f0f; color: #fff; margin: 16px 0 4px;",
    "  -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }",
    "#" + CARD_ID + " .ytsp-pl-label { font-size: 12px; letter-spacing: .06em; text-transform: uppercase; opacity: .75; font-weight: 500; }",
    "#" + CARD_ID + " .ytsp-pl-total { font-size: 28px; line-height: 1.15; font-weight: 700; margin: 2px 0 6px; font-variant-numeric: tabular-nums; }",
    "#" + CARD_ID + " .ytsp-pl-counts { font-size: 13px; opacity: .85; display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; }",
    "#" + CARD_ID + " .ytsp-pl-speeds { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-top: 10px; }",
    "#" + CARD_ID + " .ytsp-pl-speed { padding: 6px 4px; border-radius: 8px; background: var(--pl-cell); text-align: center; }",
    "#" + CARD_ID + " .ytsp-pl-speed b { display: block; font-size: 11px; opacity: .7; font-weight: 500; }",
    "#" + CARD_ID + " .ytsp-pl-speed span { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; }",
    "#" + CARD_ID + " .ytsp-pl-sort { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; align-items: center; }",
    "#" + CARD_ID + " button { font: 500 12px Roboto, Arial, sans-serif; color: inherit; cursor: pointer;",
    "  border: 1px solid var(--pl-line); background: transparent; border-radius: 999px; padding: 5px 11px; }",
    "#" + CARD_ID + " button:hover:not(:disabled) { background: var(--pl-cell); }",
    "#" + CARD_ID + " button[aria-pressed='true'] { background: var(--pl-on); color: var(--pl-on-text); border-color: var(--pl-on); }",
    "#" + CARD_ID + " button:disabled { opacity: .45; cursor: default; }",
    "#" + CARD_ID + " .ytsp-pl-note { font-size: 12px; opacity: .7; margin-top: 8px; }",
    "#" + LINE_ID + " { display: flex; flex-wrap: wrap; gap: 2px 14px; padding-top: 4px; font: 400 12px/1.6 Roboto, Arial, sans-serif;",
    "  color: var(--ytsp-text); font-variant-numeric: tabular-nums; flex-basis: 100%; }",
    "#" + LINE_ID + " span { opacity: .75; }",
    "#" + LINE_ID + " b { font-weight: 600; }",
  ].join("\n");

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var s = el("style");
    s.id = STYLE_ID;
    s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  // ── Playlist page card ────────────────────────────────────────

  function visible(e) { return !!(e && e.getClientRects().length); }

  /**
   * Under the action row (Play all / Save / Share) of the playlist's info
   * panel.  YouTube serves two panels — the Polymer ytd-playlist-header-renderer
   * and the newer yt-page-header-view-model — and keeps hidden copies around,
   * so take the first action row that is actually on screen.
   */
  var ACTION_ROWS = [
    "ytd-playlist-header-renderer .metadata-action-bar",
    "yt-page-header-view-model yt-flexible-actions-view-model",
  ].join(",");

  function cardHost() {
    var rows = document.querySelectorAll(ACTION_ROWS);
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row.id === CARD_ID || !visible(row) || !row.parentNode) continue;
      if (!row.closest("ytd-browse[page-subtype='playlist']")) continue;
      var next = row.nextSibling;
      if (next && next.id === CARD_ID) next = next.nextSibling; // already in place
      return { parent: row.parentNode, before: next, panel: true };
    }
    var list = playlistPageList();
    if (list) return { parent: list.container.parentNode, before: list.container, panel: false };
    return null;
  }

  /**
   * key → [button, first-click label, second-click label, first-click dir].
   * First click: longest, most viewed, newest (smallest age), channel A–Z.
   */
  var SORTS = [
    ["seconds", "Duration", "Longest", "Shortest", -1],
    ["views", "Views", "Most viewed", "Least viewed", -1],
    ["age", "Upload date", "Newest", "Oldest", 1],
    ["channel", "Channel", "A–Z", "Z–A", 1],
  ];

  function sortDef(key) {
    for (var i = 0; i < SORTS.length; i++) if (SORTS[i][0] === key) return SORTS[i];
    return null;
  }

  function sortBy(key) {
    var list = playlistPageList();
    if (!list || list.hasMore) return;
    if (key === "original") sortState = { key: null, dir: 1 };
    else if (key === sortState.key) sortState.dir = -sortState.dir;
    else sortState = { key: key, dir: sortDef(key)[4] };
    var items = readItems(list.nodes);
    var k = sortState.key || "order";
    var dir = sortState.key ? sortState.dir : 1;
    items.sort(function (a, b) {
      var x = a[k], y = b[k];
      if (k === "channel") {
        var c = String(x).localeCompare(String(y), undefined, { sensitivity: "base" });
        return c !== 0 ? c * dir : a.order - b.order;
      }
      // Unknown values always go last, whatever the direction.
      if (x == null && y == null) return a.order - b.order;
      if (x == null) return 1;
      if (y == null) return -1;
      return x === y ? a.order - b.order : (x < y ? -1 : 1) * dir;
    });
    var anchor = list.nodes[list.nodes.length - 1].nextSibling;
    items.forEach(function (it) { list.container.insertBefore(it.node, anchor); });
    lastCardSig = "";
    update();
  }

  function loadAll() {
    if (loadingAll) return;
    loadingAll = true;
    lastCardSig = "";
    update();
    var startY = window.scrollY;
    var rounds = 0;
    var lastCount = -1;
    var stale = 0;
    (function step() {
      var list = playlistPageList();
      var count = list ? list.nodes.length : 0;
      if (!list || !list.hasMore || rounds > 200 || stale > 8) {
        loadingAll = false;
        window.scrollTo(0, startY);
        lastCardSig = "";
        update();
        return;
      }
      stale = count === lastCount ? stale + 1 : 0;
      lastCount = count;
      rounds++;
      var cont = liveContinuation(list.container);
      if (cont) cont.scrollIntoView({ block: "end" });
      lastCardSig = "";
      update();
      setTimeout(step, 700);
    })();
  }

  function renderCard(list) {
    var items = readItems(list.nodes);
    var counted = 0, total = 0;
    items.forEach(function (it) { if (it.seconds != null) { counted++; total += it.seconds; } });
    var notCounted = items.length - counted;
    var declared = declaredCount();

    var sig = [total, counted, notCounted, list.hasMore, declared, f.playlistDurationSpeeds,
      f.playlistSort, sortState.key, sortState.dir, loadingAll].join("|");
    var card = document.getElementById(CARD_ID);
    var host = cardHost();
    if (!host) return;
    if (card && card.parentNode === host.parent && sig === lastCardSig) return;
    lastCardSig = sig;

    if (!card) {
      card = el("div");
      card.id = CARD_ID;
    }
    card.textContent = "";
    card.appendChild(el("div", "ytsp-pl-label", "Total duration"));
    card.appendChild(el("div", "ytsp-pl-total", fmt(total)));

    var counts = el("div", "ytsp-pl-counts");
    counts.appendChild(el("span", null, counted + (counted === 1 ? " video" : " videos") + " counted"));
    if (notCounted) counts.appendChild(el("span", null, notCounted + " not counted"));
    if (list.hasMore) {
      counts.appendChild(el("span", null,
        declared ? items.length + " of " + declared + " loaded" : "More videos not loaded yet"));
    }
    card.appendChild(counts);

    if (f.playlistDurationSpeeds && total > 0) {
      var speeds = el("div", "ytsp-pl-speeds");
      SPEEDS.forEach(function (sp) {
        var cell = el("div", "ytsp-pl-speed");
        cell.appendChild(el("b", null, sp + "x"));
        cell.appendChild(el("span", null, fmt(total / sp)));
        speeds.appendChild(cell);
      });
      card.appendChild(speeds);
    }

    var row = el("div", "ytsp-pl-sort");
    if (list.hasMore) {
      var more = el("button", null, loadingAll ? "Loading…" : "Load all videos");
      more.type = "button";
      more.disabled = loadingAll;
      more.title = "Scrolls through the playlist so every video is counted";
      more.addEventListener("click", loadAll);
      row.appendChild(more);
    }
    if (f.playlistSort) {
      SORTS.forEach(function (def) {
        var on = sortState.key === def[0];
        var text = on ? def[1] + ": " + (sortState.dir === def[4] ? def[2] : def[3]) : def[1];
        var b = el("button", null, text);
        b.type = "button";
        b.title = on ? "Click again to reverse" : "Sort by " + def[1].toLowerCase();
        b.setAttribute("aria-pressed", on ? "true" : "false");
        b.disabled = list.hasMore || loadingAll;
        b.addEventListener("click", function () { sortBy(def[0]); });
        row.appendChild(b);
      });
      if (sortState.key) {
        var reset = el("button", null, "Original order");
        reset.type = "button";
        reset.addEventListener("click", function () { sortBy("original"); });
        row.appendChild(reset);
      }
    }
    if (row.childNodes.length) card.appendChild(row);
    if (f.playlistSort && list.hasMore) {
      card.appendChild(el("div", "ytsp-pl-note", "Sorting needs every video loaded first."));
    }

    card.classList.toggle("ytsp-pl-on-panel", !!host.panel);
    if (card.parentNode !== host.parent || card.nextSibling !== host.before) {
      host.parent.insertBefore(card, host.before);
    }
  }

  // ── Watch page playlist panel ─────────────────────────────────

  function currentVideoId() {
    try { return new URLSearchParams(location.search).get("v"); } catch (_) { return null; }
  }

  function renderLine() {
    var panel = document.querySelector("ytd-playlist-panel-renderer:not([hidden]) #items")
      ? document.querySelector("ytd-playlist-panel-renderer:not([hidden])")
      : null;
    if (!panel) return removeLine();
    var nodes = Array.prototype.slice.call(panel.querySelectorAll(
      "#items > ytd-playlist-panel-video-renderer, #items yt-lockup-view-model"
    ));
    if (!nodes.length) return removeLine();
    var items = readItems(nodes);

    var vid = currentVideoId();
    var cur = -1;
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].hasAttribute("selected") || (vid && items[i].id === vid)) { cur = i; break; }
    }
    var total = 0, counted = 0, left = 0;
    items.forEach(function (it, idx) {
      if (it.seconds == null) return;
      counted++;
      total += it.seconds;
      if (idx > cur) left += it.seconds;
    });
    if (cur >= 0 && items[cur].seconds != null) {
      var video = document.querySelector("#movie_player video, video.html5-main-video");
      var pos = video && isFinite(video.currentTime) ? video.currentTime : 0;
      left += Math.max(0, items[cur].seconds - pos);
    }
    var rate = 1;
    var v = document.querySelector("#movie_player video, video.html5-main-video");
    if (v && v.playbackRate > 0) rate = v.playbackRate;

    var sig = [Math.round(total), Math.round(left / 5), counted, nodes.length, cur, rate, f.playlistDurationSpeeds].join("|");
    var line = document.getElementById(LINE_ID);
    var anchor = panel.querySelector("#header-contents, .header, #header") || null;
    if (line && sig === lastLineSig && line.isConnected) return;
    lastLineSig = sig;
    if (!line) {
      line = el("div");
      line.id = LINE_ID;
    }
    line.textContent = "";
    function part(label, value) {
      var s = el("span");
      s.appendChild(document.createTextNode(label + " "));
      s.appendChild(el("b", null, value));
      line.appendChild(s);
    }
    part("Total", fmt(total));
    if (cur >= 0) part("Left", fmt(left));
    if (f.playlistDurationSpeeds && rate !== 1 && cur >= 0) part("Left at " + rate + "x", fmt(left / rate));
    if (counted < nodes.length) part("Not counted", String(nodes.length - counted));

    // Inside the header block that holds the title and "channel · 2 / 32".
    var titleBlock = panel.querySelector("#header-description, .header .title-container, #header-contents");
    if (titleBlock) {
      if (line.parentNode !== titleBlock || titleBlock.lastChild !== line) titleBlock.appendChild(line);
    } else if (anchor) {
      if (line.parentNode !== anchor.parentNode || line.previousSibling !== anchor) {
        anchor.parentNode.insertBefore(line, anchor.nextSibling);
      }
    } else if (line.parentNode !== panel) {
      panel.insertBefore(line, panel.firstChild);
    }
  }

  function removeCard() {
    var c = document.getElementById(CARD_ID);
    if (c) c.remove();
    lastCardSig = "";
  }

  function removeLine() {
    var l = document.getElementById(LINE_ID);
    if (l) l.remove();
    lastLineSig = "";
  }

  // ── Loop ──────────────────────────────────────────────────────

  function update() {
    if (!f.playlistDuration || document.hidden) {
      if (!f.playlistDuration) { removeCard(); removeLine(); }
      return;
    }
    ensureStyle();
    var path = location.pathname;
    if (path === "/playlist") {
      removeLine();
      var list = playlistPageList();
      if (list) renderCard(list);
      else removeCard();
    } else {
      removeCard();
      if (sortState.key) sortState = { key: null, dir: 1 };
      if (path === "/watch" && /[?&]list=/.test(location.search)) renderLine();
      else removeLine();
    }
  }

  window.YTSPFeatureStore.subscribe(function (next) {
    f = next;
    lastCardSig = "";
    lastLineSig = "";
    if (document.readyState !== "loading") update();
  });

  function start() {
    update();
    setInterval(update, TICK_MS);
    document.addEventListener("yt-navigate-finish", function () {
      sortState = { key: null, dir: 1 };
      lastCardSig = "";
      setTimeout(update, 50);
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  // Exposed for tests.
  window.__ytspPlaylistDuration = { parseClock: parseClock, parseViews: parseViews, parseAge: parseAge, fmt: fmt };
})();
