/**
 * Ko-fi support link: draws the cup into every [data-kofi] link and shakes it
 * whenever the link comes into view (each time the popup opens, each time the
 * settings page is scrolled to its end) and on hover. Styles: shared/kofi.css.
 */
(function () {
  "use strict";

  const HEART = "c-1.6-1.3-3.6-2.7-3.6-4.7a2 2 0 0 1 3.6-1.2 2 2 0 0 1 3.6 1.2c0 2-2 3.4-3.6 4.7z";
  const SMALL_HEART = "c-1-.8-2.2-1.7-2.2-2.9a1.2 1.2 0 0 1 2.2-.8 1.2 1.2 0 0 1 2.2 .8c0 1.2-1.2 2.1-2.2 2.9z";
  const HANDLE = "M22.5 15.5h1.8a3.4 3.4 0 0 1 0 6.8h-2.2";
  const CUP =
    '<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false">' +
      '<g class="kofi-steam"><path d="M10.5 8.5c-1.4-1.6 1.4-2.9 0-4.6"/><path d="M16.5 8.5c-1.4-1.6 1.4-2.9 0-4.6"/></g>' +
      `<g><path class="kofi-pop" d="M8 12${SMALL_HEART}"/><path class="kofi-pop" d="M14 12${SMALL_HEART}"/><path class="kofi-pop" d="M20 12${SMALL_HEART}"/></g>` +
      '<g class="kofi-mug">' +
        `<path class="kofi-handle" d="${HANDLE}"/><path class="kofi-handle-in" d="${HANDLE}"/>` +
        '<path class="kofi-body" d="M4.5 12h18v10.5a5.5 5.5 0 0 1-5.5 5.5h-7a5.5 5.5 0 0 1-5.5-5.5z"/>' +
        `<path class="kofi-heart" d="M13.5 23.6${HEART}"/>` +
      "</g>" +
    "</svg>";

  // Long enough for the popup to finish opening before the cup moves.
  const SHAKE_DELAY_MS = 300;
  // Covers the longest animation in kofi.css (steam, 1.3s; last heart, 1.37s).
  const SHAKE_MS = 1400;

  document.querySelectorAll("[data-kofi]").forEach((link) => {
    const cup = new DOMParser().parseFromString(CUP, "text/html").body.firstChild;
    link.querySelector(".kofi-cup").replaceChildren(cup);

    let delay = 0;
    const shake = () => {
      if (link.classList.contains("is-shaking")) return;
      link.classList.add("is-shaking");
      setTimeout(() => link.classList.remove("is-shaking"), SHAKE_MS);
    };

    link.addEventListener("mouseenter", shake);
    new IntersectionObserver((entries) => {
      clearTimeout(delay);
      if (entries[entries.length - 1].isIntersecting) delay = setTimeout(shake, SHAKE_DELAY_MS);
    }, { threshold: 0.6 }).observe(link);
  });
})();
