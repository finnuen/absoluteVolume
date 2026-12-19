/* absoluteVolume — isolated-world half.
 *
 * Two things live here: the main domain of this document, and the stored level
 * for it. Neither is visible to the page, and neither can be used by the page
 * world, so the result is published on a single attribute of <html>:
 *
 *     <html data-av-gain="0.42">
 *
 * src/volume.js (page world) reads that attribute and does the audio work.
 * An attribute, rather than a message, because the two worlds start in no
 * guaranteed order and an attribute can be read at any moment, including
 * before a listener exists.
 */
(() => {
  'use strict';
  if (window.__absoluteVolumeBridge) return;
  window.__absoluteVolumeBridge = true;

  const ATTRIBUTE = 'data-av-gain';

  const level = (value, fallback) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;

  let master = 1;
  let sites = Object.create(null);
  let domain = '';
  let published = null;

  try {
    // The level belongs to the page in the address bar, so a player embedded
    // from another host follows the page around it rather than that host.
    let topHost = '';
    try {
      topHost = window.top.location.hostname;
    } catch (_) {
      topHost = ''; // cross-origin frame
    }
    domain = globalThis.avDomain
      ? globalThis.avDomain.siteKeyForFrame(location.hostname, topHost, location.ancestorOrigins)
      : String(topHost || location.hostname || '').toLowerCase();
  } catch (_) {
    domain = '';
  }

  function effective() {
    return level(master, 1) * level(sites[domain], 1);
  }

  function publish() {
    const root = document.documentElement;
    if (!root) return;
    const gain = effective();
    if (gain === published && root.getAttribute(ATTRIBUTE) !== null) return;
    published = gain;
    root.setAttribute(ATTRIBUTE, String(gain));
  }

  function setSites(value) {
    sites = value && typeof value === 'object' ? value : Object.create(null);
  }

  function load() {
    try {
      const defaults = globalThis.avLevels ? globalThis.avLevels.storageDefaults() : { master: 1, sites: {} };
      chrome.storage.local.get(defaults, (got) => {
        if (chrome.runtime.lastError) return;
        master = level(got.master, 1);
        setSites(got.sites);
        published = null;
        publish();
      });
    } catch (_) {
      // Extension was reloaded or removed; this frame keeps whatever it had.
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let touched = false;
      if (changes.master) {
        master = level(changes.master.newValue, 1);
        touched = true;
      }
      if (changes.sites) {
        setSites(changes.sites.newValue);
        touched = true;
      }
      if (touched) publish();
    });
  } catch (_) {
    /* not our first rodeo */
  }

  load();
  window.addEventListener('pageshow', load);
  document.addEventListener('DOMContentLoaded', publish);
  window.addEventListener('load', publish);
})();
