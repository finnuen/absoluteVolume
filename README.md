Direct download latest

load unpacked  :  https://github.com/finnuen/absoluteVolume/releases/latest/download/absoluteVolume.zip

# absoluteVolume

A volume mixer for Chromium browsers: one **master** slider for the whole
browser, plus a slider for every main domain that is playing sound — the way the
Windows volume mixer lists the apps that are making noise.

![The popup: master at 100%, youtube.com at 1.45% on the 5% scale](docs/popup.png)

The level you set belongs to the **main domain**, so `www.youtube.com`,
`m.youtube.com` and `music.youtube.com` share one slider, and it is remembered
after a restart.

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
- **A site's slider** scales that main domain only. The final level is
  `master × site`.
- **`100% 20% 10% 5% 1%`** under a site's slider picks that slider's scale, for
  a site so loud that even 2% is too much and 1% is too little. Every scale is
  100 steps: 1%, 0.2%, 0.1%, 0.05% and 0.01% per step. Narrowing the scale keeps
  a level that fits and brings a louder one down to the new maximum; widening it
  leaves the level alone.
- **Mute** (the speaker button) drops the master to 0 and brings the previous
  level back when pressed again.
- **Reset all** puts every slider back to 100. Clicking a site's percentage
  resets that one site.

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
- `src/bridge.js` runs in the extension's isolated world, works out the main
  domain, and publishes the resulting level as a `data-av-gain` attribute.
- `src/domain.js` is the one place that decides what "main domain" means.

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
node tools\test.mjs                                          # main-domain rules, manifest, syntax
node tools\e2e.mjs                                           # loads the extension in a real browser
```

The build owns the version, which lives in `manifest.json`. It bumps the second
digit on every run; `-KeepVersion` rebuilds the same number.
