/**
 * shared/dgg-session.js — destiny.gg session-cookie eligibility + propagation.
 *
 * The chat authenticates once, at its connection handshake, using whatever
 * cookies that connection carries.  destiny.gg sets its session cookies without
 * a SameSite attribute, so Chrome treats them as Lax and refuses to send them
 * from a cross-site frame — which is exactly what the dgg tab's iframe is when
 * it sits under youtube.com.  Rewriting such a cookie with `SameSite=None;
 * Secure` makes it eligible again, but the rewritten cookie has to exist in the
 * cookie jar the frame actually reads.  When the profile blocks third-party
 * cookies that jar is partitioned by top-level site, so a copy must be written
 * there too — ideally by the frame's own document, which can only ever write
 * into the jar it reads.
 *
 * This module is pure logic.  It never touches chrome.*, never logs, and never
 * reports a cookie value: everything here is about identity, eligibility and
 * counts.  The one payload that carries values is `frameCookiePayloadFrom`,
 * which is handed straight back to the frame's own document and only ever for
 * cookies that are not httpOnly (the frame's page can already read those).
 *
 * Loaded by:
 *   - background.js            (service worker, via importScripts)
 *   - content/dgg-frame.js     (inside the destiny.gg chat iframe)
 *   - content/dgg.js           (the YouTube page, to gate the iframe load)
 * Exercised by tests/layout-scoping.test.js.
 */
