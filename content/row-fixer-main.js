/**
 * row-fixer-main.js — MAIN-world half of the Row Fixer (see row-fixer.js).
 *
 * YouTube's ytd-rich-grid-renderer works out how many items fit per row from
 * the window width (calcElementsPerRow / refreshGridLayout).  Patch its
 * prototype so that, while the Row Fixer is on, those answers come from the
 * user's settings instead; while it is off, or before the settings arrive,
 * every call goes straight to YouTube's own code.
 *
 * Logic follows "YouTube Row Fixer" 1.1.8 (sapondanaisriwan, MIT): item width
 * 310 = regular video, 194 = slim (Shorts) item; the dynamic mode drops to
 * 2/3/4 per row at ≤640/≤768/≤1000 px.
 */
(function () {
  "use strict";

  if (window.top !== window || window.__ytspRowFixer) return;
  window.__ytspRowFixer = true;

  var EVT_SETTINGS = "ytsp-row-fixer-settings";
  var EVT_REQUEST = "ytsp-row-fixer-request";
  var FIELDS = ["elementsPerRow", "postsPerRow", "slimItemsPerRow", "gameCardsPerRow"];

  /** null until the isolated half sends settings. */
  var S = null;
  /** Numbers for the refresh in progress, plus whether to defer odd widths. */
  var cur = { elementsPerRow: 4, postsPerRow: 3, slimItemsPerRow: 6, gameCardsPerRow: 6, partial: true };

  function active() { return !!(S && S.enabled); }

  function inst(el) {
    return el ? el.polymerController || el.inst || el : el;
  }

  function choose(grid) {
    var isChannel = !!grid.isChannelPage;
    var host = grid.hostElement || grid;
    var w = host && host.clientWidth ? host.clientWidth : 0;
    var v, p, s, partial = false;
    if (S.dynamic && w > 0 && w <= 1000) {
      partial = true;
      if (w <= 640) { v = 2; p = 2; s = 3; }
      else if (w <= 768) { v = 3; p = 3; s = 4; }
      else { v = 4; p = 4; s = 5; }
    } else if (isChannel) {
      v = S.channelVideos; p = S.posts; s = S.channelShorts;
    } else {
      v = S.videos; p = S.posts; s = S.shorts;
    }
    cur = { elementsPerRow: v, postsPerRow: p, slimItemsPerRow: s, gameCardsPerRow: s, partial: partial };
  }

  function setVars(el) {
    var grid = inst(el);
    var style = el.style;
    var names = [
      "--ytd-rich-grid-items-per-row", "--ytd-rich-grid-mini-game-cards-per-row",
      "--ytd-rich-grid-posts-per-row", "--ytd-rich-grid-slim-items-per-row",
      "--ytd-rich-grid-game-cards-per-row",
    ];
    if (!active()) {
      names.forEach(function (n) { style.removeProperty(n); });
      return;
    }
    if (grid.isChannelPage) {
      style.setProperty(names[0], String(S.channelVideos));
      style.setProperty(names[3], String(S.channelShorts));
    } else {
      style.setProperty(names[0], String(S.videos));
      style.setProperty(names[1], String(S.videos));
      style.setProperty(names[2], String(S.posts));
      style.setProperty(names[3], String(S.shorts));
      style.setProperty(names[4], String(S.shorts));
    }
  }

  function refreshAll() {
    var grids = document.querySelectorAll("ytd-rich-grid-renderer");
    for (var i = 0; i < grids.length; i++) {
      setVars(grids[i]);
      var g = inst(grids[i]);
      try { if (typeof g.refreshGridLayout === "function") g.refreshGridLayout(); } catch (_) {}
    }
  }

  function patchGrid(proto) {
    if (proto.__ytspRowFixed) return;
    proto.__ytspRowFixed = true;
    var origCalc = proto.calcElementsPerRow;
    var origSlim = proto.calcMaxSlimElementsPerRow;
    var origRefresh = proto.refreshGridLayout;

    if (typeof origCalc === "function") {
      proto.calcElementsPerRow = function (itemWidth) {
        if (!active()) return origCalc.apply(this, arguments);
        if (itemWidth === 194) return cur.slimItemsPerRow;
        if (!cur.partial || itemWidth === 310) return cur.elementsPerRow;
        return origCalc.apply(this, arguments);
      };
    }
    if (typeof origSlim === "function") {
      proto.calcMaxSlimElementsPerRow = function () {
        if (!active() || cur.partial) return origSlim.apply(this, arguments);
        return cur.slimItemsPerRow;
      };
    }
    if (typeof origRefresh === "function") {
      proto.refreshGridLayout = function () {
        if (!active()) return origRefresh.apply(this, arguments);
        choose(this);
        var self = this;
        // YouTube writes these during the refresh; pin them to ours meanwhile.
        FIELDS.forEach(function (k) {
          Object.defineProperty(self, k, {
            get: function () { return cur[k]; },
            set: function () {},
            configurable: true,
            enumerable: true,
          });
        });
        try {
          return origRefresh.apply(this, arguments);
        } finally {
          FIELDS.forEach(function (k) {
            delete self[k];
            self[k] = cur[k];
          });
        }
      };
    }
  }

  function patchShelf(proto) {
    if (proto.__ytspRowFixed) return;
    proto.__ytspRowFixed = true;
    var orig = proto.refreshGridLayoutNew;
    if (typeof orig !== "function") return;
    // The shelf's own layout fights the CSS widths from row-fixer.js.
    proto.refreshGridLayoutNew = function () {
      if (active()) return;
      return orig.apply(this, arguments);
    };
  }

  function protoOf(tag) {
    return customElements.whenDefined(tag).then(function () {
      return inst(document.createElement(tag)).constructor.prototype;
    });
  }

  function whenRegistry() {
    if (typeof customElements !== "undefined") return Promise.resolve();
    return new Promise(function (resolve) {
      var t = setInterval(function () {
        if (typeof customElements !== "undefined") { clearInterval(t); resolve(); }
      }, 50);
    });
  }

  whenRegistry().then(function () {
    protoOf("ytd-rich-grid-renderer").then(patchGrid).catch(function () {});
    protoOf("ytd-rich-shelf-renderer").then(patchShelf).catch(function () {});
  });

  window.addEventListener(EVT_SETTINGS, function (e) {
    var next;
    try { next = JSON.parse(e.detail); } catch (_) { return; }
    if (!next || typeof next !== "object") return;
    var changed = JSON.stringify(next) !== JSON.stringify(S);
    S = next;
    if (changed) refreshAll();
  });
  window.dispatchEvent(new CustomEvent(EVT_REQUEST));
})();
