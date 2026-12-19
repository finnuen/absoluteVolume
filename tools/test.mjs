/* Self-test: the parts that hold logic, without a browser.
 *
 *   node tools/test.mjs
 *
 * Covers main-domain resolution (the rule the whole extension is built on) and
 * checks that manifest.json still points at files that exist. Run it after any
 * change; tools/e2e.mjs is the one that proves audio actually changes.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let checks = 0;
let failures = 0;

function ok(condition, label, detail) {
  checks++;
  if (condition) return;
  failures++;
  console.log('  FAIL  ' + label + (detail === undefined ? '' : '\n        ' + detail));
}

function is(actual, expected, label) {
  ok(Object.is(actual, expected), label, 'expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

/* ---- main domains -------------------------------------------------------- */

const domainSource = readFileSync(join(root, 'src', 'domain.js'), 'utf8');
const sandbox = vm.createContext({ URL, console });
vm.runInContext(domainSource, sandbox, { filename: 'src/domain.js' });
const { siteKey, siteOfUrl, siteKeyForFrame } = sandbox.avDomain;

console.log('site keys');
{
  const cases = [
    // one key per hostname: a subdomain is its own site and is never folded
    // onto the domain above it
    ['www.youtube.com', 'www.youtube.com'],
    ['music.youtube.com', 'music.youtube.com'],
    ['m.youtube.com', 'm.youtube.com'],
    ['youtube.com', 'youtube.com'],
    ['YOUTUBE.COM', 'youtube.com'],
    ['Music.YouTube.Com.', 'music.youtube.com'],
    ['www.bbc.co.uk', 'www.bbc.co.uk'],
    ['a.b.github.io', 'a.b.github.io'],
    ['shop.example.co.uk', 'shop.example.co.uk'],
    // single label, IP literals
    ['localhost', 'localhost'],
    ['127.0.0.1', '127.0.0.1'],
    ['192.168.1.10', '192.168.1.10'],
    ['[::1]', '[::1]'],
    ['', ''],
  ];
  for (const [input, expected] of cases) is(siteKey(input), expected, 'siteKey(' + JSON.stringify(input) + ')');

  is(siteOfUrl('https://www.youtube.com/watch?v=1'), 'www.youtube.com', 'siteOfUrl https');
  is(siteOfUrl('http://user:pass@a.b.example.com:8443/x'), 'a.b.example.com', 'siteOfUrl with credentials and port');
  is(siteOfUrl('chrome://settings'), '', 'siteOfUrl chrome://');
  is(siteOfUrl('chrome-extension://abc/popup.html'), '', 'siteOfUrl extension page');
  is(siteOfUrl('file:///C:/x.html'), '', 'siteOfUrl file://');
  is(siteOfUrl(undefined), '', 'siteOfUrl undefined');
  is(siteOfUrl('not a url'), '', 'siteOfUrl garbage');

  // subdomains of one site must each get their own key
  const keys = [
    'https://www.youtube.com/',
    'https://m.youtube.com/',
    'https://music.youtube.com/',
    'https://youtube.com/',
  ].map(siteOfUrl);
  is(new Set(keys).size, 4, 'every youtube host is a separate key');

  // a frame is keyed by the page it sits in, not by the host serving it
  is(siteKeyForFrame('www.youtube.com', 'www.youtube.com', []), 'www.youtube.com', 'a top-level page keys itself');
  is(siteKeyForFrame('cdn.example.net', 'www.blog.com', ['https://www.blog.com']), 'www.blog.com', 'a same-origin top is read directly');
  is(siteKeyForFrame('player.cdn.com', '', ['https://www.miruro.tv']), 'www.miruro.tv', 'a cross-origin frame follows its page');
  is(
    siteKeyForFrame('l.av2.test', '', ['http://m.av1.test:53311', 'http://127.0.0.1:53311']),
    '127.0.0.1',
    'the last ancestor origin is the top of a deep chain'
  );
  is(siteKeyForFrame('x.com', '', []), 'x.com', 'a frame with no readable chain keys itself');
  is(siteKeyForFrame('x.com', '', ['null']), 'x.com', 'an opaque ancestor is skipped');
  is(siteKeyForFrame('', '', ['https://a.com']), 'a.com', 'a nameless frame takes its page');
}

