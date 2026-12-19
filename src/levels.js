/* absoluteVolume — the level rules every surface shares.
 *
 * Loaded by the popup and by the content scripts, so the mixer row and the
 * floating slider agree on what a level, a scale and a percentage mean. One
 * copy of each rule, or the two surfaces drift and a value set in one reads
 * differently in the other.
 */
(function () {
  'use strict';
  if (globalThis.avLevels) return;

  /** The scales a site's slider can use, as the highest percent it reaches. */
  const RANGES = [100, 20, 10, 5, 2, 1];

  const clamp01 = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return 1;
    return Math.min(1, Math.max(0, number));
  };

  /** Every scale is 100 steps, so the step is the maximum divided by 100. */
  const stepFor = (max) => (max === 100 ? 1 : max / 100);

  /** The chosen scale for a key: 100 when none, or an unknown one, is stored. */
  function rangeOf(ranges, key) {
    const value = ranges ? ranges[key] : undefined;
    return RANGES.indexOf(value) > 0 ? value : 100;
  }

  /** A key's level, as 0..1: 1 when unset. */
  function levelOf(sites, key) {
    const value = sites ? sites[key] : undefined;
    return typeof value === 'number' ? clamp01(value) : 1;
  }

  /** A level as a label: up to two decimals, trailing zeros dropped. */
  function formatPercent(level) {
    const value = Math.round(clamp01(level) * 10000) / 100;
    return String(value) + '%';
  }

  /**
   * A fresh template for chrome.storage.local.get: every key the extension
   * reads, with its default. A function, not a constant, so two callers can
   * never share (and mutate) the same default objects.
   */
  function storageDefaults() {
    return {
      master: 1,
      muteBefore: 1,
      sites: {},
      ranges: {},
      overlay: true,
      overlayOffset: {},
    };
  }

  /**
   * The scale a level lives on, chosen by the level itself: 100 down to 20
   * moves in 1%, 20 to 10 in 0.2%, 10 to 5 in 0.1%, 5 to 2 in 0.05%, 2 to 1 in
   * 0.02% and below 1% in 0.01%. The floating bar uses this instead of a chosen
   * scale, so its resolution follows the level without a click.
   */
  function autoScaleFor(level) {
    const percent = clamp01(level) * 100;
    if (percent > 20) return 100;
    if (percent > 10) return 20;
    if (percent > 5) return 10;
    if (percent > 2) return 5;
    if (percent > 1) return 2;
    return 1;
  }

  /** Moves a level `steps` units of its own scale, one scale step per unit. */
  function nudge(level, steps) {
    let value = clamp01(level);
    const direction = steps < 0 ? -1 : 1;
    for (let i = 0; i < Math.abs(steps); i++) {
      value = clamp01(value + (direction * stepFor(autoScaleFor(value))) / 100);
    }
    return value;
  }

  globalThis.avLevels = { RANGES, clamp01, stepFor, rangeOf, levelOf, formatPercent, autoScaleFor, nudge, storageDefaults };
})();
