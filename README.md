# X-Vault (Video Downloader for X/Twitter)

A self-contained **Manifest V3 Firefox browser extension** that adds a native-feeling download button to video posts on `x.com` and `twitter.com`, lets you choose your preferred video resolution, and downloads standard playable `.mp4` files locally — including client-side HLS (`.m3u8` / `.ts` / `.m4s`) to `.mp4` remuxing with zero external CDN dependencies.

## Features

- **Firefox MV3 & AMO Ready:** Targets `manifest_version: 3` with `browser_specific_settings.gecko` (`id: "x-vault@local.dev"`, `strict_min_version: "140.0"`, `data_collection_permissions: { "required": ["none"] }`), minimal permissions (`webRequest`, `downloads`, `storage`), strict CSP (`script-src 'self'; object-src 'none';`), and zero `innerHTML`/`eval` usage.
- **Passive Network Stream Interception (`background.js`):** Monitors `video.twimg.com` requests via `webRequest.onBeforeRequest` and `webRequest.onHeadersReceived`, capturing direct progressive `.mp4` URLs and `.m3u8` master/variant HLS playlists (including separate audio renditions) in a bounded per-tab sliding LRU cache.
- **Native-Feeling Injected UI (`content.js`, `styles.css`):** Uses a batched `MutationObserver` to attach a crisp download button beside Bookmark/Share inside video tweet action bars without duplicating icons, automatically matching X's **Light**, **Dim**, and **Lights-Out** themes.
- **Isolated Shadow DOM Popover:** Lists resolutions sorted highest-to-lowest with estimated file sizes, one-click **MP4 Download**, **Copy Direct Video URL**, live segment-fetch/remux progress bar, and an automatic **"Detecting stream..."** muted metadata preload fallback for unplayed videos.
- **Client-Side HLS-to-MP4 Remuxing (`vendor/xvault-remuxer.js`):** Locally vendored, zero-dependency ISO-BMFF remuxer supporting both MPEG-TS (`.ts`) and fragmented MP4 (`.m4s` + `init.mp4`) HLS streams (muxed or separate video + audio tracks), producing fast-start (`ftyp` → `moov` → `mdat`) playable `.mp4` files.
- **Popup History & Settings (`popup.html`, `popup.js`):** View the last 10 downloaded videos with thumbnail, `@author`, resolution badge, timestamp, and a one-click **Show in Folder** button (`browser.downloads.show()`), plus persisted filename template (`{author}_{id}_{res}.mp4` vs. `{date}_{author}.mp4`) and auto-select highest quality settings.

## Project Structure

```text
XHarvest/
├── manifest.json             # Firefox MV3 manifest
├── background.js             # Passive webRequest stream capture, HLS fetcher, remuxer & download manager
├── content.js                # Batched MutationObserver, theme detection & Shadow DOM popover UI
├── styles.css                # Host-side action bar button styling
├── popup.html / .css / .js   # Extension popup (history & settings)
├── lib/
│   ├── lru-cache.js          # Bounded per-tab sliding LRU cache
│   ├── m3u8-parser.js        # HLS master & media playlist parser
│   └── filename.js           # Safe filename sanitization & templates
├── vendor/
│   └── xvault-remuxer.js     # Self-contained local MPEG-TS / fMP4 -> MP4 ISO-BMFF remuxer
├── icons/                    # Extension icons (16, 32, 48, 128 PNG + SVG)
└── test/
    ├── build-fixtures.mjs    # Generates H.264 + AAC .ts / .m3u8 / .mp4 test fixtures
    ├── unit-tests.mjs        # Automated unit & remux integration tests
    ├── mock-x.html           # Interactive mock X/Twitter DOM harness & MP4 playback verifier
    └── server.mjs            # Local fixture & test harness HTTP server
```

## Packaging & Submitting to Mozilla Add-ons (AMO)

Build and preflight-validate the uploadable `.zip` package:

```bash
node scripts/package-amo.mjs
```

This runs automated AMO compliance checks (`manifest.json` schema, `data_collection_permissions`, `strict_min_version`, zero `innerHTML`/`eval`/inline scripts) and outputs:

```text
dist/x-vault-1.0.0.zip
```

To upload to the Mozilla Add-ons Developer Hub:

1. Sign in to [addons.mozilla.org/developers/addon/submit/agreement](https://addons.mozilla.org/developers/addon/submit/agreement).
2. Choose **On this site** (public listing) or **On your own** (self-distributed signed `.xpi`).
3. Upload `dist/x-vault-1.0.0.zip`.
   - If AMO reports that `x-vault@local.dev` is already registered, update `browser_specific_settings.gecko.id` in `manifest.json` to your own unique ID (e.g., `x-vault@yourdomain.com`) and re-run `node scripts/package-amo.mjs`.
4. Select **No** when asked whether your add-on uses minified/transpiled source code (all source files in the ZIP are clean, readable ES6+ JavaScript).

## Loading Locally in Firefox (Temporary Add-on)

1. Open Firefox (version **140.0 or newer**).
2. Navigate to:
   ```text
   about:debugging#/runtime/this-firefox
   ```
3. Click **Load Temporary Add-on…**.
4. Select the `manifest.json` file inside this repository.
5. Visit `https://x.com` or `https://twitter.com`, scroll to any post with a video, and click the **X-Vault download icon** next to the Bookmark/Share buttons.
6. Click the **X-Vault** toolbar icon to view recent downloads, open containing folders, or customize filename templates and quality preferences.

> **Note on Permissions:** In Firefox MV3, host permissions (`x.com`, `twitter.com`, `video.twimg.com`) may occasionally need to be granted explicitly under `about:addons` → **X-Vault** → **Permissions** depending on your Firefox privacy configuration.

## Running Automated Tests & Local Test Harness

Run the unit & integration test suite:

```bash
node test/unit-tests.mjs
```

Regenerate local H.264 + AAC HLS/MP4 fixtures (optional — pre-generated under `test/fixtures/`):

```bash
node test/build-fixtures.mjs
```

Start the local interactive test harness (mock X DOM + local HLS `.m3u8`/`.ts` server + live MP4 playback verifier):

```bash
node test/server.mjs
```

Then open `http://127.0.0.1:4173/` in your browser to test:
- Dynamic tweet injection (`MutationObserver` with zero duplicate buttons)
- Light / Dim / Lights-Out theme adaptation for both buttons and Shadow DOM popovers
- Automatic muted preload fallback (`Detecting stream...`)
- End-to-end HLS `.ts` segment fetching, client-side MP4 remuxing, and live `<video>` decoding/playback verification
- Live popup history and settings persistence