/* ---- levels -------------------------------------------------------------- */

const levelsSource = readFileSync(join(root, 'src', 'levels.js'), 'utf8');
const levelSandbox = vm.createContext({ console });
vm.runInContext(levelsSource, levelSandbox, { filename: 'src/levels.js' });
const levels = levelSandbox.avLevels;

console.log('levels');
{
  is(levels.RANGES.join(','), '100,20,10,5,2,1', 'the scales');
  is(levels.stepFor(100), 1, 'step on 100%');
  is(levels.stepFor(5), 0.05, 'step on 5%');
  is(levels.stepFor(1), 0.01, 'step on 1%');
  for (const max of levels.RANGES) ok(Math.abs(max / levels.stepFor(max) - 100) < 1e-9, 'every scale is 100 steps: ' + max);

  is(levels.rangeOf({ 'a.com': 20 }, 'a.com'), 20, 'a stored scale');
  is(levels.rangeOf({ 'a.com': 7 }, 'a.com'), 100, 'an unknown scale falls back to 100');
  is(levels.rangeOf({}, 'a.com'), 100, 'no scale');
  is(levels.rangeOf(undefined, 'a.com'), 100, 'no ranges at all');

  is(levels.levelOf({ 'a.com': 0.4 }, 'a.com'), 0.4, 'a stored level');
  is(levels.levelOf({ 'a.com': 5 }, 'a.com'), 1, 'a level is clamped');
  is(levels.levelOf({}, 'a.com'), 1, 'no level');

  is(levels.formatPercent(1), '100%', 'format 1');
  is(levels.formatPercent(0.015), '1.5%', 'format 1.5%');
  is(levels.formatPercent(0.0105), '1.05%', 'format 1.05%');
  is(levels.formatPercent(0.0035), '0.35%', 'format 0.35%');
  is(levels.formatPercent(0), '0%', 'format 0');

  // every key the extension reads has a default, and two calls share nothing
  const defaults = levels.storageDefaults();
  for (const key of ['master', 'muteBefore', 'sites', 'ranges', 'overlay', 'overlayOffset']) {
    ok(key in defaults, 'a default for ' + key);
  }
  is(defaults.master, 1, 'master defaults to 1');
  is(defaults.overlay, true, 'the floating bar defaults to on');
  const other = levels.storageDefaults();
  ok(other.sites !== defaults.sites && other.overlayOffset !== defaults.overlayOffset, 'two calls do not share their objects');

  // the scale follows the level: coarse far from zero, fine near it
  const brackets = [
    [1, 100], [0.5, 100], [0.21, 100],
    [0.2, 20], [0.15, 20], [0.11, 20],
    [0.1, 10], [0.07, 10], [0.051, 10],
    [0.05, 5], [0.03, 5], [0.021, 5],
    [0.02, 2], [0.015, 2], [0.011, 2],
    [0.01, 1], [0.005, 1], [0, 1],
  ];
  for (const [level, scale] of brackets) is(levels.autoScaleFor(level), scale, 'auto scale at ' + level * 100 + '%');

  const stepDown = (level, steps) => levels.nudge(level, steps) - level;
  ok(Math.abs(stepDown(0.5, -1) + 0.01) < 1e-9, '1% steps above 20%');
  ok(Math.abs(stepDown(0.15, -1) + 0.002) < 1e-9, '0.2% steps between 20 and 10%');
  ok(Math.abs(stepDown(0.07, -1) + 0.001) < 1e-9, '0.1% steps between 10 and 5%');
  ok(Math.abs(stepDown(0.03, -1) + 0.0005) < 1e-9, '0.05% steps between 5 and 2%');
  ok(Math.abs(stepDown(0.015, -1) + 0.0002) < 1e-9, '0.02% steps between 2 and 1%');
  ok(Math.abs(stepDown(0.005, -1) + 0.0001) < 1e-9, '0.01% steps below 1%');
  is(levels.nudge(0, -5), 0, 'nudging down at 0 stays 0');
  is(levels.nudge(1, 5), 1, 'nudging up at 100% stays 100%');
  ok(levels.nudge(0.5, 100) === 1, 'a long drag up reaches 100%');
  ok(levels.nudge(0.5, -100) < 0.1, 'a long drag down crosses into the fine scales');
}

