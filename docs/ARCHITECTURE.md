# YourTube architecture

This document maps the current application and the component boundaries being introduced. The refactor is incremental: the extracted modules listed below are active code; the route and view structure is the target for the remaining monoliths.

## Runtime shape

```mermaid
flowchart LR
  YT[YouTube pages] --> YTA[YouTube capture adapter]
  X[X pages] --> XA[X media adapter]
  YF[Yahoo Finance pages] --> YA[Yahoo adapter]
  YTA --> BG[Extension coordinator]
  XA --> BG
  YA --> BG
  BG --> API[Local HTTP API]
  UI[YourTube Vue app] <-->|JSON and media requests| API
  API --> FLOW[Application flows and workers]
  FLOW --> REPO[Flow repositories]
  REPO --> DB[(SQLite)]
  FLOW --> FS[Media and image storage]
  FLOW --> YTDLP[yt-dlp]
  FLOW --> FFMPEG[ffmpeg / ffprobe]
```

YourTube is a local-first Node application. The Node process owns HTTP, SQLite, durable queues, filesystem operations, and background workers. The browser extension gathers page-visible data and sends structured captures to the local API. The web client uses Vue and the same API; it does not access SQLite or media paths directly.

## Current component map

| Area | Current files and boundaries |
| --- | --- |
| Server composition | `server.js` still starts the process, wires long-lived state, schedules workers, dispatches most API routes, and handles shutdown. This is the largest remaining server monolith. |
| Database connection | `lib/database/connection.js` opens SQLite and sets the connection busy timeout. Database path selection and safe starter-database copying remain in the bootstrap portion of `server.js`. |
| Database schema | `lib/database/schema.js` creates the core tables and indexes. Torrent schema and YouTube source migrations remain in their existing focused modules. |
| Flow repositories | `lib/database/repositories/` now contains separate SQL readers for home feed, Shorts, downloads, history, liked/kept media, and search. `channel-selects.js` owns the shared channel-avatar SQL expression. Repositories return database rows; the server still handles HTTP response shaping and filesystem availability. |
| HTTP assets | `lib/http/frontend-assets.js` serves an explicit allowlist of extracted browser assets with the correct MIME types. Other existing static, media, image, and API handlers are still in `server.js`. |
| HTTP route slices | `lib/http/routes/home-feed.js`, `search.js`, and `saved-library.js` own the Home feed, search, liked/kept, and history request/response flows. Their dependencies are passed from `server.js`; most other routes remain in the server dispatcher. |
| Home client | `public/index.html` is now primarily the home document and Vue template. Home styling and scripts are in `public/styles/` and `public/js/`. The Vue app logic is still a single home controller and should next be split into view components and feature services. |
| Watch client | `public/player.html` holds the watch template and its CSS. `public/js/player-app.js` contains the watch client entry code. `public/app-router.js` keeps the watch DOM and media element alive across navigation and loads that entry code when it mounts the player route. The watch logic is still a large controller and is not yet a set of Vue components. |
| Extension | `extension/background.js` coordinates extension work; `capture.js` handles YouTube page capture; `external-media.js` and `yahoo-media.js` are source-specific controls. `bridge.js` carries messages between the app page and extension. FileList sign-in is user-started and requests optional cookie and host access for FileList only. |
| Automatic acquisition scheduler | `extension/acquisition-scheduler.js` is the pure schedule/reconciliation layer; the extension service worker owns Chrome alarms, browser tabs, and source adapters. Each source job has an independent due time, retry interval, stale-worker lease, run UUID, and acquisition UUID. The scheduler persists in extension storage because only the signed-in browser can perform rendered-page acquisition. |
| Domain adapters | `lib/youtube-source-policy.js`, `lib/topic-classifier.js`, `lib/torrent-manifest.js`, `lib/qbittorrent-client.js`, `lib/tvmaze.js`, `lib/filelist-client.js`, and related modules isolate focused policy or provider behavior. `lib/filelist-enrichment.js` owns the durable, collection-level FileList metadata/comment queue and versioned snapshots. |
| CLI and maintenance | `scripts/` contains explicit import, backfill, repair, development, and torrent-watch commands. A script owns its command-line parsing; reusable logic belongs in `lib/`, not in another script or the HTTP route handler. |

## Data and identity

YouTube's video ID remains the local ID for YouTube records. Other sources receive a YourTube-local ID, with provider IDs and URLs stored separately so an X status or Yahoo locator is never mistaken for a YouTube ID. Torrent episodes also receive local video records and retain their info hash and manifest path in torrent-specific tables.

The main data areas are:

- `videos`, provenance and provision tables: canonical media stubs and where they were observed.
- `external_media_sources` and `torrent_media_sources`: provider-specific identifiers and acquisition details.
- `downloads`, retry queues, integrity fields, and `media_acquisition_events`: durable media acquisition state and file identity.
- `playback_queue`, playlists, views, progress, and playback sessions: user playback state.
- comments and comment snapshots: source-versioned conversation data. Video and TVmaze comments use video identity; FileList collection comments use torrent info hash plus provider so collection discussions stay distinct from episode discussions.
- metadata and image tables: captured details and locally cached image references.
- `system_action_ledger`: append-only record of important state transitions, decisions, and outcomes.
- Automatic acquisition run/job events are written to `system_action_ledger`, keyed by their run or acquisition UUID. `system_action_ledger_receipts` makes extension retries idempotent while preserving one ledger entry per event.

