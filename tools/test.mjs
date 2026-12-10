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
const { mainDomain, domainOfUrl } = sandbox.avDomain;

console.log('main domains');
{
  const cases = [
    // subdomains collapse onto the main domain, which is the whole point
    ['www.youtube.com', 'youtube.com'],
    ['music.youtube.com', 'youtube.com'],
    ['m.youtube.com', 'youtube.com'],
    ['youtube.com', 'youtube.com'],
    ['YOUTUBE.COM', 'youtube.com'],
    ['youtube.com.', 'youtube.com'],
    // multi-label public suffixes keep one more label
    ['www.bbc.co.uk', 'bbc.co.uk'],
    ['news.sky.com', 'sky.com'],
    ['x.y.z.co.jp', 'z.co.jp'],
    ['www.ex.com.au', 'ex.com.au'],
    ['a.b.github.io', 'b.github.io'],
    ['finn.github.io', 'finn.github.io'],
    ['shop.example.co.uk', 'example.co.uk'],
    // single label, IP literals, bare hosts
    ['localhost', 'localhost'],
    ['127.0.0.1', '127.0.0.1'],
    ['192.168.1.10', '192.168.1.10'],
    ['[::1]', '[::1]'],
    ['', ''],
    ['co.uk', 'co.uk'],
  ];
  for (const [input, expected] of cases) is(mainDomain(input), expected, 'mainDomain(' + JSON.stringify(input) + ')');

  is(domainOfUrl('https://www.youtube.com/watch?v=1'), 'youtube.com', 'domainOfUrl https');
  is(domainOfUrl('http://user:pass@a.b.example.com:8443/x'), 'example.com', 'domainOfUrl with credentials and port');
  is(domainOfUrl('chrome://settings'), '', 'domainOfUrl chrome://');
  is(domainOfUrl('chrome-extension://abc/popup.html'), '', 'domainOfUrl extension page');
  is(domainOfUrl('file:///C:/x.html'), '', 'domainOfUrl file://');
  is(domainOfUrl(undefined), '', 'domainOfUrl undefined');
  is(domainOfUrl('not a url'), '', 'domainOfUrl garbage');

  // a site and all of its subdomains must share one key
  const keys = [
    'https://www.youtube.com/',
    'https://m.youtube.com/',
    'https://music.youtube.com/',
    'https://youtube.com/',
  ].map(domainOfUrl);
  is(new Set(keys).size, 1, 'every youtube host maps to one key');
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
    ok(/<script src="popup\.js"><\/script>/.test(html), 'popup loads popup.js');
  }
}

/* ---- syntax -------------------------------------------------------------- */

console.log('scripts parse');
for (const file of [
  'src/domain.js',
  'src/bridge.js',
  'src/volume.js',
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