/* ---- the manifest -------------------------------------------------------- */

console.log('manifest');
let manifest = null;
try {
  manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
} catch (error) {
  ok(false, 'manifest.json parses', error.message);
}

if (manifest) {
  is(manifest.manifest_version, 3, 'manifest v3');
  ok(/^\d+\.\d+(\.\d+)?$/.test(manifest.version), 'version is 1.2 or 1.2.3', manifest.version);
  ok((manifest.permissions || []).includes('storage'), 'has storage permission');
  ok((manifest.permissions || []).includes('favicon'), 'has favicon permission');
  ok((manifest.host_permissions || []).includes('<all_urls>'), 'runs on every site');

  const worlds = (manifest.content_scripts || []).map((entry) => entry.world || 'ISOLATED');
  ok(worlds.includes('MAIN'), 'injects the volume patch into the page world');
  ok(worlds.includes('ISOLATED'), 'has a storage bridge in the isolated world');

  const bridge = (manifest.content_scripts || []).find((entry) => (entry.world || 'ISOLATED') === 'ISOLATED');
  ok(!!bridge && bridge.js[0].endsWith('domain.js'), 'the bridge loads domain.js first');
  ok(!!bridge && bridge.all_frames === true, 'the bridge runs in every frame');
  ok(!!bridge && bridge.run_at === 'document_start', 'the bridge runs before page scripts');

  const pageWorld = (manifest.content_scripts || []).find((entry) => entry.world === 'MAIN');
  ok(!!pageWorld && pageWorld.run_at === 'document_start', 'the page patch runs before page scripts');
  ok(!!pageWorld && pageWorld.all_frames === true, 'the page patch runs in every frame');

  const referenced = new Set();
  referenced.add(manifest.action?.default_popup);
  for (const entry of manifest.content_scripts || []) for (const file of entry.js) referenced.add(file);
  for (const icon of Object.values(manifest.icons || {})) referenced.add(icon);

  for (const relative of referenced) {
    if (!relative) continue;
    ok(existsSync(join(root, relative)), 'exists: ' + relative);
  }

  const popup = join(root, manifest.action.default_popup);
  if (existsSync(popup)) {
    const html = readFileSync(popup, 'utf8');
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const target = match[1];
      if (/^(https?:|data:|#)/.test(target)) continue;
      ok(existsSync(join(dirname(popup), target)), 'popup references an existing file: ' + target);
    }
    ok(/<script src="domain\.js"><\/script>/.test(html), 'popup loads domain.js');
    ok(/<script src="levels\.js"><\/script>/.test(html), 'popup loads levels.js');
    ok(/<script src="popup\.js"><\/script>/.test(html), 'popup loads popup.js');
  }
}

/* ---- syntax -------------------------------------------------------------- */

console.log('scripts parse');
for (const file of [
  'src/domain.js',
  'src/levels.js',
  'src/bridge.js',
  'src/volume.js',
  'src/overlay.js',
  'src/popup.js',
]) {
  try {
    new vm.Script(readFileSync(join(root, file), 'utf8'), { filename: file });
    ok(true, file);
  } catch (error) {
    ok(false, file, error.message);
  }
}

/* ---- result -------------------------------------------------------------- */

console.log('');
if (failures === 0) {
  console.log('PASS  ' + checks + ' checks');
  process.exit(0);
}
console.log('FAIL  ' + failures + ' of ' + checks + ' checks');
process.exit(1);