SQLite repositories should own SQL and row mapping only. They must not send HTTP responses, open media files, call yt-dlp/ffmpeg, or make provider requests. Those operations belong to application flows or infrastructure adapters.

## Target component boundaries

### Server

`server.js` should become a small composition root: load configuration, open and migrate the database, construct repositories and services, register routes/workers, then own lifecycle and graceful shutdown.

```text
server/
  bootstrap.js              # configuration, startup, dependency wiring
  http/
    router.js               # method/path dispatch and common HTTP concerns
    routes/
      home.js               # homepage, captured categories, live feed
      search.js              # search and search history
      playback.js            # watch resolution, progress, queue, live sessions
      downloads.js            # queue, progress, integrity, delete/keep
      playlists.js            # playlist CRUD, ordering, smart/magic lists
      comments.js             # comments, replies, snapshots
      acquisition.js          # extension sync, metadata capture, source repair
      diagnostics.js          # health, stats, extension diagnostics
  application/
    flows/                    # user-flow orchestration and transaction boundaries
    workers/                  # durable background jobs and retry policy
  infrastructure/
    media/                    # paths, stat, checksum, quarantine, serving
    process/                  # yt-dlp, ffmpeg, ffprobe, qBittorrent
```

Route modules validate request inputs, call a flow, and serialize the result. Flows express business rules and coordinate repositories/adapters. Infrastructure modules own I/O. Dependencies are passed explicitly from bootstrap; feature modules do not import `server.js` or reach into a shared global state bag.

Repositories should follow user flows because query shape and invariants differ by flow: `home-feed`, `search`, `watch-history`, `playback-queue`, `downloads`, `playlists`, `comments`, `acquisition`, and `diagnostics`. Shared SQL fragments stay small and named by what they select, rather than becoming a catch-all query utility.

### Frontend

The HTML documents should remain thin shells. Vue components own visual subtrees and local interactions; feature services own API calls and transformations; shared services own navigation, notices, and polling coordination.

```text
public/
  pages/                     # document shells and route templates
  components/                # cards, buttons, notices, queue rows, metadata
  features/
    home/                    # feed sections, magic playlists, categories
    search/                  # input, history, cached/scroll-loaded results
    watch/                    # details, comments, queue, playback controls
    shorts/                   # vertical canvas, source toggle, unseen state
    downloads/                # filters, channel/topic groups, torrent packs
    playlists/                # library and single-playlist interactions
  services/                  # API client, router, notices, background traffic
  styles/                    # design tokens and feature/component styles
```

The app-router's persistent player behavior is a hard lifecycle constraint: navigation must not recreate the active media element, and Shorts must remain outside the mini-player and ordinary queue. Split work should preserve existing route startup inputs, resume position, fullscreen/volume continuity, and cached DOM roots.

### Extension

Keep source-specific DOM knowledge inside adapters. The background service worker owns scheduling, tab lifecycle, retry/sync state, and message validation; it should not contain site selectors. A provider adapter emits the shared capture contract and provenance. Adding a source must not make its native IDs flow into YouTube-only routes.

### Database and migrations

Schema creation, versioned migrations, connection policy, and repositories are separate concerns. Migrations are explicit and restart-safe. User-flow repositories use parameterized SQL and return plain rows. Filesystem checksums and media file operations stay in media infrastructure; DB transactions record the resulting state.

## Refactor sequence

The first extraction pass is now active code:

1. Separate SQLite connection and core schema setup.
2. Move the home, Shorts, search, download-library, history, liked, and kept SQL into flow repositories.
3. Extract the Home feed, search, saved-library, and history HTTP handlers into route modules with explicit dependencies.
4. Extract home-page CSS and client scripts, and the watch-page script entry, into served frontend assets.
5. Document the target route, application-flow, worker, frontend, extension, and persistence boundaries here.

Remaining work should proceed in small behavior-preserving slices:

1. Move adjacent API routes into one user-flow controller at a time, starting with search and homepage, then playback, downloads, playlists, comments, acquisition, and diagnostics.
2. Move route-owned business rules into application flows; make the server bootstrap the explicit dependency composition root.
3. Split the home and watch Vue controllers into components, API services, and feature state. Keep DOM ownership and persistent playback lifecycle unchanged.
4. Extract media filesystem, image cache, subprocess, and background-worker services from the server.
5. Add migration and route-level verification as each slice moves, comparing outputs and side effects before removing the old path.

No phase should rename tables, change IDs, alter queue semantics, or change UI behavior as a side effect of moving code. A boundary is successful when it reduces ownership ambiguity: one module owns one reason to change, and dependencies are visible at its interface.

## Reliability invariants to preserve

- A visible thumbnail means its image has a local cache entry; later syncs should reuse that asset.
- A media record has one stable local ID. Provider identities and torrent hashes remain source references.
- Media is only marked locally ready after the save-time integrity pipeline records file identity and checksum.
- Retried work has a durable owner and state; a worker waiting for another job does not spin-retry.
- Background polling is coordinated through one client adapter, rather than timers independently attached to each view.
- The player survives ordinary navigation; Shorts playback ends when leaving the Shorts view.
- YouTube media downloads never receive browser session cookies. The user-authorized FileList adapter sends its narrowly selected session cookies only to FileList over HTTPS; it stores them in the ignored local config and never forwards them to `yt-dlp` or another host.
