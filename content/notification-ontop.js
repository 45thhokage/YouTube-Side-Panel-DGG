/** Keep open YouTube dropdowns above the extension's tab bar. */
(function () {
  "use strict";

  var style = document.createElement("style");
  style.id = "ytsp-popup-stacking";
  // YouTube can mount the account menu before its dropdown is opened.
  // Raising menu renderers unconditionally exposes that startup content.
  // Lift only the open dropdown and its stacking container; leave YouTube
  // in control of menu visibility. CSS also handles newly created dropdowns.
  style.textContent = `
    body[ytsp-active] ytd-popup-container:has(tp-yt-iron-dropdown[opened]),
    body[ytsp-active] ytd-popup-container tp-yt-iron-dropdown[opened] {
      z-index: 2147483647 !important;
    }
  `;
  document.documentElement.appendChild(style);
})();
