Direct download latest

load unpacked  :  https://github.com/finnuen/absoluteVolume/releases/latest/download/absoluteVolume.zip

# absoluteVolume

A volume mixer for Chromium browsers: one **master** slider for the whole
browser, plus a slider for every site that is playing sound — the way the Windows
volume mixer lists the apps that are making noise.

![The popup: master at 60%, the Floating control bar switch, and a site at 1.45% on the 5% scale](docs/popup.png)

The level you set belongs to the **hostname**, so `music.youtube.com` and
`www.youtube.com` are two separate entries, and it is remembered after a restart.

## Install

1. Download `absoluteVolume.zip` and unzip it. You get an `absoluteVolume` folder.
2. Open `chrome://extensions` (or `edge://extensions`, `brave://extensions`).
3. Turn on **Developer mode**.
4. **Load unpacked** → pick that folder.
5. Pin the extension so the mixer is one click away.

Nothing side-loads an update for an unpacked extension. To update, replace the
folder's contents and press **Reload** on the extensions page.

## Use

Click the toolbar button. The popup has one master slider and a channel per site
that is currently audible; the site you are looking at is always listed, so a
level can be set before it starts.

- **Master** scales everything, in every tab, on every site.
- **A site's slider** scales that hostname only, so a subdomain keeps its own
  level and nothing leaks up or down. The final level is `master × site`.
- **A player served from another host follows the page around it.** When a site
  embeds its video from a player host or a CDN, that frame uses the level of the
  page in the address bar, so the row you see is the row that works.
- **`100% 20% 10% 5% 2% 1%`** under a site's slider picks that slider's scale, for
  a site so loud that even 2% is too much and 1% is too little. Every scale is
  100 steps: 1%, 0.2%, 0.1%, 0.05%, 0.02% and 0.01% per step. Narrowing the scale
  keeps a level that fits and brings a louder one down to the new maximum;
  widening it leaves the level alone.
- **Mute** (the speaker button) drops the master to 0 and brings the previous
  level back when pressed again.
- **Reset all** puts every slider back to 100. Clicking a site's percentage
  resets that one site.

A **floating bar** also sits on the page: a small pill with a move handle and the
level as a percentage. The percentage is the slider - drag it sideways and the
level changes one step per 2 pixels, with the step following the level on its
own: 1% above 20%, 0.2% between 20 and 10, 0.1% between 10 and 5, 0.05% between 5
and 2, 0.02% between 2 and 1 and 0.01% below that. Holding the pointer at the
edge of the window keeps the level moving instead of stopping there. It is
always on screen, sits exactly where you put it - it never moves on its own -
and is remembered where you left it, across reloads too. It fades away after a
couple of seconds without pointer or keyboard activity, and is back the moment
you move the mouse. The `Floating control bar` switch in the popup turns it off.

Changes apply immediately to tabs that are already open, and are stored in
`chrome.storage.local`, so they survive closing the browser, restarting the
machine, and reloading any page.

## How it works

The extension scales `HTMLMediaElement.volume` for every `<audio>` and `<video>`
in every frame. It does not route audio through the Web Audio API, so nothing
can be silenced by a cross-origin media rule, DRM still plays, and the site's own
volume slider keeps working: the page sets 0.6 and reads back 0.6, while the
element actually plays at `0.6 × master × site`.

- `src/volume.js` runs in the page's world at `document_start` and patches the
  volume accessor.
- `src/bridge.js` runs in the extension's isolated world, works out the hostname,
  and publishes the resulting level as a `data-av-gain` attribute.
- `src/overlay.js` runs in the same world and draws the floating slider over the
  playing player.
- `src/domain.js` is the one place that decides what a site's key is.
- `src/levels.js` is the one place that decides what a level, a scale and a
  percentage mean; the popup and the floating slider both load it.

## Limits

- **Sites that synthesise audio in code** — games, a few web players — never
  touch `volume`, so they are not affected. Sites that play through an `<audio>`
  or `<video>` element are, which is nearly all of them.
- **`chrome://` pages, the browser's own pages, and the Web Store** refuse
  content scripts. The extension cannot change their volume.
- Volume goes down, not up: 100% is the loudest it gets.

## Build and check

```
powershell -ExecutionPolicy Bypass -File tools\build.ps1     # dist\absoluteVolume_v<version>.zip
node tools\test.mjs                                          # site-key rules, manifest, syntax
node tools\e2e.mjs                                           # loads the extension in a real browser
```

The build owns the version, which lives in `manifest.json`. It bumps the second
digit on every run; `-KeepVersion` rebuilds the same number.
