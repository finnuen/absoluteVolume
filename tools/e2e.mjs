/* End-to-end check: does the volume actually change?
 *
 *   node tools/e2e.mjs
 *
 * Launches a Chromium browser with this folder loaded as an unpacked extension,
 * opens a local page with an <audio> and a <video>, and drives chrome.storage
 * from the popup the way a user would. The volume is read from an isolated
 * world, which sees the real HTMLMediaElement value rather than the one the
 * extension reports, so a patch that only fooled itself would fail here.
 *
 * The browser is killed and its test profile sent to the Recycle Bin at the end.
 */
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const root = process.env.AV_ROOT
  ? resolve(process.env.AV_ROOT)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..');

const BROWSERS = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files/Vivaldi/Application/vivaldi.exe',
];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let checks = 0;
let failures = 0;

function ok(condition, label, detail) {
  checks++;
  if (condition) {
    console.log('  ok    ' + label);
    return true;
  }
  failures++;
  console.log('  FAIL  ' + label + (detail === undefined ? '' : '\n        ' + detail));
  return false;
}

function near(actual, expected, label, tolerance = 0.011) {
  const good = typeof actual === 'number' && Math.abs(actual - expected) <= tolerance;
  return ok(good, label, 'expected ' + expected + ', got ' + actual);
}

/* ---- a page with media on it --------------------------------------------- */

function toneWav(seconds = 1, rate = 8000) {
  const samples = seconds * rate;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(Math.round(Math.sin((i / rate) * Math.PI * 2 * 220) * 3000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>absoluteVolume e2e</title></head>
<body>
  <audio id="a" src="/tone.wav" preload="none" loop></audio>
  <video id="v" src="/tone.wav" preload="none" loop width="160"></video>
</body>
</html>`;

// A player that re-applies a stale "muted" state whenever it sees a volume
// change it did not make, the way the Reddit feed player does.
const PLAYER = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>absoluteVolume player</title></head>
<body>
  <audio id="p" src="/tone.wav" preload="none" loop></audio>
  <script>
    var p = document.getElementById('p');
    window.__mutes = 0;
    window.__enforce = false;
    p.addEventListener('volumechange', function () {
      if (window.__enforce) { p.muted = true; window.__mutes++; }
    });
    // the element is audible, but the store still says muted
    window.__enforce = true;
  </script>
</body>
</html>`;

// A web-component player: the <video> lives in a shadow root and starts muted,
// the way Reddit's feed player is built.
const SHADOW_PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>absoluteVolume shadow</title></head>
<body>
  <div id="host"></div>
  <script>
    const root = document.getElementById('host').attachShadow({ mode: 'open' });
    root.innerHTML = '<video id="sv" src="/tone.wav" preload="none" muted loop></video>';
  </script>
</body>
</html>`;

// The shadow page inside a frame: a pill in a frame only appears while that
// frame plays, so this proves the shadow root was found without relying on
// where the pill sits.
const SHADOW_FRAME = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>absoluteVolume shadow frame</title></head>
<body>
  <iframe id="f" src="/shadow" style="width:640px;height:360px"></iframe>
</body>
</html>`;

function startServer() {
  const wav = toneWav();
  const server = createServer((request, response) => {
    if (request.url === '/tone.wav') {
      response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'accept-ranges': 'none' });
      response.end(wav);
      return;
    }
    if (request.url === '/player') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(PLAYER);
      return;
    }
    if (request.url === '/shadow') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(SHADOW_PAGE);
      return;
    }
    if (request.url === '/shadowframe') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(SHADOW_FRAME);
      return;
    }
    // The top page embeds a player from another site, the way streaming sites do.
    const host = String(request.headers.host || '').split(':')[0];
    const body =
      host === '127.0.0.1'
        ? PAGE.replace('</body>', `  <iframe id="embedded" src="http://a.av.test:${server.address().port}/"></iframe>\n</body>`)
        : PAGE;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(body);
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done({ server, port: server.address().port }));
  });
}

async function freePort() {
  return new Promise((done) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

/* ---- a very small CDP client --------------------------------------------- */

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];

    socket.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result);
        return;
      }
      this.events.push(message);
    };
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) rejectPromise(new Error(method + ' timed out'));
      }, 20000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        },
      });
      this.socket.send(JSON.stringify(payload));
    });
  }
}

function connect(url) {
  return new Promise((done, fail) => {
    const socket = new WebSocket(url);
    socket.onopen = () => done(new Cdp(socket));
    socket.onerror = () => fail(new Error('cannot reach the browser debugging socket'));
  });
}

async function waitFor(fn, label, timeout = 20000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(120);
  }
  throw new Error('timed out waiting for ' + label + (last ? ' (' + last.message + ')' : ''));
}

/* ---- browser ------------------------------------------------------------- */

function findBrowser() {
  for (const path of BROWSERS) if (existsSync(path)) return path;
  throw new Error('no Chromium browser found in ' + BROWSERS.join(', '));
}

async function launch(browser, profile, port) {
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--remote-debugging-port=' + port,
      '--remote-allow-origins=*',
      '--user-data-dir=' + profile,
      '--disable-extensions-except=' + root,
      '--load-extension=' + root,
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--autoplay-policy=no-user-gesture-required',
      // Two different hostnames that share one main domain, for the subdomain check.
      '--host-resolver-rules=MAP a.av.test 127.0.0.1, MAP b.av.test 127.0.0.1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const log = [];
  child.stderr.on('data', (chunk) => log.push(String(chunk)));
  child.stdout.on('data', (chunk) => log.push(String(chunk)));
  child.on('error', (error) => log.push('spawn error: ' + error.message));

  const endpoint = await waitFor(
    async () => {
      const response = await fetch('http://127.0.0.1:' + port + '/json/version').catch(() => null);
      if (!response || !response.ok) return null;
      const info = await response.json();
      return info.webSocketDebuggerUrl || null;
    },
    'the browser debugging endpoint'
  );

  return { child, log, cdp: await connect(endpoint) };
}

