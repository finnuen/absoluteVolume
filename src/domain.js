/* absoluteVolume — the key a site's level is stored under.
 *
 * That key is the hostname exactly as the address bar shows it:
 * music.youtube.com and www.youtube.com are two sites with two levels. Nothing
 * is collapsed onto a main domain, so a level set for youtube.com stays on
 * youtube.com and never reaches its subdomains.
 *
 * Loaded as a plain script by the popup and by the isolated content script, so
 * both sides compute the key from one rule and a level cannot land on the wrong
 * site.
 */
(function () {
  'use strict';
  if (globalThis.avDomain) return;

  /** The key for a hostname: lowercased, without a trailing dot. */
  function siteKey(hostname) {
    if (!hostname) return '';
    let host = String(hostname).trim().toLowerCase();
    while (host.length > 0 && host.charCodeAt(host.length - 1) === 46 /* . */) host = host.slice(0, -1);
    return host;
  }

  /** The key for a URL, or '' for anything that is not http(s). */
  function siteOfUrl(url) {
    if (typeof url !== 'string' || !url) return '';
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      return siteKey(parsed.hostname);
    } catch (_) {
      return '';
    }
  }

  /**
   * The key for a frame: the page the user is on, which is the top of the frame
   * chain, not the host a player happens to be served from. An embedded player
   * therefore follows the page it is embedded in, which is the site the user
   * thinks they are adjusting.
   *
   * `own` is the frame's hostname, `top` the top-level hostname when the frame
   * can read it (same origin), and `ancestors` its location.ancestorOrigins for
   * the cross-origin case, where the last entry is the top of the chain.
   */
  function siteKeyForFrame(own, top, ancestors) {
    const direct = siteKey(top);
    if (direct) return direct;

    if (ancestors && ancestors.length > 0) {
      for (let i = ancestors.length - 1; i >= 0; i--) {
        const origin = ancestors[i];
        if (!origin || origin === 'null') continue;
        try {
          const host = new URL(origin).hostname;
          if (host) return siteKey(host);
        } catch (_) {
          /* not a parseable origin; try the next one down */
        }
      }
    }

    return siteKey(own);
  }

  globalThis.avDomain = { siteKey, siteOfUrl, siteKeyForFrame };
})();
