/* absoluteVolume — page-world half.
 *
 * Scales every media element's volume without the page noticing: the page keeps
 * its own slider at whatever it sets, and the level chosen for the site (times
 * the master level) multiplies on top. Nothing else is routed or re-connected,
 * so no player can be silenced by the extension.
 *
 * This lives in the page's world on purpose. A patch made from an isolated
 * content script only affects that script's copy of the prototypes; the page's
 * own scripts would not see it. The level arrives as the data-av-gain attribute
 * written by src/bridge.js.
 *
 *   effective = page volume * gain
 *   el.volume = 0.6              -> page volume 0.6, native 0.6 * gain
 *   el.volume                    -> 0.6, so the page's slider stays honest
 */
(() => {
  'use strict';
  if (globalThis.__absoluteVolumePage) return;
  Object.defineProperty(globalThis, '__absoluteVolumePage', { value: true, enumerable: false });

  const ATTRIBUTE = 'data-av-gain';

  if (typeof HTMLMediaElement !== 'function') return;
  const mediaProto = HTMLMediaElement.prototype;
  const nativeVolume = Object.getOwnPropertyDescriptor(mediaProto, 'volume');
  if (!nativeVolume || typeof nativeVolume.get !== 'function' || typeof nativeVolume.set !== 'function') return;
  const nativePlay = mediaProto.play;

  /** element -> the volume the page believes it set (0..1) */
  const wanted = new WeakMap();

  /** Every media element seen, including ones never inserted into the DOM. */
  const known = [];
  const knownSet = new WeakSet();

  /** Shadow roots we were able to observe; querySelector on a document cannot see them. */
  const shadowRoots = [];
  const watchedRoots = new WeakSet();

  /** master * this site, 0..1, from data-av-gain */
  let gain = 1;
  let observedDocumentElement = null;
  let attributeObserver = null;

  /** element -> the volume and mute flag a write of ours put there */
  const ownWrites = new WeakMap();

  const clamp01 = (n) => (n < 0 ? 0 : n > 1 ? 1 : n);

  const readNative = (el) => {
    try {
      return nativeVolume.get.call(el);
    } catch (_) {
      return 1;
    }
  };

  const writeNative = (el, value) => {
    try {
      nativeVolume.set.call(el, value);
    } catch (_) {
      /* some DRM elements refuse; nothing to do about it */
    }
  };

  function remember(el) {
    if (knownSet.has(el)) return;
    knownSet.add(el);
    known.push(new WeakRef(el));
  }

  function applyTo(el) {
    if (!(el instanceof HTMLMediaElement)) return;
    remember(el);

    let want = wanted.get(el);
    if (want === undefined) {
      // First sighting: whatever the element carries is the page's own volume.
      // In the normal case our script ran before the element existed, so 1.
      want = clamp01(readNative(el));
      wanted.set(el, want);
    }

    const target = clamp01(want * gain);
    if (Math.abs(readNative(el) - target) > 0.0005) {
      // Remembered so the volumechange this causes can be kept out of the
      // page's hands: a player that reacts to any volume change of its own
      // would otherwise re-apply whatever mute it last saw.
      ownWrites.set(el, { volume: target, muted: el.muted });
      writeNative(el, target);
    }
  }

  function scan(root) {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    let nodes;
    try {
      nodes = root.querySelectorAll('audio, video');
    } catch (_) {
      return;
    }
    for (let i = 0; i < nodes.length; i++) applyTo(nodes[i]);
  }

  function applyAll() {
    scan(document);
    for (let i = 0; i < shadowRoots.length; i++) scan(shadowRoots[i]);

    // Elements that no query can reach: new Audio(), or a detached <video>.
    for (let i = known.length - 1; i >= 0; i--) {
      const el = known[i].deref();
      if (!el) known.splice(i, 1);
      else applyTo(el);
    }
  }

  function readGain() {
    const root = document.documentElement;
    if (!root) return gain;
    const raw = root.getAttribute(ATTRIBUTE);
    if (raw === null) return gain;
    const value = Number(raw);
    return Number.isFinite(value) ? clamp01(value) : gain;
  }

  function bind() {
    const root = document.documentElement;
    if (!root) return;

    if (root !== observedDocumentElement) {
      observedDocumentElement = root;
      if (attributeObserver) attributeObserver.disconnect();
      attributeObserver = new MutationObserver(() => {
        const next = readGain();
        if (next === gain) return;
        gain = next;
        applyAll();
      });
      attributeObserver.observe(root, { attributes: true, attributeFilter: [ATTRIBUTE] });
    }

    const next = readGain();
    if (next !== gain) {
      gain = next;
      applyAll();
    }
  }

  /* ---- the patch the page actually meets ------------------------------- */

  Object.defineProperty(mediaProto, 'volume', {
    configurable: true,
    enumerable: nativeVolume.enumerable,
    get() {
      const want = wanted.get(this);
      return want === undefined ? readNative(this) : want;
    },
    set(value) {
      const number = Number(value);
      if (!Number.isFinite(number)) {
        writeNative(this, value);
        return;
      }
      const want = clamp01(number);
      wanted.set(this, want);
      remember(this);
      writeNative(this, want * gain);
    },
  });

  if (typeof nativePlay === 'function') {
    mediaProto.play = function play(...args) {
      try {
        applyTo(this);
      } catch (_) {
        /* the patch must never cost the page its playback */
      }
      return nativePlay.apply(this, args);
    };
  }

  const nativeAttachShadow = Element.prototype.attachShadow;
  if (typeof nativeAttachShadow === 'function') {
    Element.prototype.attachShadow = function attachShadow(init) {
      const root = nativeAttachShadow.call(this, init);
      try {
        watchShadow(root);
        scan(root);
      } catch (_) {
        /* shadowness is a nice-to-have here */
      }
      return root;
    };
  }

  function watchShadow(root) {
    if (!root || watchedRoots.has(root)) return;
    watchedRoots.add(root);
    shadowRoots.push(root);
    // volumechange does not leave a shadow tree, so the root needs its own
    // listener for the events the document never sees.
    root.addEventListener('volumechange', onVolumeChange, true);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const added = record.addedNodes;
        for (let i = 0; i < added.length; i++) {
          const node = added[i];
          if (!node || node.nodeType !== 1) continue;
          if (node instanceof HTMLMediaElement) applyTo(node);
          else scan(node);
        }
      }
    });
    observer.observe(root, { childList: true, subtree: true });
  }

  /* ---- discovery ------------------------------------------------------- */

  const onMediaEvent = (event) => {
    const el = event.target;
    if (el instanceof HTMLMediaElement) applyTo(el);
  };

  document.addEventListener('play', onMediaEvent, true);
  document.addEventListener('playing', onMediaEvent, true);
  document.addEventListener('loadedmetadata', onMediaEvent, true);
  document.addEventListener('canplay', onMediaEvent, true);
  document.addEventListener('loadstart', onMediaEvent, true);

  /**
   * A volume change we made to apply the user's level is not the page's
   * business. Some players treat any volumechange as a cue to re-apply their
   * own state, and that state can still say "muted" long after the user
   * unmuted — which silences the element the moment a slider moves. A page's
   * own changes are never swallowed, only the ones we made ourselves.
   */
  function onVolumeChange(event) {
    const el = event.target;
    if (!(el instanceof HTMLMediaElement)) return;

    const own = ownWrites.get(el);
    if (own !== undefined) {
      ownWrites.delete(el);
      const untouched = Math.abs(readNative(el) - own.volume) <= 0.0005 && el.muted === own.muted;
      if (untouched) {
        event.stopImmediatePropagation();
        return;
      }
    }

    const want = wanted.get(el);
    const target = clamp01((want === undefined ? 1 : want) * gain);
    if (Math.abs(readNative(el) - target) <= 0.0005) return;

    // Written from somewhere our setter does not cover: take it as the page's
    // own volume and scale it again.
    wanted.set(el, clamp01(readNative(el)));
    applyTo(el);
  }

  document.addEventListener('volumechange', onVolumeChange, true);

  const documentObserver = new MutationObserver((records) => {
    for (const record of records) {
      const added = record.addedNodes;
      for (let i = 0; i < added.length; i++) {
        const node = added[i];
        if (!node || node.nodeType !== 1) continue;
        if (node instanceof HTMLMediaElement) applyTo(node);
        else scan(node);
      }
    }
  });

  let observedTree = null;

  function observeDocument() {
    const target = document.documentElement || document;
    if (target === observedTree) return;
    observedTree = target;
    try {
      documentObserver.disconnect();
      documentObserver.observe(target, { childList: true, subtree: true });
    } catch (_) {
      observedTree = null; // nothing to observe yet; the sweep retries
    }
  }

  /* ---- start ----------------------------------------------------------- */

  gain = readGain();
  observeDocument();
  bind();
  scan(document);

  document.addEventListener('DOMContentLoaded', () => {
    bind();
    observeDocument();
    applyAll();
  });
  window.addEventListener('load', () => {
    bind();
    applyAll();
  });
  window.addEventListener('pageshow', () => {
    bind();
    applyAll();
  });

  // Safety net for anything the hooks above cannot see. A media selector is
  // cheap even on a heavy page.
  setInterval(() => {
    try {
      observeDocumentSafe();
      bind();
      applyAll();
    } catch (_) {
      /* keep the page alive no matter what */
    }
  }, 3000);

  function observeDocumentSafe() {
    if (observedDocumentElement !== document.documentElement) observeDocument();
  }
})();