async function openTarget(cdp, url) {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  return { targetId, sessionId };
}

async function evaluate(cdp, sessionId, expression, awaitPromise = false) {
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise, userGesture: true },
    sessionId
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

/** Reads the real element volume, from a world the extension did not patch. */
async function inIsolatedWorld(cdp, sessionId, expression) {
  const { frameTree } = await cdp.send('Page.getFrameTree', {}, sessionId);
  const { executionContextId } = await cdp.send(
    'Page.createIsolatedWorld',
    { frameId: frameTree.frame.id, worldName: 'absoluteVolume probe' },
    sessionId
  );
  const result = await cdp.send(
    'Runtime.evaluate',
    { expression, contextId: executionContextId, returnByValue: true },
    sessionId
  );
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}

async function nativeVolume(cdp, sessionId) {
  const raw = await inIsolatedWorld(
    cdp,
    sessionId,
    'JSON.stringify({a: document.getElementById("a").volume, v: document.getElementById("v").volume})'
  );
  return JSON.parse(raw);
}

async function nativeVolumeOf(cdp, sessionId, id) {
  return inIsolatedWorld(cdp, sessionId, `document.getElementById(${JSON.stringify(id)}).volume`);
}

/* ---- the run ------------------------------------------------------------- */

const browser = findBrowser();
const profile = mkdtempSync(join(tmpdir(), 'absoluteVolume-e2e-'));
console.log('browser  ' + browser);
console.log('profile  ' + profile);
console.log('');

const { server, port: pagePort } = await startServer();
const pageUrl = 'http://127.0.0.1:' + pagePort + '/';
const debugPort = await freePort();

let launched = null;
let extensionId = '';

