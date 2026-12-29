/**
 * shared/tab-sort.js — drag-to-reorder for the tab lists.
 *
 * One implementation for the popup's Tabs list and for both lists on the
 * Settings page (channel layouts and presets).  The pages build the rows; this
 * only needs them to be direct children of the list, each with `data-tab`.
 *
 *   attach(list, { onMove(from, to) })   wire a list up once
 *   rebuild(list, fn)                    run fn (which rebuilds the rows) safely:
 *                                        waits for a drag in progress, and puts
 *                                        keyboard focus back where it was
 *   makeGrip(label)                      the handle; also takes the arrow keys
 *
 * Nothing moves in the DOM while dragging: every row keeps its place and is
 * shifted with a transform, so the slots measured at the start stay valid for
 * any grid, one column or several.  The new order
 * is handed to onMove only once the row has landed.
 */
(function (global) {
  "use strict";

  /** Pointer travel that turns a press into a drag, so a click stays a click. */
  var DRAG_THRESHOLD = 4;
  var SETTLE_MS = 160;
  /** Never start a drag from a control that has its own job. */
  var CONTROLS = "input, select, a, label, button:not(.tab-grip)";

  /** list → { onMove, drag, waiting } */
  var lists = new WeakMap();

  function rowsOf(list) {
    return Array.prototype.filter.call(list.children, function (row) {
      return row.dataset && row.dataset.tab;
    });
  }

  function reducedMotion() {
    try { return global.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (_) { return false; }
  }

  /** The row at `from`, placed at `to`; everything between closes the gap. */
  function indexAfterMove(index, from, to) {
    if (index === from) return to;
    if (from < to && index > from && index <= to) return index - 1;
    if (from > to && index >= to && index < from) return index + 1;
    return index;
  }

  function move(order, from, to) {
    var next = order.slice();
    if (from < 0 || from >= next.length || to < 0 || to >= next.length) return next;
    next.splice(to, 0, next.splice(from, 1)[0]);
    return next;
  }

  function begin(list, entry, row, event) {
    var rows = rowsOf(list);
    var box = list.getBoundingClientRect();
    entry.drag = {
      row: row,
      rows: rows,
      from: rows.indexOf(row),
      to: rows.indexOf(row),
      pointerId: event.pointerId,
      // Slot positions are kept relative to the list, so the page may scroll
      // underneath the drag without throwing the maths off.
      slots: rows.map(function (r) {
        var rect = r.getBoundingClientRect();
        return { x: rect.left - box.left, y: rect.top - box.top, w: rect.width, h: rect.height };
      }),
      grabX: event.clientX - box.left,
      grabY: event.clientY - box.top,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
  }

  function activate(list, drag) {
    drag.active = true;
    list.classList.add("sorting");
    drag.row.classList.add("dragging");
    try { list.setPointerCapture(drag.pointerId); } catch (_) {}
  }

  function place(drag, dx, dy) {
    drag.rows.forEach(function (row, index) {
      var slot = drag.slots[index];
      var at = indexAfterMove(index, drag.from, drag.to);
      if (index === drag.from) {
        row.style.transform = "translate(" + dx + "px, " + dy + "px)";
      } else {
        var target = drag.slots[at];
        var x = target.x - slot.x;
        var y = target.y - slot.y;
        row.style.transform = x || y ? "translate(" + x + "px, " + y + "px)" : "";
      }
      row.dataset.pos = String(at + 1);
    });
  }

  function onMove(list, entry, event) {
    var drag = entry.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.active) {
      if (Math.abs(event.clientX - drag.startX) < DRAG_THRESHOLD &&
          Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD) return;
      activate(list, drag);
    }
    event.preventDefault();

    var box = list.getBoundingClientRect();
    var home = drag.slots[drag.from];
    // The row follows the pointer but never leaves the list.
    var x = Math.max(0, Math.min(box.width - home.w, home.x + (event.clientX - box.left - drag.grabX)));
    var y = Math.max(0, Math.min(box.height - home.h, home.y + (event.clientY - box.top - drag.grabY)));

    // It belongs to whichever slot its middle is closest to.
    var best = drag.from;
    var bestDistance = Infinity;
    drag.slots.forEach(function (slot, index) {
      var ddx = (slot.x + slot.w / 2) - (x + home.w / 2);
      var ddy = (slot.y + slot.h / 2) - (y + home.h / 2);
      var distance = ddx * ddx + ddy * ddy;
      if (distance < bestDistance) { bestDistance = distance; best = index; }
    });
    drag.to = best;
    place(drag, x - home.x, y - home.y);
  }

  function clear(list, entry) {
    var drag = entry.drag;
    entry.drag = null;
    if (!drag) return;
    list.classList.remove("sorting");
    list.classList.remove("settling");
    drag.row.classList.remove("dragging");
    drag.rows.forEach(function (row, index) {
      row.style.transform = "";
      row.dataset.pos = String(index + 1);
    });
    try { list.releasePointerCapture(drag.pointerId); } catch (_) {}
  }

  function finish(list, entry, commit) {
    var drag = entry.drag;
    if (!drag || drag.settling) return;
    if (!drag.active) { entry.drag = null; return; }
    drag.settling = true;
    if (!commit) drag.to = drag.from;

    var home = drag.slots[drag.from];
    var landing = drag.slots[drag.to];
    list.classList.add("settling");
    place(drag, landing.x - home.x, landing.y - home.y);

    setTimeout(function () {
      var from = drag.from;
      var to = drag.to;
      var waiting = entry.waiting;
      entry.waiting = null;
      clear(list, entry);
      if (from !== to) entry.onMove(from, to);
      else if (waiting) waiting();
    }, reducedMotion() ? 0 : SETTLE_MS);
  }

  function attach(list, options) {
    if (!list || lists.has(list) || typeof list.getBoundingClientRect !== "function") return;
    var entry = { onMove: options.onMove, drag: null, waiting: null };
    lists.set(list, entry);

    list.addEventListener("pointerdown", function (event) {
      if (event.button !== 0 || entry.drag) return;
      if (event.target.closest(CONTROLS)) return;
      var row = event.target.closest("[data-tab]");
      if (!row || row.parentNode !== list) return;
      begin(list, entry, row, event);
    });
    list.addEventListener("pointermove", function (event) { onMove(list, entry, event); });
    list.addEventListener("pointerup", function (event) {
      if (entry.drag && event.pointerId === entry.drag.pointerId) finish(list, entry, true);
    });
    list.addEventListener("pointercancel", function () { finish(list, entry, false); });
    // A press that leaves the list before it became a drag is not one.
    list.addEventListener("pointerleave", function () {
      if (entry.drag && !entry.drag.active) entry.drag = null;
    });
    global.addEventListener("keydown", function (event) {
      if (event.key !== "Escape" || !entry.drag || !entry.drag.active) return;
      event.preventDefault();
      finish(list, entry, false);
    }, true);

    // The handle doubles as the keyboard route: focus it, then arrow the row.
    list.addEventListener("keydown", function (event) {
      if (!event.target.classList || !event.target.classList.contains("tab-grip")) return;
      var rows = rowsOf(list);
      var from = rows.indexOf(event.target.closest("[data-tab]"));
      var to = from;
      if (event.key === "ArrowUp" || event.key === "ArrowLeft") to = from - 1;
      else if (event.key === "ArrowDown" || event.key === "ArrowRight") to = from + 1;
      else if (event.key === "Home") to = 0;
      else if (event.key === "End") to = rows.length - 1;
      else return;
      event.preventDefault();
      if (from === -1 || to < 0 || to >= rows.length || to === from || entry.drag) return;
      entry.onMove(from, to);
    });
  }

  function rebuild(list, fn) {
    var entry = lists.get(list);
    if (entry && entry.drag && entry.drag.active) {
      entry.waiting = function () { rebuild(list, fn); };
      return;
    }
    if (entry) entry.drag = null;

    var focused = list.ownerDocument ? list.ownerDocument.activeElement : null;
    var row = focused && focused !== list && list.contains(focused) ? focused.closest("[data-tab]") : null;
    var tab = row ? row.dataset.tab : null;
    var control = tab ? focused.dataset.ctl : null;

    fn();

    if (!tab || !control) return;
    var again = rowsOf(list).filter(function (r) { return r.dataset.tab === tab; })[0];
    if (!again) return;
    var next = again.querySelector('[data-ctl="' + control + '"]');
    // ↑ on the row that just reached the top is disabled; the handle is not.
    if (!next || next.disabled) next = again.querySelector('[data-ctl="grip"]');
    if (next) next.focus({ preventScroll: true });
  }

  function makeGrip(label) {
    var grip = document.createElement("button");
    grip.type = "button";
    grip.className = "tab-grip";
    grip.dataset.ctl = "grip";
    grip.title = "Drag to reorder";
    grip.setAttribute("aria-label", "Reorder " + label + " — drag, or use the arrow keys");
    grip.innerHTML =
      '<svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true">' +
      '<circle cx="2.5" cy="2.5" r="1.2"/><circle cx="7.5" cy="2.5" r="1.2"/>' +
      '<circle cx="2.5" cy="7" r="1.2"/><circle cx="7.5" cy="7" r="1.2"/>' +
      '<circle cx="2.5" cy="11.5" r="1.2"/><circle cx="7.5" cy="11.5" r="1.2"/></svg>';
    return grip;
  }

  global.YTSPTabSort = { attach: attach, rebuild: rebuild, makeGrip: makeGrip, move: move };
})(typeof globalThis !== "undefined" ? globalThis : window);
