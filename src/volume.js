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

  /** Below this a "video" is an ad slot or a tracking pixel, not a player. */
  const MIN_WIDTH = 120;
  const MIN_HEIGHT = 60;

  /** element -> the volumes and mute flags our writes left, oldest first */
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
      // Queued, not just remembered: two writes can land before either
      // volumechange is dispatched, and each event has to match its own write.
      // A single slot lets the second overwrite the first, and the leftover
      // event then looks like a change the page made.
      const queue = ownWrites.get(el) || [];
      queue.push({ volume: target, muted: el.muted });
      ownWrites.set(el, queue);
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
    for (let i = shadowRoots.length - 1; i >= 0; i--) {
      const root = shadowRoots[i];
      // A component that left the page must not be scanned forever.
      if (!root.host || !root.host.isConnected) {
        shadowRoots.splice(i, 1);
        continue;
      }
      scan(root);
    }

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
    const play = function play(...args) {
      try {
        applyTo(this);
      } catch (_) {
        /* the patch must never cost the page its playback */
      }
      return nativePlay.apply(this, args);
    };
    try {
      // Look like the original for anyone that inspects it.
      Object.defineProperty(play, 'name', { value: 'play', configurable: true });
      Object.defineProperty(play, 'length', { value: nativePlay.length, configurable: true });
    } catch (_) {
      /* cosmetic only */
    }
    mediaProto.play = play;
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
    updatePlaying();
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

    const queue = ownWrites.get(el);
    let record;
    if (queue && queue.length > 0) {
      record = queue.shift();
      if (queue.length === 0) ownWrites.delete(el);
    }
    if (record && Math.abs(readNative(el) - record.volume) <= 0.0005 && el.muted === record.muted) {
      event.stopImmediatePropagation();
      return;
    }

    // A page's own change, including a mute, can start or stop sound.
    updatePlaying();

    const want = wanted.get(el);
    const target = clamp01((want === undefined ? 1 : want) * gain);
    if (Math.abs(readNative(el) - target) <= 0.0005) return;

    // Written from somewhere our setter does not cover: take it as the page's
    // own volume and scale it again.
    wanted.set(el, clamp01(readNative(el)));
    applyTo(el);
  }

  // On window, the first stop of the capture path, so a page listener on
  // window capture still runs after ours rather than before. A shadow tree's
  // volumechange never gets here (the event is not composed) and is handled by
  // the listener watchShadow() puts on each root.
  window.addEventListener('volumechange', onVolumeChange, true);

  /* ---- what is playing, for the floating bar ------------------------------- */

  // The pill cannot see into shadow roots from the isolated world, so it does
  // not search for players at all: this script, which already knows every one
  // of them, publishes a single flag and the pill reads it.
  const PLAYING_ATTRIBUTE = 'data-av-playing';
  let playingPublished = null;
  let playingQueued = false;

  function isMakingSound(el) {
    if (el.paused || el.ended || el.muted || el.readyState < 2) return false;
    if (el instanceof HTMLVideoElement) {
      const rect = el.getBoundingClientRect();
      if (rect.width < MIN_WIDTH || rect.height < MIN_HEIGHT) return false;
    }
    return true;
  }

  function anyMakingSound() {
    for (const el of document.querySelectorAll('audio, video')) if (isMakingSound(el)) return true;
    for (const root of shadowRoots) {
      if (!root.host || !root.host.isConnected) continue;
      for (const el of root.querySelectorAll('audio, video')) if (isMakingSound(el)) return true;
    }
    for (const ref of known) {
      const el = ref.deref();
      if (el && isMakingSound(el)) return true;
    }
    return false;
  }

  function publishPlaying() {
    playingQueued = false;
    const root = document.documentElement;
    if (!root) return;
    const playing = anyMakingSound();
    if (playing === playingPublished && root.getAttribute(PLAYING_ATTRIBUTE) !== null) return;
    playingPublished = playing;
    root.setAttribute(PLAYING_ATTRIBUTE, playing ? '1' : '0');
  }

  /** Recomputes once per task, however many things changed in it. */
  function updatePlaying() {
    if (playingQueued) return;
    playingQueued = true;
    setTimeout(publishPlaying, 0);
  }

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
    updatePlaying();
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
  publishPlaying();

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
      updatePlaying();
    } catch (_) {
      /* keep the page alive no matter what */
    }
  }, 3000);

  function observeDocumentSafe() {
    if (observedDocumentElement !== document.documentElement) observeDocument();
  }
})();