try {
  launched = await launch(browser, profile, debugPort);
  const { cdp } = launched;

  /* -- the extension is loaded -- */
  const extensionsTarget = await openTarget(cdp, 'chrome://extensions');
  extensionId = await waitFor(
    async () => {
      const value = await evaluate(
        cdp,
        extensionsTarget.sessionId,
        `new Promise((done) => {
           try {
             chrome.developerPrivate.getExtensionsInfo({ includeDisabled: true, includeTerminated: true },
               (list) => done(JSON.stringify(list.map((each) => ({ id: each.id, name: each.name })))));
           } catch (error) { done('ERR ' + error.message); }
         })`,
        true
      );
      if (typeof value !== 'string' || value.startsWith('ERR')) return null;
      const found = JSON.parse(value).find((each) => each.name === 'absoluteVolume');
      return found ? found.id : null;
    },
    'absoluteVolume to be listed in chrome://extensions'
  ).catch((error) => {
    throw new Error(error.message + '\n' + launched.log.join('').split('\n').slice(-12).join('\n'));
  });

  ok(/^[a-p]{32}$/.test(extensionId), 'extension loaded with an id', extensionId);

  /* -- the popup, which is how a user sets a level -- */
  const popup = await openTarget(cdp, 'chrome-extension://' + extensionId + '/src/popup.html');
  await waitFor(async () => (await evaluate(cdp, popup.sessionId, 'document.readyState')) === 'complete', 'the popup to load');
  ok(true, 'popup loads');

  const setStorage = async (patch) => {
    await evaluate(
      cdp,
      popup.sessionId,
      `chrome.storage.local.set(${JSON.stringify(patch)}).then(() => true)`,
      true
    );
    await sleep(220);
  };
  const clearStorage = async () => {
    await evaluate(cdp, popup.sessionId, 'chrome.storage.local.clear().then(() => true)', true);
    await sleep(220);
  };

  await clearStorage();

  /* -- a page with media on it -- */
  const page = await openTarget(cdp, pageUrl);
  await waitFor(async () => (await evaluate(cdp, page.sessionId, 'document.readyState')) === 'complete', 'the test page');
  await waitFor(async () => (await nativeVolume(cdp, page.sessionId)).a !== undefined, 'the audio element');

  near((await nativeVolume(cdp, page.sessionId)).a, 1, 'untouched page plays at full volume');

  await setStorage({ master: 0.5 });
  near((await nativeVolume(cdp, page.sessionId)).a, 0.5, 'master 50% halves the element volume');
  near((await nativeVolume(cdp, page.sessionId)).v, 0.5, 'the video element follows too');

  await setStorage({ master: 0.5, sites: { '127.0.0.1': 0.5 } });
  near((await nativeVolume(cdp, page.sessionId)).a, 0.25, 'a site level multiplies with the master');

  /* -- a player in a cross-origin iframe follows the page, not its own host -- */
  const embedded = await waitFor(async () => {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const info = targetInfos.find((each) => each.url.includes('a.av.test'));
    if (!info) return null;
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: info.targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    return sessionId;
  }, 'the embedded player frame');

  await waitFor(async () => (await nativeVolumeOf(cdp, embedded, 'v')) !== undefined, 'the embedded video');
  near(await nativeVolumeOf(cdp, embedded, 'v'), 0.25, 'a cross-origin player follows the page it is embedded in');

  await setStorage({ master: 0.5, sites: { '127.0.0.1': 0.5, 'a.av.test': 0.2 } });
  near(await nativeVolumeOf(cdp, embedded, 'v'), 0.25, "the player's own host level does not reach it");
  await setStorage({ master: 0.5, sites: { '127.0.0.1': 0.5 } });

  /* the page keeps its own value, and the two multiply */
  await evaluate(cdp, page.sessionId, 'document.getElementById("a").volume = 0.8');
  await sleep(150);
  const readBack = await evaluate(cdp, page.sessionId, 'document.getElementById("a").volume');
  near(readBack, 0.8, 'the page reads back the volume it set');
  near((await nativeVolume(cdp, page.sessionId)).a, 0.2, 'the page volume is scaled underneath (0.8 x 0.25)');

  await evaluate(cdp, page.sessionId, 'document.getElementById("a").volume = 0');
  await sleep(120);
  near((await nativeVolume(cdp, page.sessionId)).a, 0, 'a page mute stays muted');

  await evaluate(cdp, page.sessionId, 'document.getElementById("a").volume = 1');
  await sleep(120);

  /* media added later is caught */
  await evaluate(
    cdp,
    page.sessionId,
    'const late = document.createElement("audio"); late.id = "late"; late.src = "/tone.wav"; document.body.append(late); true'
  );
  await sleep(300);
  near(await nativeVolumeOf(cdp, page.sessionId, 'late'), 0.25, 'an element added after load is scaled on arrival');

  /* an element created away from the document, given a volume, then inserted */
  await evaluate(
    cdp,
    page.sessionId,
    'const off = new Audio("/tone.wav"); off.id = "off"; off.volume = 0.6; document.body.append(off); true'
  );
  await sleep(300);
  near(await nativeVolumeOf(cdp, page.sessionId, 'off'), 0.15, 'a detached element keeps the volume the page gave it (0.6 x 0.25)');
  near(await evaluate(cdp, page.sessionId, 'document.getElementById("off").volume'), 0.6, 'and still reports 0.6 to the page');

  await setStorage({ master: 0 });
  near((await nativeVolume(cdp, page.sessionId)).a, 0, 'master 0 silences the page');

  /* -- two hostnames, one main domain ---------------------------------------- */
  const alpha = await openTarget(cdp, 'http://a.av.test:' + pagePort + '/');
  const beta = await openTarget(cdp, 'http://b.av.test:' + pagePort + '/');
  for (const target of [alpha, beta]) {
    await waitFor(async () => (await evaluate(cdp, target.sessionId, 'document.readyState')) === 'complete', 'a subdomain page');
    await evaluate(cdp, target.sessionId, 'document.getElementById("a").play().catch(() => 0)');
  }
  await sleep(400);

  await setStorage({ master: 0.5, sites: { '127.0.0.1': 0.5, 'a.av.test': 0.4 } });
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.2, 'a.av.test uses the level stored for that hostname');
  near(await nativeVolumeOf(cdp, beta.sessionId, 'a'), 0.5, 'b.av.test is not affected by its neighbour');
  near((await nativeVolume(cdp, page.sessionId)).a, 0.25, 'and 127.0.0.1 keeps its own level');

  /* -- survives a reload, which is what "does not reset" means at this level -- */
  await cdp.send('Page.reload', { ignoreCache: false }, page.sessionId);
  await waitFor(async () => (await evaluate(cdp, page.sessionId, 'document.readyState')) === 'complete', 'the reload');
  await waitFor(
    async () => {
      const value = (await nativeVolume(cdp, page.sessionId)).a;
      return value !== undefined && Math.abs(value - 0.25) <= 0.011;
    },
    'the level to be re-applied after a reload'
  ).then(
    () => ok(true, 'a reloaded page comes back at the stored level'),
    (error) => ok(false, 'a reloaded page comes back at the stored level', error.message)
  );

  /* -- the popup's own controls ---------------------------------------------- */
  // The mixer lists the site you are looking at, so make that tab the active
  // one and reload the popup: whether headless audio counts as "audible" is
  // not reliable enough to depend on.
  await cdp.send('Target.activateTarget', { targetId: alpha.targetId });
  await evaluate(cdp, popup.sessionId, 'location.reload()');
  await sleep(900);

  const listed = await waitFor(
    () =>
      evaluate(
        cdp,
        popup.sessionId,
        `JSON.stringify([...document.querySelectorAll('.channel')].map((li) => li.dataset.domain))`
      ).then((raw) => {
        const domains = JSON.parse(raw);
        return domains.includes('a.av.test') ? domains : null;
      }),
    'the mixer to list the playing site'
  ).catch(() => null);
  ok(Array.isArray(listed), 'the mixer lists the site that is playing', JSON.stringify(listed));

  const moved = await evaluate(
    cdp,
    popup.sessionId,
    `(() => {
       const row = [...document.querySelectorAll('.channel')].find((li) => li.dataset.domain === 'a.av.test');
       if (!row) return 'missing';
       const input = row.querySelector('input[type="range"]');
       input.value = '80';
       input.dispatchEvent(new Event('input', { bubbles: true }));
       input.dispatchEvent(new Event('change', { bubbles: true }));
       return 'ok';
     })()`
  );
  ok(moved === 'ok', 'the mixer slider for av.test exists', moved);
  await sleep(400);
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.4, 'dragging that slider to 80% changes the page (0.5 x 0.8)');
  const shownPercent = await evaluate(
    cdp,
    popup.sessionId,
    `[...document.querySelectorAll('.channel')].find((li) => li.dataset.domain === 'a.av.test').querySelector('.value').textContent`
  );
  ok(shownPercent === '80%', 'the row shows the new level', shownPercent);

  /* -- a long drag must keep the pointer for its whole length ---------------- */
  await cdp.send('Page.bringToFront', {}, popup.sessionId);
  await evaluate(
    cdp,
    popup.sessionId,
    `(() => {
       window.__drag = { cancel: 0, lost: 0, moves: 0, down: false };
       document.addEventListener('pointerdown', () => { window.__drag.down = true; }, true);
       document.addEventListener('pointerup', () => { window.__drag.down = false; }, true);
       document.addEventListener('pointercancel', () => { window.__drag.cancel++; }, true);
       document.addEventListener('lostpointercapture', () => {
         // the implicit capture is always released after pointerup; only a loss
         // while the button is still down means the drag was dropped
         if (window.__drag.down) window.__drag.lost++;
       }, true);
       document.addEventListener('input', () => { window.__drag.moves++; }, true);
       const row = [...document.querySelectorAll('.channel')].find((li) => li.dataset.domain === 'a.av.test');
       row.scrollIntoView({ block: 'center' });
       return true;
     })()`
  );
  await sleep(300);

  const track = JSON.parse(
    await evaluate(
      cdp,
      popup.sessionId,
      `(() => {
         const row = [...document.querySelectorAll('.channel')].find((li) => li.dataset.domain === 'a.av.test');
         const input = row.querySelector('input[type="range"]');
         const box = input.getBoundingClientRect();
         return JSON.stringify({ x: box.left, y: box.top, w: box.width, h: box.height, value: Number(input.value) });
       })()`
    )
  );

  // The thumb centre sits 6px in from each end of a 12px thumb.
  const thumbX = (fraction) => track.x + 6 + (track.w - 12) * fraction;
  const y = track.y + track.h / 2;
  const mouse = (type, x, buttons) =>
    cdp.send(
      'Input.dispatchMouseEvent',
      { type, x, y, button: 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 },
      popup.sessionId
    );

  const from = track.value / 100;
  const to = 0.3;
  await mouse('mousePressed', thumbX(from), 1);
  await sleep(60);
  for (let step = 1; step <= 14; step++) {
    await mouse('mouseMoved', thumbX(from + ((to - from) * step) / 14), 1);
    await sleep(120); // more than one 1s refresh happens inside this drag
  }
  await mouse('mouseReleased', thumbX(to), 0);
  await sleep(400);

  const drag = JSON.parse(
    await evaluate(
      cdp,
      popup.sessionId,
      `(() => {
         const row = [...document.querySelectorAll('.channel')].find((li) => li.dataset.domain === 'a.av.test');
         const input = row.querySelector('input[type="range"]');
         return JSON.stringify({ ...window.__drag, value: Number(input.value) });
       })()`
    )
  );
  ok(drag.cancel === 0 && drag.lost === 0, 'a held slider is never let go mid-drag', JSON.stringify(drag));
  ok(drag.moves >= 10, 'the drag produced a stream of updates', JSON.stringify(drag));
  ok(Math.abs(drag.value - 30) <= 2, 'the thumb follows the pointer all the way', String(drag.value));
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.15, 'the page follows a real drag across a refresh (0.5 x 0.3)');

  /* -- the narrow 20 / 10 / 5 percent scales ---------------------------------- */
  const rowScript = `[...document.querySelectorAll('.channel')].find((li) => li.dataset.domain === 'a.av.test')`;
  const pickRange = async (max) => {
    await evaluate(cdp, popup.sessionId, `${rowScript}.querySelector('.ranges button[data-max="${max}"]').click()`);
    await sleep(320);
  };
  const readRow = () =>
    evaluate(
      cdp,
      popup.sessionId,
      `(() => {
         const row = ${rowScript};
         const input = row.querySelector('input[type="range"]');
         return JSON.stringify({
           max: input.max,
           step: input.step,
           value: Number(input.value),
           shown: row.querySelector('.value').textContent,
           chosen: [...row.querySelectorAll('.ranges button')]
             .filter((button) => button.getAttribute('aria-pressed') === 'true')
             .map((button) => button.dataset.max),
         });
       })()`
    ).then(JSON.parse);

  await pickRange(10);
  let state = await readRow();
  ok(state.max === '10' && state.step === '0.1', 'the 10% scale gives a 0-10 track in 0.1 steps', JSON.stringify(state));
  ok(state.chosen.length === 1 && state.chosen[0] === '10', 'only the 10% scale reads as chosen', JSON.stringify(state.chosen));
  near(state.value, 10, 'a site above 10% is brought into the 10% track');

  await evaluate(
    cdp,
    popup.sessionId,
    `(() => {
       const input = ${rowScript}.querySelector('input[type="range"]');
       input.value = '1.5';
       input.dispatchEvent(new Event('input', { bubbles: true }));
       input.dispatchEvent(new Event('change', { bubbles: true }));
       return true;
     })()`
  );
  await sleep(400);

  state = await readRow();
  ok(state.shown === '1.5%', 'the row shows one decimal', state.shown);
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.0075, '1.5% under a 50% master plays at 0.0075', 0.002);

  const saved = JSON.parse(
    await evaluate(
      cdp,
      popup.sessionId,
      `chrome.storage.local.get({ sites: {}, ranges: {} }).then((all) => JSON.stringify(all))`,
      true
    )
  );
  ok(Math.abs(saved.sites['a.av.test'] - 0.015) < 0.0005, 'the stored level keeps the decimal', JSON.stringify(saved.sites));
  ok(saved.ranges['a.av.test'] === 10, 'the chosen scale is remembered for that site', JSON.stringify(saved.ranges));

  await pickRange(5);
  state = await readRow();
  ok(state.max === '5' && state.step === '0.05', 'the 5% scale is 100 steps of 0.05%', JSON.stringify(state));
  ok(Math.abs(state.value - 1.5) < 0.001, 'narrowing the track does not move the level', JSON.stringify(state));

  await evaluate(
    cdp,
    popup.sessionId,
    `(() => {
       const input = ${rowScript}.querySelector('input[type="range"]');
       input.value = '1.05';
       input.dispatchEvent(new Event('input', { bubbles: true }));
       input.dispatchEvent(new Event('change', { bubbles: true }));
       return true;
     })()`
  );
  await sleep(400);

  state = await readRow();
  ok(state.shown === '1.05%', 'the row shows two decimals when the step needs them', state.shown);
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.00525, '1.05% under a 50% master plays at 0.00525', 0.0002);

  await pickRange(2);
  state = await readRow();
  ok(state.max === '2' && state.step === '0.02', 'the 2% scale is 100 steps of 0.02%', JSON.stringify(state));

  await evaluate(
    cdp,
    popup.sessionId,
    `(() => {
       const input = ${rowScript}.querySelector('input[type="range"]');
       input.value = '1.44';
       input.dispatchEvent(new Event('input', { bubbles: true }));
       input.dispatchEvent(new Event('change', { bubbles: true }));
       return true;
     })()`
  );
  await sleep(400);

  state = await readRow();
  ok(state.shown === '1.44%', 'the 2% scale reports hundredths', state.shown);
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.0072, '1.44% under a 50% master plays at 0.0072', 0.0001);

  await pickRange(1);
  state = await readRow();
  ok(state.max === '1' && state.step === '0.01', 'the 1% scale is 100 steps of 0.01%', JSON.stringify(state));
  near(state.value, 1, 'a level above 1% is brought down to 1%', 0.001);

  await evaluate(
    cdp,
    popup.sessionId,
    `(() => {
       const input = ${rowScript}.querySelector('input[type="range"]');
       input.value = '0.35';
       input.dispatchEvent(new Event('input', { bubbles: true }));
       input.dispatchEvent(new Event('change', { bubbles: true }));
       return true;
     })()`
  );
  await sleep(400);

  state = await readRow();
  ok(state.shown === '0.35%', 'the 1% scale reports hundredths', state.shown);
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.00175, '0.35% under a 50% master plays at 0.00175', 0.00002);

  await pickRange(20);
  state = await readRow();
  ok(state.max === '20' && state.step === '0.2', 'the 20% scale is 100 steps of 0.2%', JSON.stringify(state));

  await evaluate(
    cdp,
    popup.sessionId,
    `(() => {
       const input = ${rowScript}.querySelector('input[type="range"]');
       input.value = '12.4';
       input.dispatchEvent(new Event('input', { bubbles: true }));
       input.dispatchEvent(new Event('change', { bubbles: true }));
       return true;
     })()`
  );
  await sleep(400);

  state = await readRow();
  ok(state.shown === '12.4%', 'the 20% scale reports the level it reached', state.shown);
  near(await nativeVolumeOf(cdp, alpha.sessionId, 'a'), 0.062, '12.4% under a 50% master plays at 0.062', 0.0002);

  await pickRange(100);
  state = await readRow();
  ok(state.max === '100' && state.step === '1' && state.shown === '12.4%', 'back on 0-100 the level and its decimal survive', JSON.stringify(state));

  const cleared = JSON.parse(
    await evaluate(cdp, popup.sessionId, `chrome.storage.local.get({ ranges: {} }).then((all) => JSON.stringify(all))`, true)
  );
  ok(cleared.ranges['a.av.test'] === undefined, 'choosing 100% clears the stored scale', JSON.stringify(cleared.ranges));

  await evaluate(cdp, popup.sessionId, `document.getElementById('mute').click()`);
  await sleep(400);
  near((await nativeVolume(cdp, page.sessionId)).a, 0, 'the mute button silences every site');
  const popupShows = await evaluate(cdp, popup.sessionId, `document.getElementById('master-value').textContent`);
  ok(popupShows === '0%', 'the popup shows 0% while muted', popupShows);

  await evaluate(cdp, popup.sessionId, `document.getElementById('mute').click()`);
  await sleep(400);
  near((await nativeVolume(cdp, page.sessionId)).a, 0.25, 'unmuting restores the previous master level');

  /* -- the floating slider --------------------------------------------------- */
  await setStorage({ master: 0.5, sites: { '127.0.0.1': 0.5 }, ranges: {} });
  // A fresh tab: the long-lived one has had its media element loaded, muted and
  // written to many times over, and that element no longer reaches playback.
  const overlayPage = await openTarget(cdp, pageUrl);
  await waitFor(async () => (await evaluate(cdp, overlayPage.sessionId, 'document.readyState')) === 'complete', 'the overlay test page');
  // Playback is requested but not waited for: the pill is always visible, and
  // the anchoring test later is the one that needs a video that really plays.
  await evaluate(cdp, overlayPage.sessionId, 'document.getElementById("a").play().catch(() => 0)');
  await sleep(500);

  const widget = () =>
    inIsolatedWorld(
      cdp,
      overlayPage.sessionId,
      `(() => {
         const host = document.getElementById('absolute-volume-overlay');
         const card = host && host.shadowRoot && host.shadowRoot.querySelector('.card');
         if (!card) return JSON.stringify({ present: false });
         const pct = card.querySelector('.pct');
         return JSON.stringify({
           present: true,
           shown: card.classList.contains('shown'),
           pct: pct.textContent,
           role: pct.getAttribute('role'),
         });
       })()`
    ).then(JSON.parse);

  const shown = await waitFor(async () => {
    const state = await widget();
    // paint() runs when storage arrives, a moment after the card is shown
    return state.present && state.shown && state.pct === '50%' ? state : null;
  }, 'the floating bar to appear');

  ok(shown.role === 'slider', 'the percentage is the slider', shown.role);
  ok(shown.pct === '50%', 'it shows the site level', shown.pct);

  /* drag the percentage: one pixel per step, the step following the level */
  const dragPct = async (pixels) => {
    const box = JSON.parse(
      await inIsolatedWorld(
        cdp,
        overlayPage.sessionId,
        `(() => {
           const pct = document.getElementById('absolute-volume-overlay').shadowRoot.querySelector('.pct');
           const rect = pct.getBoundingClientRect();
           return JSON.stringify({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
         })()`
      )
    );
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 }, overlayPage.sessionId);
    for (let step = 1; step <= Math.abs(pixels); step++) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + Math.sign(pixels) * step, y: box.y, button: 'left', buttons: 1 }, overlayPage.sessionId);
    }
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x + pixels, y: box.y, button: 'left', buttons: 0, clickCount: 1 }, overlayPage.sessionId);
    await sleep(250);
    return widget();
  };

  // 50% -> 20% is 30 pixels of 1% steps
  // The step follows the level: the same 10px covers 10% high up but only 2%
  // under 20 and 1% under 10. Each starting point is set exactly, so the
  // bracket is known; exact pixel counts are not asserted, since a synthetic
  // mouse move can coalesce.
  const pctNumber = (state) => Number(String(state.pct).replace('%', ''));

  const drop = async (start) => {
    await setStorage({ sites: { '127.0.0.1': start } });
    await sleep(300);
    return start - pctNumber(await dragPct(-20)) / 100;
  };

  const coarse = await drop(0.5);
  ok(Math.abs(coarse - 0.1) <= 0.011, '20px at 50% takes 10%, one step per 2px', String(coarse));

  const mid = await drop(0.19);
  ok(Math.abs(mid - 0.02) <= 0.0025, '20px at 19% takes 2%, at 0.2% a step', String(mid));

  const fine = await drop(0.09);
  ok(Math.abs(fine - 0.01) <= 0.0015, '20px at 9% takes 1%, at 0.1% a step', String(fine));

  /* holding the pointer at the edge keeps sliding instead of stopping */
  await setStorage({ sites: { '127.0.0.1': 0 } });
  await sleep(300);
  const pctBox = JSON.parse(
    await inIsolatedWorld(
      cdp,
      overlayPage.sessionId,
      `(() => {
         const pct = document.getElementById('absolute-volume-overlay').shadowRoot.querySelector('.pct');
         const rect = pct.getBoundingClientRect();
         return JSON.stringify({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
       })()`
    )
  );
  const edgeX = (await evaluate(cdp, overlayPage.sessionId, 'innerWidth')) - 2;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pctBox.x, y: pctBox.y, button: 'left', buttons: 1, clickCount: 1 }, overlayPage.sessionId);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: edgeX, y: pctBox.y, button: 'left', buttons: 1 }, overlayPage.sessionId);
  const atEdge = pctNumber(await widget());
  await sleep(400);
  const stillHeld = pctNumber(await widget());
  ok(stillHeld > atEdge + 0.1, 'holding at the edge keeps sliding', atEdge + ' -> ' + stillHeld);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: edgeX, y: pctBox.y, button: 'left', buttons: 0, clickCount: 1 }, overlayPage.sessionId);
  await sleep(300);
  const afterRelease = pctNumber(await widget());
  await sleep(500);
  ok(pctNumber(await widget()) === afterRelease, 'and stops when released', afterRelease + ' -> ' + (await widget()).pct);

  const pillNow = pctNumber(await widget()) / 100;
  near(await nativeVolumeOf(cdp, overlayPage.sessionId, 'a'), 0.5 * pillNow, 'the page follows the pill', 0.0003);

  const synced = JSON.parse(
    await evaluate(
      cdp,
      popup.sessionId,
      `chrome.storage.local.get({ sites: {} }).then((all) => JSON.stringify(all))`,
      true
    )
  );
  const storedLevel = synced.sites['127.0.0.1'];
  ok(Math.abs(storedLevel - pillNow) < 0.0005, 'the level is shared with the popup', JSON.stringify(synced.sites));

  // The popup lists the tab you are on, so read its row from that tab.
  const expectedLabel = String(Math.round(storedLevel * 10000) / 100) + '%';
  await cdp.send('Target.activateTarget', { targetId: overlayPage.targetId });
  await evaluate(cdp, popup.sessionId, 'location.reload()');
  await sleep(900);
  const popupRow = await waitFor(
    async () => {
      const text = await evaluate(
        cdp,
        popup.sessionId,
        `(() => {
           const row = [...document.querySelectorAll('.channel')].find((li) => li.dataset.domain === '127.0.0.1');
           return row ? row.querySelector('.value').textContent : 'missing';
         })()`
      );
      // the row is rebuilt by the once-a-second refresh, so it can be absent for a moment
      return text === expectedLabel ? text : null;
    },
    'the popup row to catch up'
  ).catch(() => 'missing');
  ok(popupRow === expectedLabel, 'the popup row shows what the floating bar set', popupRow + ' vs ' + expectedLabel);

  /* the switch in the popup turns the floating bar off and on */
  await evaluate(cdp, popup.sessionId, `document.getElementById('overlay-toggle').click()`);
  await waitFor(async () => {
    const state = await widget();
    return state.present && !state.shown;
  }, 'the floating slider to hide when switched off').then(
    () => ok(true, 'the switch turns the floating bar off'),
    (error) => ok(false, 'the switch turns the floating bar off', error.message)
  );
  await evaluate(cdp, popup.sessionId, `document.getElementById('overlay-toggle').click()`);
  await waitFor(async () => {
    const state = await widget();
    return state.present && state.shown;
  }, 'the floating slider to come back when switched on').then(
    () => ok(true, 'the switch turns it back on'),
    (error) => ok(false, 'the switch turns it back on', error.message)
  );


  /* drag it somewhere else, and check the place is kept */
  const cardBox = (sessionId) =>
    inIsolatedWorld(
      cdp,
      sessionId,
      `(() => {
         const card = document.getElementById('absolute-volume-overlay').shadowRoot.querySelector('.card');
         const box = card.getBoundingClientRect();
         return JSON.stringify({ x: box.left, y: box.top, w: box.width, h: box.height });
       })()`
    ).then(JSON.parse);

  /* it only ever moves when dragged */
  const boxBefore = await cardBox(overlayPage.sessionId);
  await evaluate(cdp, overlayPage.sessionId, 'document.getElementById("a").pause(); true');
  await sleep(1200);
  const boxPaused = await cardBox(overlayPage.sessionId);
  ok(boxBefore.x === boxPaused.x && boxBefore.y === boxPaused.y, 'pausing does not move it', JSON.stringify({ boxBefore, boxPaused }));
  await evaluate(cdp, overlayPage.sessionId, 'document.getElementById("a").play().catch(() => 0)');
  await sleep(1200);
  const boxPlaying = await cardBox(overlayPage.sessionId);
  ok(boxBefore.x === boxPlaying.x && boxBefore.y === boxPlaying.y, 'playing does not move it either', JSON.stringify({ boxBefore, boxPlaying }));
  const before = await cardBox(overlayPage.sessionId);
  const dragX = before.x + 10;
  const dragY = before.y + 10;
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: dragX, y: dragY, button: 'left', buttons: 1, clickCount: 1 }, overlayPage.sessionId);
  for (let step = 1; step <= 6; step++) {
    // right and up, away from the viewport edges the card is clamped to
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: dragX + step * 8, y: dragY - step * 4, button: 'left', buttons: 1 }, overlayPage.sessionId);
    await sleep(40);
  }
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: dragX + 48, y: dragY - 24, button: 'left', buttons: 0, clickCount: 1 }, overlayPage.sessionId);
  await sleep(400);

  const after = await cardBox(overlayPage.sessionId);
  ok(Math.abs(after.x - (before.x + 48)) <= 2 && Math.abs(after.y - (before.y - 24)) <= 2, 'the card follows a drag', JSON.stringify({ before, after }));

  const keptOffset = JSON.parse(
    await evaluate(cdp, popup.sessionId, `chrome.storage.local.get({ overlayOffset: {} }).then((all) => JSON.stringify(all.overlayOffset))`, true)
  );
  const ownOffset = keptOffset && keptOffset['127.0.0.1'];
  ok(ownOffset && Number.isFinite(ownOffset.dx) && Number.isFinite(ownOffset.dy), 'the place is stored for that site', JSON.stringify(keptOffset));

  /* the pill fades when the pointer rests, and comes back when it moves */
  const pillIdle = () =>
    inIsolatedWorld(
      cdp,
      overlayPage.sessionId,
      `(() => {
         const card = document.getElementById('absolute-volume-overlay').shadowRoot.querySelector('.card');
         return card.classList.contains('idle') ? 'idle' : 'awake';
       })()`
    );

  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 700, y: 300, button: 'none', buttons: 0 }, overlayPage.sessionId);
  await sleep(3200);
  ok((await pillIdle()) === 'idle', 'it fades out after the pointer rests');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 701, y: 300, button: 'none', buttons: 0 }, overlayPage.sessionId);
  await sleep(200);
  ok((await pillIdle()) === 'awake', 'and comes back as soon as the pointer moves');

  /* it stays on screen when nothing plays */
  await evaluate(cdp, overlayPage.sessionId, 'document.getElementById("a").pause(); true');
  await sleep(900);
  const afterPause = await widget();
  ok(afterPause.present && afterPause.shown, 'it stays when playback pauses', JSON.stringify(afterPause));

  /* -- a web-component player: video in a shadow root, muted first ---------- */
  // A pill in a frame only appears while that frame plays, so this checks
  // shadow-root discovery as well: nothing in the light DOM is playing.
  const framePage = await openTarget(cdp, pageUrl + 'shadowframe');
  await waitFor(async () => (await evaluate(cdp, framePage.sessionId, 'document.readyState')) === 'complete', 'the shadow frame page');
  const innerDoc = 'document.getElementById("f").contentDocument';
  await waitFor(
    async () => await evaluate(cdp, framePage.sessionId, `!!(${innerDoc} && ${innerDoc}.getElementById("host"))`),
    'the shadow page inside the iframe'
  );

  const shadowVideo = `${innerDoc}.getElementById('host').shadowRoot.getElementById('sv')`;
  await evaluate(cdp, framePage.sessionId, `${shadowVideo}.play().catch(() => 0)`);
  // Headless media sometimes stalls mid-load; pressing play again gets it going.
  let shadowPlaying = false;
  const shadowStarted = Date.now();
  while (Date.now() - shadowStarted < 20000) {
    await sleep(500);
    if (await evaluate(cdp, framePage.sessionId, `${shadowVideo}.currentTime > 0.2`)) {
      shadowPlaying = true;
      break;
    }
    await evaluate(cdp, framePage.sessionId, `${shadowVideo}.play().catch(() => 0)`);
  }
  ok(shadowPlaying, 'a video in a shadow root really plays');

  const framePill = () =>
    evaluate(
      cdp,
      framePage.sessionId,
      `(() => {
         const doc = ${innerDoc};
         const host = doc && doc.getElementById('absolute-volume-overlay');
         const card = host && host.shadowRoot && host.shadowRoot.querySelector('.card');
         return JSON.stringify({
           pill: card && card.classList.contains('shown') ? 'shown' : 'hidden',
           playing: doc && doc.documentElement.getAttribute('data-av-playing'),
         });
       })()`
    ).then(JSON.parse);

  await sleep(1500);
  const beforeUnmute = await framePill();
  ok(beforeUnmute.pill === 'hidden', 'a muted video in a frame gets no pill', JSON.stringify(beforeUnmute));
  ok(beforeUnmute.playing === '0', 'and the page patch reports nothing playing', JSON.stringify(beforeUnmute));

  await evaluate(cdp, framePage.sessionId, `${shadowVideo}.muted = false`);
  await waitFor(async () => (await framePill()).pill === 'shown', 'the pill after unmuting').then(
    () => ok(true, 'unmuting brings the pill to a shadow-root player'),
    (error) => ok(false, 'unmuting brings the pill to a shadow-root player', error.message)
  );
  ok((await framePill()).playing === '1', 'the page patch reports it as playing');

  /* -- a player that re-mutes on any volume change --------------------------- */
  const player = await openTarget(cdp, pageUrl + 'player');
  await waitFor(async () => (await evaluate(cdp, player.sessionId, 'document.readyState')) === 'complete', 'the player page');
  await sleep(300);

  await setStorage({ master: 0.5, sites: { '127.0.0.1': 0.5 } });
  await sleep(500);

  near(await nativeVolumeOf(cdp, player.sessionId, 'p'), 0.25, 'the player element carries the level');
  ok(
    (await evaluate(cdp, player.sessionId, 'document.getElementById("p").muted')) === false,
    'a player that re-mutes on volume changes stays unmuted'
  );
  ok((await evaluate(cdp, player.sessionId, 'window.__mutes')) === 0, 'its handler never saw our write');

  await evaluate(cdp, player.sessionId, 'document.getElementById("p").volume = 0.8');
  await sleep(300);
  const pageMute = JSON.parse(
    await evaluate(
      cdp,
      player.sessionId,
      'JSON.stringify({ muted: document.getElementById("p").muted, mutes: window.__mutes })'
    )
  );
  ok(pageMute.muted === true, "the page's own volume change still reaches it", JSON.stringify(pageMute));

  /* -- nothing the extension does touches play/pause ------------------------- */
  await evaluate(cdp, page.sessionId, 'document.getElementById("v").play().catch(() => 0)');
  await sleep(500);

  const playback = async () =>
    JSON.parse(
      await evaluate(
        cdp,
        page.sessionId,
        'JSON.stringify({ paused: document.getElementById("v").paused, playIsNativeLooking: HTMLMediaElement.prototype.play.name })'
      )
    );

  let now = await playback();
  ok(now.paused === false, 'the page can start a video', JSON.stringify(now));
  ok(now.playIsNativeLooking === 'play', 'the patched play still calls itself play', now.playIsNativeLooking);

  await setStorage({ master: 0.4, sites: { '127.0.0.1': 0.3 } });
  await sleep(500);
  now = await playback();
  ok(now.paused === false, 'a level change does not pause a playing video', JSON.stringify(now));

  await setStorage({ master: 0.4, sites: { '127.0.0.1': 0 } });
  await sleep(500);
  now = await playback();
  ok(now.paused === false, 'not even a level of 0 pauses it', JSON.stringify(now));

  await evaluate(cdp, page.sessionId, 'document.getElementById("v").pause(); true');
  await sleep(200);
  await setStorage({ master: 0.5, sites: { '127.0.0.1': 0.5 } });
  await sleep(500);
  now = await playback();
  ok(now.paused === true, 'and a level change does not start a paused video', JSON.stringify(now));

  await evaluate(cdp, page.sessionId, 'document.getElementById("v").play().catch(() => 0)');
  await sleep(400);
  now = await playback();
  ok(now.paused === false, 'the page can start it again afterwards', JSON.stringify(now));

  /* -- no exceptions from the extension -- */
  const noise = launched.log.join('');
  ok(!/Uncaught/.test(noise), 'the browser log has no uncaught errors');
} catch (error) {
  ok(false, 'the run completed', error.message);
} finally {
  try {
    if (launched) {
      await launched.cdp.send('Browser.close');
      await new Promise((done) => {
        const timer = setTimeout(done, 5000);
        launched.child.on('exit', () => {
          clearTimeout(timer);
          done();
        });
      });
    }
  } catch (_) {
    /* the browser is going away either way */
  }
  if (launched && launched.child && !launched.child.killed) {
    try {
      launched.child.kill();
    } catch (_) {
      /* already gone */
    }
  }
  await new Promise((done) => server.close(done));

  await sleep(400);
  try {
    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory('${profile.replace(/'/g, "''")}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
    ]);
  } catch (error) {
    console.log('note: could not recycle the test profile: ' + error.message);
  }
}

console.log('');
if (failures === 0) {
  console.log('PASS  ' + checks + ' checks');
  process.exit(0);
}
console.log('FAIL  ' + failures + ' of ' + checks + ' checks');
process.exit(1);