(function (global) {
  "use strict";

  /** Registrable domain the chat session lives on. */
  var DGG_DOMAIN = "destiny.gg";

  /** chrome.cookies' name for a cookie sent on cross-site requests. */
  var SAME_SITE_NONE = "no_restriction";

  function lower(value) {
    return String(value == null ? "" : value).toLowerCase();
  }

  function stripLeadingDot(domain) {
    return typeof domain === "string" && domain.charAt(0) === "." ? domain.slice(1) : String(domain || "");
  }

  /** True when `host` is destiny.gg or a subdomain of it. */
  function isDestinyHost(host) {
    var h = lower(stripLeadingDot(host));
    return h === DGG_DOMAIN ||
      (h.length > DGG_DOMAIN.length + 1 &&
        h.slice(-(DGG_DOMAIN.length + 1)) === "." + DGG_DOMAIN);
  }

  function isDestinyCookie(cookie) {
    return !!cookie && isDestinyHost(cookie.domain);
  }

  /**
   * Only Secure cookies can be made cross-site eligible: Chrome rejects
   * `SameSite=None` without `Secure`, and an insecure cookie cannot be sent
   * from a cross-site frame regardless.  Never fabricate a Secure cookie.
   */
  function isEligible(cookie) {
    return !!cookie && cookie.secure === true;
  }

  /** True for cookies that a cross-site frame would currently not receive. */
  function needsCrossSiteRewrite(cookie) {
    return isEligible(cookie) && cookie.sameSite !== SAME_SITE_NONE;
  }

  /**
   * The URL a `chrome.cookies.set` call should be scoped to.  Host-only
   * cookies keep their exact host; domain cookies use the registrable host
   * (the leading dot moves to the `domain` member instead).
   */
  function cookieUrl(cookie) {
    var host = lower(stripLeadingDot(cookie && cookie.domain));
    var path = cookie && typeof cookie.path === "string" && cookie.path.charAt(0) === "/"
      ? cookie.path
      : "/";
    return "https://" + host + path;
  }

  /**
   * Build the `chrome.cookies.set` details that re-issue one cookie as
   * cross-site eligible while preserving its identity exactly:
   * name, value, host-only vs domain scope, path, httpOnly and expiry.
   *
   * Returns null when the cookie cannot be made eligible — we would rather
   * leave it alone than change what it means.
   *
   * @param {object} cookie  a Cookie from chrome.cookies
   * @param {{ partitionKey?: object }} [options]
   */
  function setDetailsFor(cookie, options) {
    options = options || {};
    if (!isEligible(cookie) || typeof cookie.name !== "string") return null;

    var details = {
      name: cookie.name,
      value: typeof cookie.value === "string" ? cookie.value : "",
      path: typeof cookie.path === "string" && cookie.path ? cookie.path : "/",
      url: cookieUrl(cookie),
      secure: true,
      httpOnly: cookie.httpOnly === true,
      sameSite: SAME_SITE_NONE,
    };

    // Omitting `domain` is what keeps a host-only cookie host-only.
    if (cookie.hostOnly !== true && cookie.domain) details.domain = cookie.domain;
    if (typeof cookie.expirationDate === "number" && isFinite(cookie.expirationDate)) {
      details.expirationDate = cookie.expirationDate;
    }
    if (typeof cookie.storeId === "string" && cookie.storeId) details.storeId = cookie.storeId;
    if (options.partitionKey) details.partitionKey = options.partitionKey;
    return details;
  }

  /** Two cookies describe the same slot when name + scope + path agree. */
  function sameCookieIdentity(a, b) {
    if (!a || !b) return false;
    return a.name === b.name &&
      lower(stripLeadingDot(a.domain)) === lower(stripLeadingDot(b.domain)) &&
      (a.hostOnly === true) === (b.hostOnly === true) &&
      (a.path || "/") === (b.path || "/");
  }

  /**
   * Plan a sync without performing it.
   *
   * @param {Array} sources  cookies read from the *authentic* jar (the user's
   *   normal destiny.gg session).  Partitioned cookies are ignored: a copy
   *   that only exists inside the panel must never become the source of truth.
   * @param {Array} jars     [{ partitionKey: null | {topLevelSite}, cookies }]
   *   `partitionKey: null` is the unpartitioned jar; the others are the
   *   partitioned jars the frame might be reading from.
   * @returns {{ found: number, actions: Array, changed: boolean }}
   */
  function planSessionSync(sources, jars) {
    var src = (sources || []).filter(function (cookie) {
      return isDestinyCookie(cookie) && !cookie.partitionKey && isEligible(cookie);
    });
    var actions = [];

    (jars || []).forEach(function (jar) {
      var existing = jar && Array.isArray(jar.cookies) ? jar.cookies : [];
      var partitionKey = jar && jar.partitionKey ? jar.partitionKey : null;

      src.forEach(function (cookie) {
        var match = null;
        for (var i = 0; i < existing.length; i++) {
          if (sameCookieIdentity(existing[i], cookie)) { match = existing[i]; break; }
        }
        var sameValue = !!match && match.value === cookie.value;
        var alreadyEligible = !!match && match.sameSite === SAME_SITE_NONE && match.secure === true;
        if (sameValue && alreadyEligible) return; // this jar already holds the good cookie

        var details = setDetailsFor(cookie, partitionKey ? { partitionKey: partitionKey } : null);
        if (!details) return;
        actions.push({
          kind: partitionKey ? "copy" : "rewrite",
          cookie: cookie,
          jar: jar,
          details: details,
        });
      });
    });

    return { found: src.length, actions: actions, changed: actions.length > 0 };
  }

  /**
   * Whether an unprepared dgg frame should be reloaded once so it can
   * handshake again with the fixed cookies.
   *
   *   - a chat we prepared before it loaded is never touched
   *   - a chat is reloaded at most once, ever
   *   - if the cookies could not be fixed there is nothing to gain, so the
   *     chat is left readable instead of being disturbed
   *   - if nothing needed changing the chat already worked, so leave it alone
   *
   * @returns {"reload"|"none"}
   */
  function decideFrameReload(state) {
    state = state || {};
    if (state.reloaded === true) return "none";
    if (state.prepared === true) return "none";
    if (state.syncOk !== true) return "none";
    if (state.changed !== true) return "none";
    return "reload";
  }

  /**
   * Can this frame's own document reproduce the cookie faithfully?
   * httpOnly cookies are out (the document cannot write them, and their value
   * must not be handed to a scripting context); a host-only cookie can only be
   * written from its own host, since writing it anywhere else would mint a new
   * cookie rather than copy the existing one.
   */
  function frameWritableCookie(cookie, frameHost) {
    if (!cookie || typeof cookie.name !== "string") return false;
    if (cookie.httpOnly === true) return false;
    if (!isEligible(cookie)) return false;

    var host = lower(stripLeadingDot(frameHost));
    if (!host) return false;

    if (cookie.hostOnly === true) return lower(stripLeadingDot(cookie.domain)) === host;

    var d = lower(stripLeadingDot(cookie.domain));
    return host === d ||
      (host.length > d.length && host.slice(-(d.length + 1)) === "." + d);
  }

  /**
   * Serialize a cookie for `document.cookie` in the frame, adding the
   * eligibility attributes while keeping the scope intact.  Values are written
   * verbatim so the stored value is byte-for-byte the user's real session.
   */
  function serializeDocumentCookie(cookie, frameHost) {
    if (!frameWritableCookie(cookie, frameHost)) return null;

    var parts = [cookie.name + "=" + (typeof cookie.value === "string" ? cookie.value : "")];
    if (cookie.hostOnly !== true && cookie.domain) parts.push("Domain=" + cookie.domain);
    parts.push("Path=" + (typeof cookie.path === "string" && cookie.path ? cookie.path : "/"));
    if (typeof cookie.expirationDate === "number" && isFinite(cookie.expirationDate)) {
      parts.push("Expires=" + new Date(cookie.expirationDate * 1000).toUTCString());
    }
    parts.push("SameSite=None");
    parts.push("Secure");
    return parts.join("; ");
  }

  /**
   * Candidate `topLevelSite` values for a top-level page URL.  Chrome keys
   * partitioned cookies by the site (scheme + registrable domain), but the
   * exact host is accepted by some versions, so both are offered and the
   * caller tolerates whichever the browser rejects.
   */
  function partitionCandidates(topLevelUrl) {
    var out = [];
    var host = "";
    try {
      host = new URL(topLevelUrl).hostname;
    } catch (_) {
      var m = String(topLevelUrl || "").match(/^[a-z]+:\/\/([^/?#]+)/i);
      host = m ? m[1].split(":")[0] : "";
    }
    host = lower(host);
    if (!host) return out;

    out.push("https://" + host);
    var parts = host.split(".");
    if (parts.length > 2) {
      var site = "https://" + parts.slice(-2).join(".");
      if (out.indexOf(site) === -1) out.push(site);
    }
    return out;
  }

  /**
   * Should a `chrome.cookies.onChanged` event trigger another sync?
   * Re-issuing the site's cookies is one of the things that fires this event,
   * so anything already eligible (including our own writes and every
   * partitioned copy) has to be filtered out to keep the loop closed.
   */
  function isSessionCookieChange(change) {
    if (!change || change.removed === true) return false;
    var cookie = change.cookie;
    if (!isDestinyCookie(cookie)) return false;
    if (cookie.partitionKey) return false; // panel-local copy, not the source of truth
    if (!isEligible(cookie)) return false;
    return cookie.sameSite !== SAME_SITE_NONE;
  }

  /**
   * The non-httpOnly slice of the authentic session, for the frame's own
   * document to write.  This is the only place a value crosses a message
   * boundary, and only for cookies the frame's page could already read.
   */
  function frameCookiePayloadFrom(sources) {
    return (sources || []).filter(function (cookie) {
      return isDestinyCookie(cookie) &&
        !cookie.partitionKey &&
        isEligible(cookie) &&
        cookie.httpOnly !== true;
    }).map(function (cookie) {
      return {
        name: cookie.name,
        value: typeof cookie.value === "string" ? cookie.value : "",
        domain: cookie.domain,
        path: typeof cookie.path === "string" && cookie.path ? cookie.path : "/",
        hostOnly: cookie.hostOnly === true,
        secure: true,
        httpOnly: false,
        sameSite: SAME_SITE_NONE,
        expirationDate: typeof cookie.expirationDate === "number" ? cookie.expirationDate : undefined,
        storeId: cookie.storeId,
      };
    });
  }

  /** Reduce sync state to diagnostics: booleans and counts only. */
  function summaryOf(state) {
    state = state || {};
    return {
      ok: state.ok === true,
      found: Number(state.found) || 0,
      rewrote: Number(state.rewrote) || 0,
      copied: Number(state.copied) || 0,
      failed: Number(state.failed) || 0,
      changed: state.changed === true,
    };
  }

  global.YTSPDggSession = {
    DGG_DOMAIN: DGG_DOMAIN,
    SAME_SITE_NONE: SAME_SITE_NONE,
    isDestinyHost: isDestinyHost,
    isDestinyCookie: isDestinyCookie,
    isEligible: isEligible,
    needsCrossSiteRewrite: needsCrossSiteRewrite,
    cookieUrl: cookieUrl,
    setDetailsFor: setDetailsFor,
    sameCookieIdentity: sameCookieIdentity,
    planSessionSync: planSessionSync,
    decideFrameReload: decideFrameReload,
    frameWritableCookie: frameWritableCookie,
    serializeDocumentCookie: serializeDocumentCookie,
    partitionCandidates: partitionCandidates,
    isSessionCookieChange: isSessionCookieChange,
    frameCookiePayloadFrom: frameCookiePayloadFrom,
    summaryOf: summaryOf,
  };
})(typeof globalThis !== "undefined" ? globalThis : (typeof self !== "undefined" ? self : window));
