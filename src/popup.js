'use strict';

/* absoluteVolume — popup.
 *
 * Windows-style mixer: one master slider for the whole browser, then a channel
 * for each main domain that is making sound right now. Every change is written
 * to chrome.storage.local, which every frame of every tab listens to, so a
 * level set here reaches the other tabs before the popup closes and is still
 * there after a restart.
 */
(() => {
  const { domainOfUrl } = globalThis.avDomain;

  const els = {
    master: document.getElementById('master'),
    masterValue: document.getElementById('master-value'),
    mute: document.getElementById('mute'),
    resetAll: document.getElementById('reset-all'),
    list: document.getElementById('list'),
    empty: document.getElementById('empty'),
    count: document.getElementById('count'),
  };

  const state = { master: 1, muteBefore: 1, sites: Object.create(null) };
  const rows = new Map();

  let activeDomain = '';
  let dragging = '';
  let flushTimer = 0;
  let refreshing = false;
  const dirty = new Set();

  const clamp01 = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return 1;
    return Math.min(1, Math.max(0, number));
  };
  const percent = (value) => Math.round(clamp01(value) * 100);

  /* ---- writing ---------------------------------------------------------- */

  function save(key) {
    dirty.add(key);
    if (!flushTimer) flushTimer = setTimeout(flush, 80);
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = 0;
    }
    if (dirty.size === 0) return;

    const patch = {};
    if (dirty.has('master')) patch.master = state.master;
    if (dirty.has('muteBefore')) patch.muteBefore = state.muteBefore;
    if (dirty.has('sites')) patch.sites = { ...state.sites };
    dirty.clear();

    chrome.storage.local.set(patch).catch(() => {});
  }

  /* ---- master ----------------------------------------------------------- */

  function paintMaster() {
    const value = percent(state.master);
    if (document.activeElement !== els.master) els.master.value = String(value);
    els.master.style.setProperty('--p', value + '%');
    els.masterValue.textContent = value + '%';
    const muted = state.master === 0;
    els.mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
    els.mute.title = muted ? 'Unmute' : 'Mute';
  }

  function setMaster(value) {
    state.master = clamp01(value);
    if (state.master > 0) state.muteBefore = state.master;
    paintMaster();
    save('master');
    save('muteBefore');
  }

  els.master.addEventListener('input', () => setMaster(Number(els.master.value) / 100));
  els.master.addEventListener('change', flush);

  els.mute.addEventListener('click', () => {
    if (state.master > 0) {
      state.muteBefore = state.master;
      setMaster(0);
    } else {
      setMaster(state.muteBefore > 0 ? state.muteBefore : 1);
    }
    flush();
  });

  els.resetAll.addEventListener('click', () => {
    state.master = 1;
    state.muteBefore = 1;
    state.sites = Object.create(null);
    paintMaster();
    for (const [domain, row] of rows) paintRow(row, domain, true);
    save('master');
    save('muteBefore');
    save('sites');
    flush();
  });

  /* ---- per site --------------------------------------------------------- */

  function siteValue(domain) {
    const value = state.sites[domain];
    return typeof value === 'number' ? clamp01(value) : 1;
  }

  function setSite(domain, value) {
    const level = clamp01(value);
    if (level >= 0.999) delete state.sites[domain];
    else state.sites[domain] = level;
    save('sites');
  }

  function paintRow(row, domain, force) {
    const level = siteValue(domain);
    const value = percent(level);

    if (force || (document.activeElement !== row.input && dragging !== domain)) {
      row.input.value = String(value);
    }
    row.input.style.setProperty('--p', value + '%');
    row.value.textContent = value + '%';
    row.value.classList.toggle('idle', value >= 100);
    row.value.title = value >= 100 ? domain + ' is at 100%' : 'Reset ' + domain + ' to 100%';
  }

  function badgeFor(item) {
    return item.playing ? 'playing' : 'this tab';
  }

  function hueFor(text) {
    let hash = 0;
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) % 360;
    return 'hsl(' + hash + ' 62% 46%)';
  }

  function createRow(item) {
    const li = document.createElement('li');
    li.className = 'channel';
    li.dataset.domain = item.domain;

    const head = document.createElement('div');
    head.className = 'head';

    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.textContent = (item.domain[0] || '?').toUpperCase();
    icon.style.background = hueFor(item.domain);

    if (item.pageUrl) {
      const img = document.createElement('img');
      img.alt = '';
      img.addEventListener('load', () => {
        // A site without a favicon still loads something blank; the letter
        // underneath is the better answer in that case.
        if (img.naturalWidth > 0) icon.classList.add('has-icon');
        else img.remove();
      });
      img.addEventListener('error', () => img.remove());
      img.src = chrome.runtime.getURL(
        '/_favicon/?pageUrl=' + encodeURIComponent(item.pageUrl) + '&size=32'
      );
      icon.appendChild(img);
    }

    const name = document.createElement('span');
    name.className = 'label';
    name.textContent = item.domain;

    const badge = document.createElement('span');
    badge.className = 'badge';

    const value = document.createElement('button');
    value.type = 'button';
    value.className = 'value';

    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.step = '1';
    input.setAttribute('aria-label', item.domain + ' volume');

    head.append(icon, name, badge, value);
    li.append(head, input);

    const row = { el: li, input, value, badge, domain: item.domain };
    rows.set(item.domain, row);

    input.addEventListener('input', () => {
      const level = Number(input.value) / 100;
      setSite(item.domain, level);
      // Paint without writing back into the input: the thumb already knows
      // where it is, and assigning during a drag is another way to lose it.
      paintRow(row, item.domain, false);
    });
    input.addEventListener('change', flush);

    input.addEventListener('pointerdown', () => {
      dragging = item.domain;
    });

    value.addEventListener('click', () => {
      if (siteValue(item.domain) >= 0.999) return;
      setSite(item.domain, 1);
      paintRow(row, item.domain, true);
      flush();
    });

    return row;
  }

  /* ---- the mixer list --------------------------------------------------- */

  async function collect() {
    const tabs = await chrome.tabs.query({});
    const map = new Map();

    for (const tab of tabs) {
      if (!tab || tab.discarded) continue;
      const domain = domainOfUrl(tab.url);
      if (!domain) continue;

      let item = map.get(domain);
      if (!item) {
        item = { domain, count: 0, playing: false, pageUrl: '' };
        map.set(domain, item);
      }
      item.count += 1;
      item.playing = item.playing || tab.audible === true;
      if (!item.pageUrl && tab.url) item.pageUrl = tab.url;
    }

    const items = [...map.values()].filter((item) => item.playing || item.domain === activeDomain);
    items.sort((a, b) => {
      if ((a.domain === activeDomain) !== (b.domain === activeDomain)) {
        return a.domain === activeDomain ? -1 : 1;
      }
      return a.domain.localeCompare(b.domain);
    });
    return items;
  }

  async function refresh() {
    if (refreshing) return;
    // Every refresh below may reorder the list. Re-inserting a node cancels a
    // drag that is in progress on it, so nothing touches the DOM while a
    // slider is held.
    if (dragging) return;
    refreshing = true;
    try {
      const items = await collect();
      const present = new Set(items.map((item) => item.domain));

      // Only the rows that are out of place move. appendChild() removes and
      // re-inserts a node even when it is already last, which is enough to
      // drop a thumb mid-drag.
      let cursor = els.list.firstChild;
      for (const item of items) {
        const row = rows.get(item.domain) || createRow(item);
        row.el.dataset.playing = item.playing ? '1' : '0';
        row.el.dataset.active = item.domain === activeDomain ? '1' : '0';
        row.badge.textContent = badgeFor(item);
        row.badge.classList.toggle('playing', item.playing);
        row.badge.title = item.count > 1 ? item.count + ' tabs' : '';
        paintRow(row, item.domain, false);

        if (row.el === cursor) cursor = cursor.nextSibling;
        else els.list.insertBefore(row.el, cursor);
      }

      for (const [domain, row] of [...rows]) {
        if (present.has(domain)) continue;
        if (domain === dragging) continue;
        row.el.remove();
        rows.delete(domain);
      }

      els.empty.hidden = items.length > 0;
      const playing = items.filter((item) => item.playing).length;
      els.count.textContent = playing === 0 ? '' : playing + ' playing';
    } catch (_) {
      /* the popup is closing, or the extension was reloaded */
    } finally {
      refreshing = false;
    }
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      refresh();
    }, 120);
  }

  /* ---- wiring ----------------------------------------------------------- */

  window.addEventListener('pointerup', () => {
    if (!dragging) return;
    dragging = '';
    flush();
  });
  window.addEventListener('pointercancel', () => {
    dragging = '';
  });
  // A pending throttled write must not die with the popup.
  window.addEventListener('pagehide', flush);

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.master) state.master = clamp01(changes.master.newValue);
    if (changes.muteBefore) state.muteBefore = clamp01(changes.muteBefore.newValue) || 1;
    if (changes.sites) state.sites = { ...(changes.sites.newValue || {}) };
    paintMaster();
    for (const [domain, row] of rows) paintRow(row, domain, false);
  });

  chrome.tabs.onUpdated.addListener((_id, info) => {
    if (info.audible !== undefined || info.url !== undefined || info.status === 'complete') scheduleRefresh();
  });
  chrome.tabs.onRemoved.addListener(scheduleRefresh);
  chrome.tabs.onActivated.addListener(scheduleRefresh);

  async function init() {
    const stored = await chrome.storage.local.get({ master: 1, muteBefore: 1, sites: {} });
    state.master = clamp01(stored.master);
    state.muteBefore = clamp01(stored.muteBefore) || 1;
    state.sites = { ...(stored.sites || {}) };

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeDomain = tab ? domainOfUrl(tab.url) : '';

    paintMaster();
    await refresh();
    setInterval(refresh, 1000);
  }

  init().catch(() => {});
})();
