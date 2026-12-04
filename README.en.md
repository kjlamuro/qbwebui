# qBWebUI

**English** | [简体中文](README.md)

A lightweight, self-hosted web console for qBittorrent. Desktop and mobile share a single responsive codebase, with **zero runtime dependencies** (Node built-ins and vanilla front-end technologies only), started with a single command.

Beyond download management, the project also completes your media artwork: it extracts images from the torrent's own folder, or scrapes posters and metadata from TheTVDB, and can write them back into the torrent folder on demand following media-library conventions, so Plex / Jellyfin / Kodi recognise them on the next scan. On mobile, "Add to Home Screen" turns it into a full-screen standalone app.

![license](https://img.shields.io/badge/license-MIT-blue.svg)
![node](https://img.shields.io/badge/node-%3E%3D18-3c873a.svg)
![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)
![frontend](https://img.shields.io/badge/frontend-vanilla%20JS-f7df1e.svg)

![Desktop, light theme](docs/en/desktop-light.jpg)

## Features

- **Torrent list**: name / size / progress / down / up / ratio / ETA / status, click a header to sort; incremental refresh every 2 seconds, stays smooth with hundreds of torrents
- **Filtering and search**: all, downloading, seeding, completed, paused, error status filters, plus category, tag and name search
- **Per-torrent actions**: pause / resume, force start, sequential download, set category, recheck, reannounce, delete (optionally with files)
- **Bulk actions**: select several, then pause, resume or delete them in one operation
- **Detail drawer**: progress ring, live speeds, average down / up speeds on the info tab (qBittorrent's `dl_speed_avg`, derived from the torrent's cumulative transfer totals and actual active time — refetched when you switch to that tab), piece and ratio details, file list, tracker status. Checkboxes in the file list are locked by default to prevent accidental changes; click "Edit file list" to skip or restore files individually. Incomplete files are rendered at reduced contrast, so completed and pending content is easy to tell apart
- **Inline preview**: images / videos / audio in the detail file list can be opened by clicking the file name. Image sets support previous / next navigation, arrow keys and horizontal swiping on mobile, plus zoom via wheel / pinch / double-tap / buttons with drag-to-pan once zoomed. Video is served with HTTP Range requests, supporting scrubbing, watching while downloading and continuous playback of multiple files. Formats the browser cannot decode (MKV / HEVC / Dolby Vision) fall back to "Download / Open in new tab"
- **Adding torrents**: magnet links, HTTP links and `.torrent` files (drag-and-drop and multi-select supported), with save path, category, tags and add-paused. The dialog opens on the "Torrent file" tab by default; the default tab can be changed to magnet in settings. Once a file is selected or a magnet is pasted, a poster is scraped automatically and applied when the torrent is added, so no separate cover step is required afterwards
- **Scheduled downloads**: check "Schedule start time" while adding a torrent and it enters the queue paused, then the server starts it at the chosen time — closing the browser or backgrounding the phone makes no difference. The timer lives on the server (`lib/schedule.mjs`): at the target time it calls qBittorrent's `start`, then confirms on the next tick that the torrent really moved, retrying if it did not. The list shows a "Scheduled" status pill and the time as a badge next to the torrent name; the per-torrent menu offers **Start now** and **Cancel schedule**, and resuming or deleting a torrent cancels its schedule automatically. Schedules are stored in `data/schedule.json`, survive a server restart, and anything missed while the server was down is started on the next boot
- **Save path history**: the input offers a dropdown of directories — the default path first, then recently used paths, then the most common folders derived from your torrent library (with torrent counts). Keyword filtering, `↑↓` to move and `↵` to confirm
- **Cover thumbnails**: when a torrent has its own folder, an image is selected from it automatically (`poster` / `folder` / `cover` first, then `fanart` / `banner`); when no image is available it falls back to a type icon, with the type determined by the **byte weight** of the files in the folder (video / music / image / book / archive) rather than inferred from the torrent name. Manual upload, selecting another image from the folder, and pasting an image directly are also supported (`⌘/Ctrl + V` on desktop; on mobile tap "Paste" then long-press the paste box). Single-file torrents located in a shared download root are excluded from folder matching, so a poster belonging to another torrent is never picked up. Thumbnails are cached in `data/covers/` (compressed to 640px with `sips` on macOS) and the feature can be disabled entirely in settings
- **TheTVDB scraping**: identifies "title + year + season" from the feature file inside the torrent (falling back to the torrent name when unavailable) and searches [TheTVDB](https://www.thetvdb.com) for the matching series or movie, then downloads the poster. Automatic matching is available, as is manual selection from the results (list on the left, synopsis on the right) followed by choosing a specific poster. Priority: manually uploaded image > TheTVDB poster > image in the folder > type icon. Settings can enable "auto-scrape newly added video torrents", and also scrape every video torrent in the list at once (with a progress bar that can be stopped midway)
- **Written into your media library, on demand**: scrape results stay local in `data/` and never modify your library on their own. To let Plex / Jellyfin / Kodi pick them up, press **Apply to media folder** at the bottom of the cover dialog — movies get `VideoName-poster.jpg` + `VideoName.nfo`, series get `poster.jpg` + `tvshow.nfo`, and the status line reports how many files were written. **Remove** in the same row deletes only files this app wrote and only when their names match the sidecar conventions. Files already on disk stay removable even after you switch to a custom cover or a type icon
- **Three list title modes**: original file name only, media title primary (original as subtitle), or the reverse — switchable according to preference
- **Settings panel**: connection address, global rate limits, default add mode, theme and refresh interval, thumbnail toggle, cover cache cleanup, TheTVDB configuration, download notifications and UI update check; presented as a full-width bottom sheet on mobile
- **Global status**: the top bar shows up / down speed and connections; the sidebar footer is a single card holding, top to bottom, the range switcher, that range's downloaded / uploaded volume, and the trend curve with its peak — one card, one scope; below it sit free disk space and cumulative traffic (qBittorrent's all-time totals, hover for this session's numbers), then global rate limit and alternative speed limit
- **Speed chart**: a trend curve of up / down traffic at the bottom of the desktop sidebar and in the mobile "Overview" tab, switchable between 5 minutes / 30 minutes / 1 hour / 24 hours (the choice is stored locally and shared by both places), with the downloaded / uploaded volume and average speed for that range. The longer the range, the coarser the grain (one point per 15 seconds at 30 minutes, one per 15 minutes at 24 hours), so the point count stays around one hundred and the curve never collapses into a solid block. Sampling runs server-side (every 5 seconds, adjustable via `QBWEBUI_SAMPLE_MS`), so reloading the page or restarting the server does not restart the curve from zero; gaps are rendered as two separate segments rather than fitted with a straight line. The "peak down / peak up" figures in the detail info card come from the same sample set
- **Download notifications**: when a torrent finishes, your phone or desktop gets a system notification over Web Push — the page does not need to be open. Completion is detected when progress crosses 100%; restarting the server does not replay history, and several finishing at once produce a single summary. The subscription and VAPID keys live in `data/push.json` on this machine, and VAPID (ES256) plus aes128gcm encryption are implemented on top of `node:crypto` with no third-party push library. Settings offers one-click subscribe plus a **Send test notification** button that exercises the whole chain (real encryption, real delivery to the vendor push service): if it arrives, everything works. Browsers require a secure context, so phones browsing `http://LAN-IP` cannot subscribe (use `https`, a reverse proxy will do; `127.0.0.1` is exempt), and iOS requires adding the page to the Home Screen first
- **Appearance**: dark / light / follow system; sidebar plus table on desktop, cards plus bottom navigation on mobile; installable as an app via "Add to Home Screen"
- **Collapsible desktop sidebar**: the panel icon at the far left of the top bar (highlighted while the sidebar is open) collapses the 268px sidebar and gives the width to the list; the state is stored locally. Once collapsed, status filtering moves to the row of chips with counts below the top bar, while categories and tags remain one click away in the sidebar
- **Bilingual interface**: switch between 中文 and English from the globe icon in the top bar or "Settings → Appearance → Language". The first visit follows the browser language and the choice is remembered afterwards. All strings live in `public/i18n.js`, using the Chinese original as the key, so a missing translation falls back to Chinese instead of exposing a raw key
- **Cover cache**: settings shows the number of scanned entries and the image footprint, and can clear either the scan cache (rescan folders) or the entire cover cache, including manually uploaded images

## Quick start

Requirements: Node.js ≥ 18 and a qBittorrent instance with the Web UI enabled (4.x and 5.x both work).

```bash
git clone https://github.com/kjlamuro/qbwebui.git
cd qbwebui
node server.mjs        # or npm start
```

```
Local access   http://127.0.0.1:7788
LAN access     http://192.168.x.x:7788   ← use this on mobile
```

On macOS you can also double-click `start.command` (it opens the browser automatically). For background running with crash recovery and login autostart, use `install-autostart.command` (see the Chinese README section for details).

> **Who restarts the service when the thread pool wedges**: `server.mjs` ships a watchdog. If the filesystem fails to answer 3 times in a row (about 9 seconds) it ends itself. Under launchd (the plist sets `QBWEBUI_SUPERVISED=1`) it just exits and `KeepAlive` brings it back; when started via `start.command` or by hand there is no supervisor, so it spawns a replacement first and then exits, still logging to the same file. More than 5 self-restarts in a row stops the loop and asks you to check the drive, so a permanently sick disk cannot spin forever.

> **External / network drive permissions**: a process started by launchd does not inherit the "Removable Volumes / Full Disk Access" grant your terminal has. If your library lives on an external drive, add the node binary (`which node`, usually `/opt/homebrew/bin/node`) under System Settings → Privacy & Security → Full Disk Access. Otherwise reading the media folders blocks inside `open()` (scanning times out). Cached covers are unaffected — they are served from the local `data/` folder.

### Previewing the interface only

No qBittorrent installation is required — the built-in mock data can be used instead:

```bash
npm run demo           # http://127.0.0.1:7799
```

`tools/mock-qb.mjs` is a read-only mock qBittorrent service with 15 fictional torrents; every action returns success without writing to disk. It also generates a set of real files (including a short playable sample video and a photo set), so the image / video preview in the detail drawer can be exercised directly. The screenshots in this document were generated with it.

## Configuration

Priority: environment variables > `config.json` > defaults.

| Item | Environment variable | Default |
| --- | --- | --- |
| qBittorrent WebUI address | `QB_URL` | `http://127.0.0.1:9898` |
| Port this server listens on | `PORT` | `7788` |
| TheTVDB API key | `TVDB_API_KEY` | set in the UI (stored in `data/tvdb.json`) |
| TheTVDB subscriber PIN | `TVDB_PIN` | empty (most keys do not need it) |
| Completion polling interval (ms) | `QBWEBUI_PUSH_MS` | `15000`; nothing is polled while no device is subscribed |
| Scheduled-download check interval (ms) | `QBWEBUI_SCHEDULE_MS` | `5000`; qBittorrent is not queried while nothing is scheduled |
| VAPID contact for push | `QBWEBUI_PUSH_SUBJECT` | `mailto:qbwebui@example.com` |

```bash
QB_URL=http://192.168.1.10:9898 PORT=7788 node server.mjs
```

The qBittorrent address comes from these two sources only — **the UI provides no field for it** (the Web UI port is configured in the qBittorrent client; afterwards update `QB_URL` or `config.json` and restart this service). Omitting the field from the UI prevents confusion between "qBittorrent's WebUI address" and "the address of this page".

### TheTVDB scraping

Enter your own API key under "Settings → TheTVDB scraping" (sign in at [thetvdb.com](https://www.thetvdb.com) → Dashboard → API Keys; the free tier is sufficient for personal use). Once it is saved and the test passes, the scraping area appears in the cover dialog:

- **Automatic matching**: the **feature file name inside the torrent** is parsed first (the largest video file, skipping samples and extras), with the torrent name used only when unavailable. Noise such as `1080p` / `x264` / release group / `S01E02` is stripped, and the search is issued together with the year. When the score is high enough, the **first poster** is applied directly; when confidence is insufficient, the candidates are presented as a list for manual selection
- **Results: list on the left, synopsis on the right**: each row shows title / year / type with a small poster; selecting a row switches the right pane to that entry's **large poster and synopsis**. When one title has several versions, or series and movies are mixed together, the synopsis is a far more reliable basis for a decision than poster thumbnails. Two buttons are provided on the right: "View its posters" opens the poster grid to choose a specific image, while "Use the first one" skips that step. "Back" from the poster view returns to the previous result list from cache, without another network request
- **Why the file name inside the torrent takes priority**: torrent names are assembled by release groups (`Some.Release.2024.2160p.WEB-DL.DDP5.1.Atmos-GRP`), whereas the feature file name is usually far more regular (`The.Matrix.1999.1080p.mkv`). A `.torrent` can be parsed **before** it is added (the server reads the bencode directly, no download required); already-added torrents use qBittorrent's file list, which is available even while downloading. If the feature file name is unusable, for example `01.mkv` or `cd1.avi`, the torrent name is used instead
- **Splitting and retrying mixed Chinese / English names**: release names such as `痴迷.Obsession.2025` or `求救信号.Mayday.2026` return no results when submitted to TheTVDB as a whole string, so the segments are tried in order — "English segment → Chinese segment → whole string" — stopping at the first sufficiently similar hit. Purely English or purely Chinese names are searched once only, so no request quota is spent unnecessarily
- **Chinese titles are resolved across language codes**: Chinese on TheTVDB is not a single code — older works (such as 《The Matrix》) are filed under `zho`, works from 2020 onwards (such as 《Spider-Man: Brand New Day》) mostly only under `zhtw`, with a few under `zhcn`. Querying `zho` alone returns 404, causing the whole entry to degrade silently to an English title and English synopsis; therefore, with "Chinese" selected, `zho → zhtw → zhcn` are tried in order and the first code that yields a title is used (404 results are cached per language code as well, so the same work is not requested twice). The trade-off: newer works that only have a Traditional Chinese entry will display a Traditional title and synopsis
- **Opening the cover dialog scrapes automatically**: for a torrent that has not been scraped yet, by the time the "Cover & scrape" dialog opens, the background has already matched and applied the first poster while laying out the poster list at the same time; switching to another poster takes a single click, and no "Auto match" action is needed at any point
- **Scraping while adding a torrent**: after selecting a `.torrent` (the file is submitted to the server to extract the feature file name) or pasting a magnet link (no file list available, so it is inferred from `dn`), the add dialog matches online immediately and shows the result under "Cover thumbnail", with the remaining posters for that work laid out below using the same cards as the detail dialog (labelled "poster · language"); clicking one applies it. When the specific work cannot be determined, the dialog widens temporarily and presents **the same two-column layout as the detail dialog** — candidates on the left, and the large poster, title, type/year and synopsis of the selected entry on the right — with two buttons: "View posters" fills the grid below with all its posters, while "Use this one" takes the poster from the search result without another request. "Scrape cover" can also be used to trigger it manually; if no result is found at all, "Choose image" remains available
- **The search keyword is editable**: it defaults to the parsed title described above — `The.Matrix.1999.1080p.BluRay-GRP` appears as `The Matrix` in the box, with a line of small text beneath stating its origin: "parsed The Matrix 1999 from The.Matrix.1999.2160p.mkv in the torrent", or "recognised as … from the torrent name". The year and season stripped during parsing are still sent with the request, so cleaning up the name does not lose the year. If the parse is wrong, edit it — enter a clean title such as `Obsession` or `Sintel` and press `↵` or click "Scrape cover" to search again with the new term. An edited keyword is never overwritten by auto-scraping, consecutive clicks are not blocked by the previous request, and stale responses are discarded
- **Manual search**: the same keyword box in the cover dialog is editable, and a "series / movie" filter can be forced. Results appear as a list first; select one to read its synopsis, then choose "View its posters" to expand all posters (filterable by language) and click one to apply it
- Downloaded posters are stored in `data/covers/tvdb/` and, like the folder scan cache, are fetched online only the first time; "Clear automatic covers" removes them as well
- The API key is stored only on your machine, in `data/tvdb.json` (already listed in `.gitignore`) or in an environment variable, and is **never** bundled into the repository. TheTVDB's terms of service restrict a key to the project it was registered for (non-transferable), so this project ships no key and every user supplies their own

> TheTVDB requires attribution when its metadata is displayed; the cover dialog and the settings panel already include a "Metadata provided by TheTVDB" link. Posters and metadata remain the property of their respective rights holders; TheTVDB does not endorse any licensing of the images, and they are intended for personal local use only.

> Common configuration pitfall: `Connection → Listening port` in qBittorrent's settings (for example 40459) is the BitTorrent port, **not** the Web UI port. What belongs in `QB_URL` / `config.json` is `Web UI → Port` (for example 9898).

## Use on mobile

1. Connect the mobile device and the host to the same Wi-Fi network
2. Open `http://<host LAN IP>:7788` (the terminal prints the local and LAN addresses when the server starts)
3. In iOS Safari choose "Share → Add to Home Screen", or in Android Chrome choose "Add to Home Screen"; it then runs full-screen as a standalone app (the `manifest` is already configured)

If a login dialog appears on first open, enter the qBittorrent username and password; enabling "Remember this device" signs in automatically on that device afterwards. The LAN subnet can also be added to qBittorrent's "Web UI → Bypass authentication for clients on localhost" list (for example `192.168.1.0/24`).

### iOS / PWA notes

- After being added to the home screen it runs as a standalone app: the status bar and bottom gesture area respect `safe-area` insets, and light / dark follow the system
- **The remembered login is stored server-side** (the `remember` field in `config.json`, already listed in `.gitignore`): iOS WebKit clears a web page's localStorage after 7 days without interaction, so keeping the credentials server-side prevents them from being lost. The session is renewed by the server and the app opens already signed in
- A Service Worker is built in: static shell caching combined with background updates (stale-while-revalidate), so a second open is nearly instant and the interface skeleton still renders on a poor or absent network. `/api/*` responses are always fetched live and never cached. After a new version is deployed, the next open refreshes once automatically
- Input fields are 16px on mobile so iOS does not zoom in on focus; long-press selection and double-tap zoom are disabled in the list
- Every bottom sheet on mobile (detail / action menu / overview / settings, plus the add and cover dialogs) can be dismissed by dragging down: hold the drag handle or the title bar and pull down, and the same applies once the content is scrolled to the top and the gesture continues. Beyond 88px of travel, or on a quick flick, it closes; below the threshold it springs back, as it does when a second finger touches down or a system gesture interrupts. Pushing upwards still scrolls normally. The login dialog is excluded from the gesture, and dragging down a confirmation dialog is equivalent to "Cancel"

## Keyboard shortcuts (desktop)

| Key | Action |
| --- | --- |
| `/` or `⌘/Ctrl + F` | Focus the search box |
| `a` | Add torrent |
| `Space` | Pause / resume (applies to the selection when rows are selected) |
| `Esc` | Close preview / dialog / detail, clear selection |
| `←` `→` | Previous / next image in the preview |
| `+` / `-` / `0` | Zoom in / out / reset to 100% in the preview |

## Screenshots

| Dark theme | Detail drawer |
| --- | --- |
| ![Dark theme](docs/en/desktop-dark.jpg) | ![Detail drawer](docs/en/detail.jpg) |

Images and videos in the file list can be opened by clicking the file name; image sets support paging and zooming, and videos support scrubbing and continuous playback of multiple files:

![Media preview](docs/en/preview.jpg)

To change a cover, click the thumbnail in the list or "Cover & scrape" at the bottom of the detail drawer (the same entry is in the action menu), then upload an image, select a different one from the torrent folder, or fall back to the type icon. **Besides the file picker, images can also be pasted directly** — output from a screenshot tool (`⌘⇧4`), "Copy image" from a web page, or an image file copied in the file manager all take effect immediately with `⌘/Ctrl + V` in the dialog. When pasting while adding a torrent, the image is previewed first and written to disk once the torrent has been added. Keyboard pasting is unavailable on mobile, so "Paste" opens a paste box where a long press followed by "Paste" completes the action (the system does not allow a web page to read the clipboard directly, so this is the only available path; Android Chrome, when permitted, does it in one step):

![Cover management](docs/en/cover.jpg)

With TheTVDB configured, the same dialog gains a scraping area supporting automatic matching, title editing for a new search, and selection of a specific poster:

![TheTVDB scraping](docs/en/tvdb.jpg)

<p align="center">
  <img src="docs/en/mobile.jpg" width="300" alt="Mobile list">
  <img src="docs/en/mobile-settings.jpg" width="300" alt="Mobile settings">
</p>

## Security notes

- The server listens on `0.0.0.0` by default, so **any other device on the same LAN can open this page**. Do not expose it to the public internet; for remote access use a VPN or an authenticating reverse proxy.
- "Remember this device" stores the qBittorrent username and password in plain text in the browser's `localStorage`; do not enable it on a shared device.
- The proxy holds qBittorrent's SID in memory only and never writes it to disk, so restarting the service requires signing in again.
- This project has no user system of its own; authentication is entirely qBittorrent's responsibility.
- The cover cache is written to `data/covers/`, and its index contains **absolute local disk paths**; that directory is therefore listed in `.gitignore` alongside `config.json` and never enters the repository.
- The `/__schedule/*` endpoints likewise accept same-origin requests only: anyone who can open this page can register or cancel schedules. `/__schedule/add` is the same capability as the add-torrent dialog (it forwards the form to qBittorrent); the other endpoints only start or pause existing torrents, and none of them touch the downloaded data. `data/schedule.json` stores hashes, names and start times only, no credentials.
- The `/__push/*` endpoints are same-origin but carry no extra authentication: anyone who can open this page can also subscribe their own device and press "Send test notification". That only produces a notification and never touches qBittorrent credentials; `data/push.json` holds push subscription endpoints plus the server VAPID private key and is likewise kept out of the repository.

## Why a local Node server is required

A browser connecting to the qBittorrent Web UI directly is blocked by CORS, and the session credential (SID) is an HttpOnly cookie that the front-end cannot read. `server.mjs` therefore has exactly two responsibilities:

1. Serve the static pages under `public/`
2. Reverse-proxy `/api/v2/*` to qBittorrent while **holding the SID server-side**

The front-end consequently communicates only with its own origin: no CORS issues and no build step.

## Project layout

```
server.mjs              static hosting + API reverse proxy (SID session)
start.command           double-click launcher for macOS
public/
  index.html            page skeleton, SVG icon sprite
  styles.css            design system, light/dark themes, responsive layout
  i18n.js               zh/en dictionaries + DOM binding + language switch
  app.js                polling, rendering and interaction logic
  manifest.webmanifest  PWA manifest
  sw.js                 Service Worker (static shell cache + background update)
  icon*.svg/png         icon assets
lib/
  covers.mjs            cover cache, candidate image scanning, cover endpoints
  tvdb.mjs              TheTVDB v4 client (login / search / poster download / name parsing)
  notify.mjs            download notifications: subscription store, completion detection, delivery
  schedule.mjs          scheduled downloads: persistent schedule table, timed start, scheduled-add endpoint
  webpush.mjs           Web Push (VAPID + aes128gcm) built on node:crypto only
tools/
  mock-qb.mjs           mock qBittorrent (for demos and development)
  demo.mjs              one command to bring up the demo environment
  shots.mjs             generates the screenshots in docs/ (headless Chrome + CDP, zero deps)
  i18n-check.mjs        verifies that every UI string has an English translation
  push-check.mjs        push pipeline self-check (fake push service receives and decrypts; no network)
  static-check.mjs      static asset self-check (compression round-trip, ETag / 304, exceptions)
  schedule-check.mjs    scheduled-download self-check (fake clock + fake qBittorrent: due time / invalidation / restart)
  assets/demo.mp4       short sample video (detail-page video preview / continuous playback)
docs/                   documentation screenshots (Chinese UI)
docs/en/                documentation screenshots (English UI)
```

## Implementation notes

- Every 2 seconds it fetches `/torrents/info` and `/sync/maindata?rid=` concurrently; the latter is incremental and `server_state` **carries only changed fields**, so the response must be merged rather than applied wholesale, otherwise "free space" is reset to 0
- The list uses a keyed DOM diff: only changed text and progress values are updated, and reordering is handled with CSS `order`
- Pausing in qBittorrent takes effect **asynchronously** (1–2 seconds later), so the front-end applies an optimistic update and keeps a 2.5 second window to prevent status flicker
- Both WebAPI 5.x `stop/start` and the older `pause/resume` are supported, with automatic fallback on failure
- **Both qBittorrent 5.2 WebAPI changes are handled**: `torrents/add` now returns a JSON summary (`success_count` / `failure_count` / `pending_count`, 202 while metadata is fetched asynchronously, 409 when every torrent failed) instead of `Ok.` / `Fails.` text, and a successful `auth/login` returns an empty 204 instead of `Ok.`. The front end detects old and new formats by status code plus body shape (4.x / 5.0 / 5.1 keep working), and reports partial adds (some links accepted, some rejected) separately. Never run `/fail/i` against the add response body — the new `failure_count` field name matches it, which used to show a rejection even though the torrent had been added
- The save-path dropdown is positioned dynamically with `position: fixed` so the dialog's scroll container cannot clip it, and it opens upwards when the space below is insufficient
- Table column widths are calibrated across four `--row-grid` breakpoints so the columns fit **even at the narrowest width within that breakpoint** (usable width ≈ viewport − 268px); otherwise the boundaries at 901/1041/1181/1281 overflow and the rightmost action column is clipped
- The action menu is a single component with two presentations: a bottom sheet at ≤900px and a centred overlay above 900px
- **Drag-to-dismiss gesture** (the "drawer drag-to-close" module in `public/app.js`): the top 64px of the card is taken over directly rather than competing with the inner scroller, and once the content is scrolled to the top a continued downward drag is taken over as well, while an upward push is passed through to native scrolling. Displacement is written once per frame (`touchmove` can fire several times within a frame, more densely on 120Hz devices) and velocity is derived from the last 90ms of movement, so press-then-flick is detected correctly. The scrim is split into its own layer where only `opacity` changes (a pure compositing operation), and its `transition` and the full-screen `backdrop-filter` are disabled during the drag; otherwise every write would restart a transition and recompute a Gaussian blur. Any mid-gesture abandonment (a second finger touching down, a system `touchcancel`) follows the same cleanup path, springing back and clearing inline styles; `resetDrawer` also runs when the drawer opens or closes, so a half-transparent scrim can never be left behind
- Covers are scanned only when a torrent "has its own folder" (`content_path` is a directory and differs from `save_path`); single-file torrents are skipped so a poster belonging to another torrent in a shared download directory is never picked up
- **Type icons are not inferred from the name**: the backend scans the torrent folder (or requests the file list from qBittorrent) and determines the primary type by the **byte weight** of each file class (video / music / image / book / archive image). In a TV season, a single poster never outweighs a 20GB feature file; the front-end uses the category and torrent name only as a temporary placeholder until the result arrives
- **Every scrape result and image lives under the local `data/` folder, keyed by the torrent hash**: `covers/index.json` records which image each torrent finally uses (custom / scraped / auto-from-folder), `covers/custom|auto|raw|tvdb/` hold the image bytes, `covers/scan.json` holds folder-scan conclusions and `tvdb/cache.json` holds search and translation caches. Lists, details and the cover dialog are all served from these files, so they **keep working while the media drive is asleep**
- Caching has two layers: **memory → `scan.json` → actual disk scan**. Only torrents that are **writing into their folder right now** (downloading / checking / moving) are rescanned after 60 seconds; completed, paused and seeding folders never change again, so their records **never expire automatically**. `scan.json` is written with a merge, so it still hits after a restart. The only way to force a re-read is the "Rescan" button in the cover dialog — the point of the cache is not touching that drive
- **Every read on the media drive runs in a child process** (`lib/scanworker.mjs` for readdir / largest-video lookup / copying an original image / writing NFO, `lib/mediaworker.mjs` for the stat and range reads used by previews) with a hard timeout. When an external drive is asleep — or the process lacks disk permission — `open()` blocks inside the kernel and cannot be interrupted; once that lands in the service's libuv thread pool the worker thread never comes back, and a few of those leave "process alive, nothing responds". Isolating them means the worst case is a killed child, not a dead service
- **Detail-page previews (images / videos) are isolated the same way**: a video player fires several Range requests, and a few `open()` calls stuck on a sleeping drive are enough to exhaust the pool — so the child process pushes the bytes and the service only forwards them. If the first byte does not arrive within 20 seconds the request returns `504` ("the drive may be asleep"); if playback stalls for 15 seconds the child is killed. The user sees a sentence they can understand instead of a page that stops responding entirely. The threshold is set from how long a spinning disk needs to spin up, not from how long a normal read takes — otherwise the first attachment after idle would always fail
- **Image previews keep an extra local copy** (`data/covers/preview/`, keyed by `hash + filename hash`, 2 GB cap with oldest-first eviction): a photo set can hold a thousand frames, and reading each one from the external drive means waking the drive and spawning a child process per page — swipe quickly and a dozen run at once. With the cache, paging only touches the internal disk (~70 ms on a hit, ~130 ms on a miss). It also fixes two things: HEIC / TIFF (which browsers cannot decode) are converted to JPEG by `sips`, and anything over 1.5 MB is limited to a 2400 px long edge at quality 90. **"Download original" bypasses this cache** and still serves the file on the media drive
- Type results are cached by **source**, **independently of folder scanning**: results derived from the torrent's file list remain valid permanently (metadata does not change), results from a folder scan are valid for 30 minutes (6 hours once completed), and pure name guesses for only 60 seconds. A cached result therefore never implies a wait — retrieving a type does not trigger a folder scan as a side effect
- **The torrent folder is written only when you press "Apply to media folder"**: scraping, auto-scrape and bulk scrape all stay in the local cache — nothing changes your library in the background, and a sleeping drive is never woken just to write an NFO. Writes and deletes also run in a child process, and the button reports the outcome directly (download unfinished, drive unresponsive, permission missing)
- **The first type is written while the torrent is being added**: qBittorrent has the file list as soon as it accepts the torrent (metadata does not depend on download progress), so a new torrent enters the list with the correct icon instead of waiting for a folder scan; only magnets that have not yet retrieved metadata receive a temporary guess based on the name or category
- Detail-page preview reads `save_path` directly: qBittorrent's `files[].name` is a full relative path **rooted at the save directory** and already includes the torrent folder name for multi-file torrents, so joining it to `content_path` again would produce `folder/folder/file`. Files still downloading additionally try the temporary directory and the `.part` / `.!qB` suffixes; video is served with 206 Partial Content and HTTP Range, streaming the file instead of reading it entirely into memory or into the browser cache first, which is what makes scrubbing and watch-while-downloading possible
- **TheTVDB scraping runs server-side**: the login token (valid for one month) and the search / poster-list results are cached on disk, so the same work is never requested twice; translations are cached per **language code** (`zho` / `zhtw` / `zhcn` each record their own 404), and `TR_SCHEME` invalidates the entire search cache when the translation strategy changes, preventing stale English names from matching indefinitely. Automatic matching uses a scoring model (exact normalised name +100, year ±1, series/movie type bonus); below the threshold the choice is handed to the user rather than forced, which avoids matching an unrelated work that happens to share the title. Mixed Chinese / English release names are split into several query terms tried one after another, stopping above 70 points — this was the root cause of "automatic matching finds nothing while a manual English search succeeds", since the whole string `痴迷 Obsession` returns zero results on TheTVDB
- **Thumbnails are requested on demand**: the type endpoint also returns a flag indicating whether the torrent has a cover (read from the cache only, without triggering a scan), and the front-end requests images only for rows flagged as having one. Without this mechanism, a dozen visible rows would each trigger a 404, plus a wasted `stat` call on an external drive
- **Speed sampling runs permanently server-side** (`lib/speedlog.mjs`): recording must continue while the browser is closed, otherwise the curve always starts at the moment the page was opened. Sampling uses the incremental `/sync/maindata` endpoint, so hundreds of torrents return only the changed rows instead of pulling hundreds of kilobytes from `/torrents/info` every 5 seconds (it degrades to a one-minute fallback only when the incremental call returns no torrents at all). Two hours of raw samples (one every 5 seconds) are kept in memory, plus a 25-hour per-minute rollup that feeds the 24-hour window (17,280 raw points a day are neither shippable nor drawable), and the curve is aggregated once more for the selected range — 5-second points at 5 minutes, 15 seconds at 30 minutes, 30 seconds at 1 hour, 15 minutes at 24 hours — keeping the point count around one hundred, so a longer range simply gets a coarser grain instead of squeezing a day of samples into one solid block; range volume and peak are still computed from the unaggregated samples. Everything is written to `speed-history.json` every 60 seconds plus once on exit, so the history continues across restarts. `/__speed?window=` serves the curve and the volume for that range (trapezoidal integration between adjacent points, skipping gaps instead of inventing data), and `/__speed/peak?hash=` the per-torrent peak. The peak is defined as "the maximum observed by the 5-second samples" — the true instantaneous peak can only be higher, and the interface states this explicitly
- **Static assets compress themselves and answer conditional requests**: the server sets `content-encoding` on its own (brotli preferred, gzip as fallback; negotiated by `q` value, with `Vary: accept-encoding`, and the ETag carries the encoding as a suffix so an intermediary cache cannot hand a compressed body to a client that did not ask for one). Compressed output is cached by `(size, mtime)`, so editing a file invalidates it. The four text files that make up the first screen total 406KB and now cross the wire as 137KB. **Sending `cache-control: no-cache` without ETag or Last-Modified is a trap**: that header means "you may store it, but ask the server every time", and with nothing to compare against, every navigation turns into a full 200 with the whole body — which looks exactly like "the front end has no caching at all". ETag and Last-Modified are now present, so a hit returns 304 with no body. Two exceptions: `sw.js` stays `no-store` and uncompressed (service worker update checks are lazy enough as it is; any cache layer keeps new versions from arriving), and `index.html` stays `no-cache` because it is the version entry point — it contains `app.js?v=`, so caching it would pin the app to an old build forever. `npm run static-check` spawns a real server process, asserts these headers, and verifies byte-for-byte that decompressed output matches the file on disk
- **A scheduled download needs a server-side timer, and adding must be bound to registering the schedule**: qBittorrent only offers "add paused" — there is no "start at this time". If the browser added the torrent first and registered the schedule only after being handed the hash, closing the page in that window (phones backgrounding and killing the tab is common) would leave the torrent paused forever. In scheduled mode the whole multipart body therefore goes to `POST /__schedule/add`: the server forwards it to qBittorrent, finds the new hash, sends one `stop` if the upstream ignored `paused`, and persists the schedule — all in one request. qBittorrent 5.2's `/torrents/add` returns `added_torrent_ids`, which can be used directly; older versions only return `Ok.`, so the add is bracketed by a before/after list diff, polling for a few seconds until the new torrent shows up. The timer queries `/torrents/info?hashes=` every 5 seconds and only calls `start` for due torrents that are still paused; it then confirms on the next round and keeps retrying if the state did not change instead of assuming the request worked (capped at about a minute, so a manual pause is not fought forever). Older qBittorrent releases only return `Ok.` with no count, so the server counts the torrents in the request body (multiple links / files included) and claims the before/after diff; scheduled adds are serialized server-side and prefer paused new torrents, so a concurrent download added by another client is never mis-claimed, paused or rescheduled. Entries are cleaned up when the torrent was started manually beforehand, was deleted, or still could not start 7 days after its target; when qBittorrent is temporarily unreachable the schedule is kept and retried, and a server restart reloads `data/schedule.json` and starts anything already overdue. Schedules may be up to 30 days ahead, with at most 200 per instance
- **Push without any dependency**: the VAPID ES256 signature uses `crypto.sign` with `dsaEncoding: 'ieee-p1363'` — a JWT needs the raw `r||s` form, and Node's default DER output is rejected as an invalid signature. Payloads are framed by hand per RFC 8291 (`salt` / `rs` / `idlen` / ephemeral public key / ciphertext) and keys are derived with `crypto.hkdfSync`. `npm run push-check` starts a fake push service posing as Apple / FCM, verifies the signature and decrypts the body the way a browser would, turning "can a browser actually open the bytes we send" into a regression assertion — when this part is wrong a real device simply shows nothing, which is painfully hard to diagnose. Detection polls `/torrents/info` only while a device is subscribed, and the first round merely establishes a baseline so a restart never replays finished torrents; 404 / 410 (unregistered) and 401 / 403 (VAPID key mismatch) both drop the subscription instead of retrying it on every completion
- **An iOS standalone PWA has a layout viewport shorter than the screen**: launched from a home screen icon, the top of the viewport sits directly below the status bar, so neither `100vh` nor `fixed bottom: 0` reaches the actual bottom of the screen (the difference equals the top safe-area height). Bottom-anchored elements therefore receive a `--icb-deficit` offset derived from `env(safe-area-inset-top)`, applied only in standalone mode when a deficit is actually measured. In addition, `apple-mobile-web-app-status-bar-style` should not be used; letting the manifest's `standalone` take the modern path avoids an entire class of status bar geometry problems
- **A dialog body is a scroll container, not a compressible box**: `.modal-body` lays out cards with `flex-direction: column`, and children default to `flex-shrink: 1`, so a short window compresses the content first (cutting posters in the cover grid in half) instead of producing a scrollbar — hence the explicit `flex: 0 0 auto`
- **The Chinese original serves as the i18n key**: `t('下载中')` looks the string up in the English dictionary and falls back to the key itself, so an untranslated string degrades to Chinese rather than exposing `some.dotted.key`; static labels are bound declaratively through `data-i18n` / `data-i18n-text` / `data-i18n-html` / `data-i18n-title` / `data-i18n-placeholder` / `data-i18n-aria`. A short inline script in `<head>` sets `html[data-lang]` before the first paint and hides the body until `app.js` has applied the dictionaries, so English users never see a flash of Chinese; a 2-second timeout guarantees that a script failure does not leave a blank page. Switching language re-renders in place and invalidates the `_v` / `_sig` render caches rather than reloading the page

## Development

```bash
npm run demo         # run the interface on mock data; no real qBittorrent needed for front-end work
npm run shots        # regenerate the screenshots in docs/ (requires Chrome / Chromium locally)
npm run shots:en     # regenerate the English screenshots in docs/en/
npm run icons        # regenerate the three PNG icons from public/icon.svg (requires Chrome)
npm run check        # syntax check + i18n coverage + push pipeline + static asset self-check
npm run i18n         # only verify that every UI string has an English translation
npm run push-check   # push pipeline self-check only (local fake push service, no network)
npm run static-check # static asset self-check only (compression, ETag, 304)
npm run schedule-check # scheduled-download self-check only (fake clock advances to the target time; no network)
```

There is no bundling step for the front-end: edit `public/` and refresh. The screenshot script is implemented on the Chrome DevTools Protocol; it starts a temporary headless instance, executes a scripted sequence of interactions and captures the result, so interface states such as "detail drawer open" or "poster search performed" are reproducible.

Do not save the icon bitmaps by hand: the iOS `apple-touch-icon` must be full-bleed and opaque (iOS applies its own rounded mask, so pre-rounded corners show white at the edges), the manifest `any` version keeps its own rounded corners, and the Android `maskable` version must keep its artwork inside the central safe zone. All three are generated by `npm run icons`.

## Known limitations

- Single instance, single user: no multi-user support or permission system; authentication is delegated to qBittorrent
- RSS, search plugins, rate-limit scheduling and other niche panels from qBittorrent's native interface are not included
- Sub-path deployment (for example `https://example.com/qb/`) is not supported yet
- Download notifications need a secure context: browsers do not expose `PushManager` over plain `http://` on a LAN, so you need your own `https` (reverse proxy or self-signed certificate). The settings panel states this explicitly instead of failing silently
- Completion latency follows the polling interval (15 seconds by default); it is not real-time
- Scheduled downloads depend on this service being up: if it is stopped at the target time, qBittorrent will not start the torrent by itself — it starts on the next boot instead. Times are recorded as absolute instants in the browser's chosen time zone, up to 30 days ahead, at most 200 per instance

## Trademarks

The `qBittorrent` name and its official marks belong to the qBittorrent project. The icon of this project is drawn independently: it borrows only the brand blue (`#2F67BA`) as a colour cue, and the `qb` letters are constructed from rounded geometric strokes. No official SVG asset is used.

There are two reasons for not reusing the official mark. First, the official logo file `src/icons/skin/qbittorrent-tray.svg` is released under the LGPL while this project is MIT, so bundling it would create a licence conflict. Second, using another product's mark as your own application icon is trademark use and implies endorsement. Should the qBittorrent project consider this icon confusing, it can be replaced at any time.

## License

[MIT](LICENSE). Not affiliated with qBittorrent; this is a third-party client.
