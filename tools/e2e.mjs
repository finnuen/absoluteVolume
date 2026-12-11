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
  <audio id="a" src="/tone.wav" preload="auto" loop></audio>
  <video id="v" src="/tone.wav" preload="auto" loop width="160"></video>
</body>
</html>`;

// A player that re-applies a stale "muted" state whenever it sees a volume
// change it did not make, the way the Reddit feed player does.
const PLAYER = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>absoluteVolume player</title></head>
<body>
  <audio id="p" src="/tone.wav" preload="auto" loop></audio>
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
