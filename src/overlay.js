/* absoluteVolume — the floating bar.
 *
 * A small pill: a move handle, a divider and the page's level as a percentage.
 * The percentage is the slider: dragging it sideways changes the level, and
 * the step follows the level (src/levels.js, autoScaleFor), so coarse far from
 * zero and fine near it. It is always on screen in the page you are looking at,
 * and in a frame only while something plays there, which the page-world patch
 * reports as data-av-playing - this script never searches for players.
 *
 * Draggable, and it never moves on its own: the position is kept per site, in
 * the viewport, so scrolling, starting or ending a video leaves it exactly
 * where it was, and it is back there after a reload. Runs in every frame; when
 * the sound lives in an embedded player, the pill is drawn inside that player
 * but edits the level of the page in the address bar (src/domain.js decides
 * the key).
 */
(() => {
  'use strict';
  if (window.__absoluteVolumeOverlay) return;
  window.__absoluteVolumeOverlay = true;

  if (!globalThis.avDomain || !globalThis.avLevels) return;
  const { siteKeyForFrame } = globalThis.avDomain;
  const { clamp01, levelOf, formatPercent, nudge, storageDefaults } = globalThis.avLevels;

  /** One pass of the scan, in ms. The interval is the safety net; the attribute observer is the fast path. */
  const SCAN_MS = 600;

  let key = '';
  try {
    let topHost = '';
    try {
      topHost = window.top.location.hostname;
    } catch (_) {
      topHost = ''; // cross-origin frame
    }
    key = siteKeyForFrame(location.hostname, topHost, location.ancestorOrigins);
  } catch (_) {
    key = '';
  }
  if (!key) return; // nothing to key a level to (file://, an extension page, ...)

  // The bar belongs to the page the user is on; a sub-frame only gets one while
  // it is the thing making sound, or every ad iframe would carry a copy.
  const isTopFrame = (() => {
    try {
      return window.top === window;
    } catch (_) {
      return false;
    }
  })();

  const state = { sites: Object.create(null), offsets: Object.create(null), enabled: true };

  let flushTimer = 0;
  const dirty = new Set();

  /* ---- storage, shared with the popup ------------------------------------ */

  function save(what) {
    dirty.add(what);
    if (!flushTimer) flushTimer = setTimeout(flush, 80);
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = 0;
    }
    if (dirty.size === 0) return;
    const patch = {};
    if (dirty.has('sites')) patch.sites = { ...state.sites };
    if (dirty.has('offset')) patch.overlayOffset = { ...state.offsets };
    dirty.clear();
    try {
      chrome.storage.local.set(patch).catch(() => {});
    } catch (_) {
      /* extension reloaded or removed */
    }
  }

  /** Only well-formed { dx, dy } entries, whatever storage holds. */
  function offsetsOf(value) {
    const offsets = Object.create(null);
    if (!value || typeof value !== 'object') return offsets;
    for (const [site, offset] of Object.entries(value)) {
      if (offset && Number.isFinite(offset.dx) && Number.isFinite(offset.dy)) {
        offsets[site] = { dx: offset.dx, dy: offset.dy };
      }
    }
    return offsets;
  }

  function load() {
    try {
      chrome.storage.local.get(storageDefaults(), (got) => {
        if (chrome.runtime.lastError) return;
        state.sites = got.sites || Object.create(null);
        state.enabled = got.overlay !== false;
        state.offsets = offsetsOf(got.overlayOffset);
        paint();
        place();
        scan();
      });
    } catch (_) {
      /* nothing stored yet */
    }
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes.sites) state.sites = changes.sites.newValue || Object.create(null);
      if (changes.overlay) state.enabled = changes.overlay.newValue !== false;
      if (changes.overlayOffset) {
        state.offsets = offsetsOf(changes.overlayOffset.newValue);
        place();
      }
      paint();
      if (changes.overlay) scan();
    });
  } catch (_) {
    /* not our first rodeo */
  }

  /* ---- the pill ----------------------------------------------------------- */

  const host = document.createElement('div');
  host.id = 'absolute-volume-overlay';
  host.style.cssText =
    'all: initial !important; position: fixed !important; left: 0 !important; top: 0 !important;' +
    ' z-index: 2147483647 !important; pointer-events: none !important; display: block !important;';

  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      .card {
        display: flex;
        align-items: center;
        box-sizing: border-box;
        height: 21px;
        padding: 0 3px;
        border-radius: 6px;
        background: rgba(18, 18, 22, 0.88);
        border: 1px solid rgba(255, 255, 255, 0.14);
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
        -webkit-backdrop-filter: blur(8px);
        backdrop-filter: blur(8px);
        color: #f1f1f5;
        font: 10.5px/1 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
        -webkit-user-select: none;
        user-select: none;
        opacity: 0;
        transition: opacity 120ms ease;
        pointer-events: none;
        white-space: nowrap;
      }
      .card.shown { opacity: 1; pointer-events: auto; }
      .card.shown.idle { opacity: 0; pointer-events: none; }
      .move {
        display: grid;
        place-items: center;
        width: 15px;
        height: 15px;
        color: rgba(241, 241, 245, 0.55);
        cursor: grab;
      }
      .move:hover { color: #fff; }
      .card.dragging .move { cursor: grabbing; color: #fff; }
      .move svg { width: 9px; height: 9px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; }
      .divider { flex: none; width: 1px; height: 10px; margin: 0 2px; background: rgba(255, 255, 255, 0.16); }
      .pct {
        min-width: 38px;
        padding: 0 3px;
        text-align: center;
        font-variant-numeric: tabular-nums;
        font-weight: 600;
        border-radius: 3px;
        cursor: ew-resize;
      }
      .pct:hover { background: rgba(255, 255, 255, 0.08); }
      .pct:focus-visible { outline: none; box-shadow: 0 0 0 2px rgba(139, 132, 255, 0.5); }
    </style>
    <div class="card" part="card">
      <span class="move" title="Drag to move">
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 1.5v13M1.5 8h13
                   M8 1.5 5.9 3.6M8 1.5l2.1 2.1M8 14.5l-2.1-2.1M8 14.5l2.1-2.1
                   M1.5 8l2.1-2.1M1.5 8l2.1 2.1M14.5 8l-2.1-2.1M14.5 8l-2.1 2.1" />
        </svg>
      </span>
      <span class="divider"></span>
      <span class="pct" role="slider" tabindex="0" aria-label="Site volume" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100">100%</span>
    </div>`;

  const card = shadow.querySelector('.card');
  const moveHandle = shadow.querySelector('.move');
  const pct = shadow.querySelector('.pct');

  /* ---- editing the level -------------------------------------------------- */

  function setLevel(value) {
    const level = clamp01(value);
    if (level >= 0.999) delete state.sites[key];
    else state.sites[key] = level;
    save('sites');
    paint();
  }

  function paint() {
    const level = levelOf(state.sites, key);
    pct.textContent = formatPercent(level);
    pct.setAttribute('aria-valuenow', String(Math.round(level * 10000) / 100));
    pct.setAttribute('aria-valuetext', formatPercent(level));
    pct.title = key + ' volume - drag sideways, arrows, Home and End';
  }

  /** How far the pointer travels for one step of the level. */
  const PIXELS_PER_STEP = 2;

  /** Held this close to the window edge, the level keeps moving, one step per REPEAT_MS. */
  const EDGE_PX = 10;
  const REPEAT_MS = 60;

  /* ---- dragging the percentage ------------------------------------------- */

  let levelDrag = null;
  let repeatTimer = 0;
  let repeatDirection = 0;

  function stopRepeat() {
    if (repeatTimer) clearInterval(repeatTimer);
    repeatTimer = 0;
    repeatDirection = 0;
  }

  /**
   * At the edge of the window the pointer cannot go further, so clientX stops
   * changing and the level would stop with it. While the button is held within
   * EDGE_PX of an edge, keep nudging in that direction instead.
   */
  function updateRepeat(clientX) {
    let direction = 0;
    if (levelDrag) {
      if (clientX <= EDGE_PX) direction = -1;
      else if (clientX >= innerWidth - EDGE_PX) direction = 1;
    }
    if (direction === repeatDirection) return;

    stopRepeat();
    if (!direction) return;
    repeatDirection = direction;
    repeatTimer = setInterval(() => {
      if (!levelDrag) {
        stopRepeat();
        return;
      }
      setLevel(nudge(levelOf(state.sites, key), repeatDirection));
    }, REPEAT_MS);
  }

  pct.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    levelDrag = { id: event.pointerId, x: event.clientX, rest: 0 };
    try {
      pct.setPointerCapture(event.pointerId);
    } catch (_) {
      /* no capture; the drag still works over the pill */
    }
    event.preventDefault();
  });

  pct.addEventListener('pointermove', (event) => {
    if (!levelDrag || event.pointerId !== levelDrag.id) return;
    // Steps are whole; the leftover pixels carry into the next move, so a slow
    // drag is as accurate as a fast one.
    levelDrag.rest += event.clientX - levelDrag.x;
    levelDrag.x = event.clientX;
    const steps = Math.trunc(levelDrag.rest / PIXELS_PER_STEP);
    if (steps !== 0) {
      levelDrag.rest -= steps * PIXELS_PER_STEP;
      setLevel(nudge(levelOf(state.sites, key), steps));
    }
    updateRepeat(event.clientX);
  });

  const endLevelDrag = (event) => {
    if (!levelDrag || event.pointerId !== levelDrag.id) return;
    levelDrag = null;
    stopRepeat();
    flush();
  };
  pct.addEventListener('pointerup', endLevelDrag);
  pct.addEventListener('pointercancel', endLevelDrag);
  // Capture can also be lost without a pointerup - the node moved (a fullscreen
  // remount does that) or was removed. Without this the edge repeat keeps
  // changing the level with no button held.
  pct.addEventListener('lostpointercapture', endLevelDrag);

  pct.addEventListener('keydown', (event) => {
    const steps = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 };
    if (event.key === 'Home') setLevel(0);
    else if (event.key === 'End') setLevel(1);
    else if (steps[event.key] !== undefined) setLevel(nudge(levelOf(state.sites, key), steps[event.key]));
    else return;
    flush();
    event.preventDefault();
  });

  /* ---- what is playing ---------------------------------------------------- */

  // Not searched for here: the page-world patch already watches every player,
  // shadow roots included, and publishes the answer as data-av-playing. This
  // world only reads it, which is why there is no DOM walk any more.

  /* ---- where it sits ------------------------------------------------------ */

  let visible = false;

  function moveTo(left, top) {
    // !important: the host's own inline style starts with `all: initial
    // !important`, which would otherwise win over a plain transform.
    host.style.setProperty('transform', 'translate(' + left + 'px, ' + top + 'px)', 'important');
  }

  function place() {
    const box = card.getBoundingClientRect();
    const width = box.width || 64;
    const height = box.height || 21;

    // Bottom-left until dragged, then exactly where it was left for this site.
    // The pill never moves on its own, so this is the viewport position.
    const offset = state.offsets[key] || { dx: 12, dy: innerHeight - height - 16 };
    const maxLeft = Math.max(4, innerWidth - width - 4);
    const maxTop = Math.max(4, innerHeight - height - 4);
    moveTo(Math.min(maxLeft, Math.max(4, offset.dx)), Math.min(maxTop, Math.max(4, offset.dy)));
  }

  function scan() {
    const root = document.documentElement;
    const makingSound = !!root && root.getAttribute('data-av-playing') === '1';

    // Always on screen in the page itself; in a frame only while it plays.
    const nextVisible = state.enabled && (isTopFrame || makingSound);
    if (nextVisible !== visible) {
      visible = nextVisible;
      card.classList.toggle('shown', visible);
      if (visible) {
        place();
        wake();
      }
    }

    if (!host.isConnected) mount();
  }

  /* ---- fading away when the pointer rests -------------------------------- */

  /** The pill fades out after this long without the pointer, a key or a scroll. */
  const IDLE_MS = 2500;
  let idleTimer = 0;
  let pointer = { x: -1, y: -1 };

  function overCard() {
    if (pointer.x < 0) return false;
    const box = card.getBoundingClientRect();
    return pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom;
  }

  function hideIfIdle() {
    idleTimer = 0;
    // Never under the pointer, mid-drag, or while the percentage has focus: an
    // element that vanishes from under you is worse than one that stays.
    if (!visible || drag || levelDrag || overCard() || shadow.activeElement === pct) return;
    card.classList.add('idle');
  }

  function wake() {
    card.classList.remove('idle');
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(hideIfIdle, IDLE_MS);
  }

  window.addEventListener(
    'pointermove',
    (event) => {
      pointer = { x: event.clientX, y: event.clientY };
      wake();
    },
    { capture: true, passive: true }
  );
  window.addEventListener('pointerdown', wake, true);
  window.addEventListener('keydown', wake, true);
  window.addEventListener('wheel', wake, { capture: true, passive: true });

  if (document.documentElement) {
    new MutationObserver(scan).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-av-playing'],
    });
  }

  /* ---- moving the pill ---------------------------------------------------- */

  let drag = null;

  moveHandle.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const box = card.getBoundingClientRect();
    drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, x: box.left, y: box.top };
    try {
      moveHandle.setPointerCapture(event.pointerId);
    } catch (_) {
      /* no capture; the drag still works over the pill */
    }
    card.classList.add('dragging');
    event.preventDefault();
  });

  moveHandle.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    const left = Math.min(Math.max(4, drag.x + event.clientX - drag.startX), Math.max(4, innerWidth - width - 4));
    const top = Math.min(Math.max(4, drag.y + event.clientY - drag.startY), Math.max(4, innerHeight - height - 4));
    state.offsets[key] = { dx: Math.round(left), dy: Math.round(top) };
    moveTo(left, top);
  });

  function endDrag(event) {
    if (!drag || event.pointerId !== drag.id) return;
    drag = null;
    card.classList.remove('dragging');
    save('offset');
    flush();
  }
  moveHandle.addEventListener('pointerup', endDrag);
  moveHandle.addEventListener('pointercancel', endDrag);

  // The page must not hear what happens on the pill: a click on a player's
  // overlay can pause it, and an arrow key could seek.
  for (const type of [
    'pointerdown', 'pointermove', 'pointerup', 'pointercancel',
    'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu',
    'wheel', 'keydown', 'keyup',
  ]) {
    card.addEventListener(type, (event) => event.stopPropagation());
  }

  /* ---- fullscreen: the pill goes where the video is ------------------------ */

  function mount() {
    const full = document.fullscreenElement || document.webkitFullscreenElement;
    let parent = document.documentElement;
    if (full) {
      // A <video> renders no children, so there the pill cannot be drawn.
      if (full instanceof HTMLVideoElement) {
        if (host.parentNode) host.remove();
        return;
      }
      parent = full;
    }
    if (host.parentNode !== parent) parent.appendChild(host);
  }

  document.addEventListener('fullscreenchange', () => {
    mount();
    place();
  });
  document.addEventListener('webkitfullscreenchange', () => {
    mount();
    place();
  });

  /* ---- start -------------------------------------------------------------- */

  mount();
  load();
  paint();
  scan();
  setInterval(scan, SCAN_MS);
  window.addEventListener('pageshow', () => {
    place();
    scan();
  });
  window.addEventListener('resize', place);
})();
