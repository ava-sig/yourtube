# YourTube

YourTube is a single-user, local-first media library. A browser extension reads structured details from YouTube pages you already have open and provides manual video acquisition from X and Yahoo Finance; a local Node.js server stores media stubs, metadata, playback history, and downloaded files; a Vue interface lets you browse and play that library.

The extension does not copy YouTube's page or send browser cookies or account credentials to the server. It records where captured stubs appeared, including YouTube pages, searches, playlists, channels, and homepage sections. It also provides manual download controls on supported X posts and Yahoo Finance video pages; those adapters read page-visible details only and do not collect feeds passively. The server uses `yt-dlp` without cookies. A YourTube watch page plays the local file and reports acquisition errors instead of silently falling back to online playback.

Local playback continues while navigating between YourTube pages. Away from the watch view, the same video element appears in a movable mini player; the shared **Add to queue** list is available there and on playlists and Up next cards.

## Screenshots

An interactive tour of the app. Open a caption to see a screen, then select the image to view it at full size.

<details open>
<summary><strong>Downloads in progress</strong> · Live transfer progress alongside Up next</summary>
<br>
<a href="screenshots/downloads-active-progress.jpg"><img src="screenshots/downloads-active-progress.jpg" alt="YourTube download dashboard with active progress bars and the Up next column" width="100%"></a>
<p>Watch transfers advance while browsing the rest of the library, with the queue kept in view.</p>
</details>

<details>
<summary><strong>Recently finished</strong> · Play or queue newly acquired media</summary>
<br>
<a href="screenshots/downloads-recently-finished.jpg"><img src="screenshots/downloads-recently-finished.jpg" alt="Recently finished video and Shorts carousels on the downloads page" width="100%"></a>
<p>Separate carousels keep finished videos and Shorts close at hand.</p>
</details>

<details>
<summary><strong>Background preparation</strong> · See what the library is collecting</summary>
<br>
<a href="screenshots/background-preparation.jpg"><img src="screenshots/background-preparation.jpg" alt="Background preparation dashboard showing metadata stages and live library telemetry" width="100%"></a>
<p>Metadata preparation is visible as a sequence of stages, with queue status and local-library telemetry beside it.</p>
</details>

<details>
<summary><strong>Browse by topic</strong> · Sort and filter the downloaded library</summary>
<br>
<a href="screenshots/library-by-topic.jpg"><img src="screenshots/library-by-topic.jpg" alt="Downloaded library grouped by topic with sorting and source filters" width="100%"></a>
<p>Group locally available media by topic, then sort by views, availability, likes, recency, or file size.</p>
</details>

<details>
<summary><strong>Downloaded library</strong> · A visual catalog of local media</summary>
<br>
<a href="screenshots/downloaded-library.jpg"><img src="screenshots/downloaded-library.jpg" alt="Grid of downloaded videos with titles, channels, durations, and local metadata" width="100%"></a>
<p>Browse local files with their saved thumbnails, durations, source details, and metadata status.</p>
</details>

<details>
<summary><strong>Local playback</strong> · Keep the player, queue, and conversation together</summary>
<br>
<a href="screenshots/local-playback-and-queue.jpg"><img src="screenshots/local-playback-and-queue.jpg" alt="Local media player with a styled Up next playlist and saved comments" width="100%"></a>
<p>The local player stays in context with a queue you can manage and a locally saved conversation view.</p>
</details>

<details>
<summary><strong>Shorts with comments</strong> · Vertical playback and nested conversation</summary>
<br>
<a href="screenshots/shorts-player-and-navigation.jpg"><img src="screenshots/shorts-player-and-navigation.jpg" alt="YourTube Shorts player with app navigation and saved comments" width="100%"></a>
<p>Shorts have their own vertical playback flow, with navigation and saved comments available alongside the player.</p>
</details>

<details>
<summary><strong>Shorts conversation</strong> · Read saved comments while watching</summary>
<br>
<a href="screenshots/shorts-local-conversation.jpg"><img src="screenshots/shorts-local-conversation.jpg" alt="Shorts viewing layout with a locally saved, nested conversation" width="100%"></a>
<p>Comment threads are stored with the library and presented as a readable conversation rather than a flat list.</p>
</details>

<details>
<summary><strong>Library insights</strong> · Playback, acquisition, and saved metadata</summary>
<br>
<a href="screenshots/library-insights.jpg"><img src="screenshots/library-insights.jpg" alt="Expanded YourTube library statistics for playback time, sources, downloads, comments, and avatars" width="100%"></a>
<p>See playback time, source mix, repeat downloads, saved comments, and other library-level measures in one place.</p>
</details>

## Start YourTube

Requirements: Node.js 22.5 or newer, npm, `yt-dlp`, and `ffmpeg` for merging separate audio and video streams. YourTube prefers WebM; for videos with a known finite length, it can fall back to a compatible MP4. Vue is bundled in `public/vendor`; the server uses the locked WebTorrent package for its optional torrent-acquisition worker.

```sh
npm ci
npm start
```

For development, run `npm run dev`. Its bounded watcher observes `server.js`, `lib/`, and `scripts/`, then gracefully restarts the server after backend edits. The watcher uses a 2.5-second shutdown checkpoint; interrupted downloads and metadata work resume after restart. Refresh the browser after frontend edits; changes under `data/` do not trigger a restart.

Stop the server with **Ctrl-C**. `npm start` gives active tasks up to 30 seconds to stop cleanly, preserves partial downloads, and saves restart state before closing SQLite. Interrupted downloads and background metadata work resume on the next start; integrity checks restart from the beginning. Set `YOURTUBE_SHUTDOWN_TIMEOUT_MS` to change the grace period in milliseconds (minimum one second). Pressing Ctrl-C again forces remaining processes to stop after the recovery state is saved.

Open <http://127.0.0.1:4173>. The server binds to loopback by default. To use YourTube from another device on your trusted home network:

```sh
npm start -- --host 0.0.0.0
```

Then open `http://<computer-LAN-IP>:4173` on the other device. Binding to `0.0.0.0` makes the app and its API reachable from the local network.

## Run in Docker

Requirements: Docker Desktop (macOS or Windows), or Docker Engine with the Docker Compose v2 plugin (Linux). The image contains the YourTube server, Node.js, `yt-dlp`, `ffmpeg`, and `ffprobe`. The browser extension stays installed in your browser and communicates with the server on localhost.

```sh
cp .env.example .env
mkdir -p docker-data docker-media
docker compose up --build -d
```

Open <http://127.0.0.1:4173>. Check startup and health with:

```sh
docker compose ps
docker compose logs -f yourtube
curl -fsS http://127.0.0.1:4173/healthz
```

Persistent files stay outside the container in two separate host folders. `docker-data/` stores the SQLite database, cached images, optional transcription audio, and other app state. `docker-media/` stores video files and the `shorts/` subfolder. Transcript-ready audio retention is off by default; set `YOURTUBE_KEEP_TRANSCRIPTION_AUDIO=on` in `.env` to enable it. To use a mounted drive instead, set `YOURTUBE_DATA_HOST_PATH` and `YOURTUBE_MEDIA_HOST_PATH` in `.env` to existing folders on that drive. For example, if the drive is mounted at `/media`, use `/media` for app data and `/media/media` for video files. Compose refuses to start if either configured folder is missing, so an absent drive cannot silently become an empty library elsewhere. On Linux, set `YOURTUBE_UID` and `YOURTUBE_GID` to the values from `id -u` and `id -g` so the container can write to the mounted folders. Keep a separate backup of both folders; the media drive itself is not a backup.

If port 4173 is already in use, set `YOURTUBE_PORT` in `.env` to another free port, such as `4174`, and open `http://127.0.0.1:4174`. The default is loopback-only, so the app is not exposed to your network or the public internet.

Docker's `/healthz` endpoint is used for container health reporting. The extension can be loaded from this repository's `extension/` folder as described below. This is the local/self-hosted packaging step; a future Electron app can make installation easier for consumers across operating systems. A later hosted product would be a separate deployment and security project.

Useful commands:

```sh
docker compose logs -f yourtube
docker compose down
docker compose up -d --build
```

`docker compose down` leaves the bind-mounted data and media directories in place.

## Load the extension

In Chrome, open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select this project's `extension` directory. Reload the unpacked extension after changing its files. On extension updates, the worker reloads open YourTube tabs that are not currently playing audio, so they receive a fresh bridge instead of retaining an invalidated content-script context. The current source manifest is version **0.5.47**. Its toolbar popup shows server connectivity, network mode, queue counts, active browser captures, recent extension events, and the oldest video-length jobs. The Browser work section can pause new video-length capture tabs and set their concurrency from one to five; existing tabs stay open. If its background worker does not respond, the popup probes localhost directly and tells you to reload the extension instead of reporting a false server outage.

For Safari, regenerate or update the Safari Web Extension package from the `extension` directory after changing its manifest. The localhost match patterns omit a port for Safari compatibility; the bridge itself only runs on YourTube's `localhost:4173` or `127.0.0.1:4173` origin.

Open YouTube in the same browser profile where the extension is installed. The extension captures rendered cards, subscriptions, playlist/Mix structures, channel sections, and page-visible metadata. It sends structured records to `127.0.0.1:4173`; it does not send credentials. Homepage and search captures update the local stub database asynchronously. Channel-page prefetch uses one channel tab at a time; missing video-length jobs can use up to five configurable inactive metadata-capture tabs alongside channel work.

On X, hover a post containing a video or open its status page and use the YourTube circle over its player. It captures the post URL, visible text, author, poster image, avatar, and duration when those details are rendered. The item is treated as a Short and stored under `data/media/shorts/`. X post IDs and yt-dlp extractor IDs are external identities; YourTube assigns its own stable 11-character local ID and records the mapping in `external_media_sources`. Cards show an X mark and a link to the source post. The Downloads page can filter by YouTube or X. X capture is user-triggered; it does not collect feed stubs or send cookies. The same cookie-free yt-dlp run that downloads the media also stores available extractor metadata before transfer; the background metadata stage then caches captured images. Older incomplete X items get a metadata-only refresh when ingested again. Missing details use fallbacks, and duration can be probed from the local media. X replies are not captured. X can change its player and access behavior, and cookie-free yt-dlp acquisition may fail or be rate-limited; those jobs use the regular visible retry/paused states.

On Yahoo Finance video pages, the `/videos/` catalog, `/videos/<category>/` listings, and `/videos/series/...` pages, hover a VOD card or video player and use the YourTube circle to queue it. A Yahoo article player that exposes a playlist queues all of its visible playlist items from one click. The extension reads rendered card details or structured video metadata, validates Yahoo stream URLs, and uses the normal cookie-free yt-dlp pipeline. Each item keeps its Yahoo source mark and original page link. Downloads has a Yahoo Finance source filter. The adapter acts on rendered items only; it does not crawl Yahoo feeds or send browser credentials.

You can also submit one supported URL directly from a terminal after starting YourTube:

```sh
npm run ingest -- https://x.com/creator/status/1234567890
npm run ingest -- https://www.youtube.com/watch?v=VIDEO_ID
```

The command creates or reuses the local record and queues acquisition through the same server pipeline. It accepts YouTube video URLs and X/Twitter status URLs; other yt-dlp sites need a source adapter before they can be ingested safely. The server stays responsible for download progress, integrity checking, and retries. Set `YOURTUBE_URL` to another local YourTube address when the server does not use `127.0.0.1:4173`.

### Torrent folders and series

YourTube starts a torrent acquisition worker with the server. Drop a BitTorrent v1 `.torrent` file into either `data/media/torrents/` or `data/media/torrents/incoming/`. The worker waits for the file copy to settle, acquires supported video files and matching text subtitles, then sends each completed video through the existing torrent importer and local integrity pipeline. The default client is WebTorrent. For trackers that require an allowlisted desktop client, configure qBittorrent as described below; YourTube hands the manifest to qBittorrent's local Web API, and qBittorrent itself announces to trackers and negotiates peers under its real client identity.

#### Use an allowlisted qBittorrent client

Install and run qBittorrent, then enable its Web UI in **Preferences → Web UI**. Bind it to loopback where possible, and set a Web UI username and password. Create the ignored local file `data/torrent-client.json`:

```json
{
  "backend": "qbittorrent",
  "url": "http://127.0.0.1:8080",
  "username": "your-qbittorrent-user",
  "password": "your-qbittorrent-password"
}
```

Restart YourTube. The worker checks the Web UI connection and reports the qBittorrent version in the terminal. It adds torrents paused, downloads only the current episode and its matching subtitles, applies no per-torrent upload cap, and pauses between episodes. qBittorrent's global transfer limits still apply. The Downloads page shows torrent bytes, speed, peers, and estimated time remaining. YourTube marks torrents it owns in the ignored staging folder; it can resume those after a restart and removes the qBittorrent entry and staged payload after successful import. If the same torrent is already present in qBittorrent outside YourTube's staging folder, YourTube leaves that entry untouched and reports that it must be removed before retrying acquisition here. Keep the Web UI reachable only from the machine or private network that runs YourTube; do not expose it publicly.

The qBittorrent API credentials are runtime secrets. Do not commit `data/torrent-client.json`; the repository ignores the whole runtime `data/` folder. Alternatively, set `YOURTUBE_TORRENT_BACKEND=qbittorrent`, `YOURTUBE_QBITTORRENT_URL`, `YOURTUBE_QBITTORRENT_USERNAME`, and `YOURTUBE_QBITTORRENT_PASSWORD`. Set `YOURTUBE_TORRENT_CONFIG` to use a config file at another path. If YourTube runs in Docker while qBittorrent runs separately, `127.0.0.1` inside the YourTube container points back to that container. Use a host-reachable API address and make the staging directory available to both processes at the same absolute path, since qBittorrent writes to the path YourTube supplies. Configure the Web UI binding and firewall so the API is not public.

WebTorrent remains available with `"backend": "webtorrent"` or `YOURTUBE_TORRENT_BACKEND=webtorrent`. It limits uploads to zero, but private trackers can reject its client identity; for those trackers, use a client version on the tracker's allowlist.

For a TV season or other multi-file pack, each `.mkv`, `.mp4`, or `.webm` becomes its own video with a stable YourTube ID derived from the torrent info hash plus that file's path inside the torrent. Episodes are ordered naturally and grouped into one local playlist named after the torrent. Each completed episode is imported and integrity-checked while the remaining episodes continue acquiring, so the collection becomes usable before the full pack finishes. The torrent collection's Play all locally available action replaces Up Next with its ready episodes. A completed torrent card can queue a previously deleted or missing episode again from its retained manifest; multi-episode packs reopen a 60-second selection window and only reacquire missing files. Deleting a local torrent video removes its media copy but retains its library metadata, source identity, comments, and managed subtitle files. A one-video torrent creates one video without an unnecessary collection. MP4/WebM are kept as-is; MKV is prepared as MP4, copying compatible H.264 video where possible, converting incompatible audio to AAC with up to 5.1 channels, retaining supported text subtitles, and transcoding video only when needed. Matching `.srt`, `.ass`, `.ssa`, and `.vtt` files are served as WebVTT through the player's CC control. Bitmap subtitles such as PGS and VobSub are not supported. `ffprobe` and `ffmpeg` must be installed.

Torrent imports also queue a conservative TVmaze match from the release name and episode numbering. Matched show, season, and episode data and artwork are cached separately from source comments. YourTube follows the TVmaze episode-ID URL to its canonical page, captures its visible Episode Discussion, links that discussion in the comments panel, and retains provider-specific numbered snapshots. A changed scrape creates a new snapshot version; unchanged content does not. Discussion refreshes are scheduled weekly. Rich TVmaze details are stored for the Watch details card but are not rendered on this branch yet.

```text
data/media/torrents/                 torrent video files: <YourTube ID>.mp4 or .webm
data/media/torrents/subtitles/       managed subtitle tracks
data/media/torrents/incoming/        optional drop folder for .torrent files
data/torrent-staging/<info hash>/    resumable, partially acquired files
data/torrents/processed/             successfully imported .torrent manifests
data/torrents/failed/                invalid or unsupported manifests
```

The torrent manifest is archived only after all eligible videos have been imported. A transient network or import error leaves it queued with backoff; partial files stay staged so the configured torrent client can resume after a restart. Restarting the server restarts the worker. To preserve this state in Docker or with custom storage, persist both `YOURTUBE_DATA_DIR` and `YOURTUBE_MEDIA_DIR`.

For a one-off completed file, the manual importer remains available:

```sh
npm run torrent:import -- /path/to/video.torrent /path/to/completed-video.mkv
npm run torrent:import -- /path/to/video.torrent /path/to/completed-video.mkv --subtitle /path/to/film.en.srt
```

The manual task checks torrent pieces and a SHA-256 checksum. The automatic worker relies on its configured client (WebTorrent or qBittorrent) to verify torrent pieces and records a SHA-256 for each original episode payload. Both flows probe the media, preserve source mapping in `torrent_media_sources`, and make the prepared file playable only after YourTube's normal integrity check. Imported media and subtitles stay under `media/torrents/`; the original torrent payload is not modified.

## Local data

By default, YourTube stores its runtime database in `data/yourtube.runtime.sqlite`, alongside downloaded media, cached images, and optional transcription audio. On first start, it copies the existing `data/yourtube.sqlite` database into that runtime file; this keeps the tracked starter database clean. If you set `YOURTUBE_DATA_DIR`, the runtime database is named `yourtube.sqlite` inside that folder. Set `YOURTUBE_MEDIA_DIR` to keep the media folder on a separate disk. Transcript-ready audio retention is off by default; set `YOURTUBE_KEEP_TRANSCRIPTION_AUDIO=on` to enable it. YourTube watches the media folder and also rescans every 30 seconds. A stable file named `<11-character YourTube ID>.webm` or `.mp4` is integrity-checked, matched to its existing stub, and added to the local library. If no stub exists, YourTube creates one and fills in metadata in the background. Files with other names are listed as unmatched by `/api/media-folder/status`; rename them to the ID-based format to import them. Removing a recognized file makes its retained stub available for download again. Folder-imported files are not auto-deleted by the 24-hour retention setting.

The repository includes a fresh starter `data/yourtube.sqlite` with the app's default settings and empty library tables. Runtime library data, media, image caches, transcription audio, and other generated files remain excluded from Git. Keep your personal database and assets private when contributing changes.

## License and permitted use

YourTube is source available under the [PolyForm Noncommercial License 1.0.0](LICENSE). It permits personal, noncommercial use, including private entertainment and hobby use without an anticipated commercial application; the license also lists certain noncommercial institutions whose use is permitted regardless of funding. Other commercial use requires a separate license from the copyright holder, who may grant one to Ultima. This is **not an OSI-approved open-source release**, because the license restricts commercial use. The [Open Source Definition](https://opensource.org/osd) requires that open-source licenses not restrict commercial use.

This license applies to YourTube's code. It does not grant rights to YouTube videos, authorize uses that YouTube or applicable law prohibit, or permit bypassing DRM or other technical protections. The repository's `NOTICE` file carries the required attribution. Product names and logos remain separate from the code license.

See [Third-party notices](THIRD_PARTY_NOTICES.md) for bundled and runtime components. Commercial use of a community contribution in Ultima is subject to the contributor agreement in [CLA.md](CLA.md).

See [Architecture](docs/ARCHITECTURE.md) for the data flow and tables, [Features](docs/FEATURES.md) for the implemented user-facing behavior, and [Decision record](docs/DECISIONS.md) for the reasons behind the main choices and current limits.

## Operating controls

- **Online / Offline:** Online mode requires a successful connectivity check. If connectivity drops while Online is selected, YourTube switches Offline and returns Online automatically when the connection comes back. A deliberate Offline choice is remembered and will not be overridden by reconnection. Offline mode pauses discovery and retry work, limits search and Up next to local material, and prepares lengths, comments, thumbnails, and avatars for downloaded files. A status page reports background work. “Go offline immediately” pauses preparation and resumes it next time Online is enabled.
- **Auto-delete:** When enabled, downloaded media expires after 24 hours. Turning it off clears active expiration deadlines. Deleting media preserves its stub and local viewing history.
- **Download retry protections:** `YOURTUBE_DOWNLOAD_PROTECTIONS` accepts `off` (default), `auto`, or `always`. `auto` enables a shared cooldown and serial automatic downloads after a sign-in/bot-check response; `always` serializes downloads from startup. Retries stop after ten failures and remain visible in the paused queue.
- **Duration backfill:** `npm run backfill:durations` checks local progress and media first, then uses sequential, cookie-free `yt-dlp` metadata lookups. It pauses when YouTube rate-limits metadata requests.
- **Topic backfill:** `npm run backfill:topics` previews deterministic topic labels from saved categories, search phrases, titles, channel names, tags, and descriptions. Add `-- --apply` to write high-confidence labels to the runtime database; items without enough evidence remain uncategorized.
- **Downloaded library:** Browse local media by channel or inferred topic, sort groups and their files by total file size, views, likes, availability, or recency, filter to items never played, play a whole group, or delete its local files while retaining metadata. File sizes recorded during integrity checks are reused; when a size is missing, the app reads it from the media file on demand while sorting by size.

## Current boundaries

YouTube's rendered DOM changes over time, so card, duration, ad, and section detection may need updates. Channel and playlist imports are based on content YouTube renders. Captures remain subject to YouTube availability and access restrictions. Torrent acquisition is experimental, supports BitTorrent v1, and depends on the configured client being accepted by the tracker; qBittorrent must be installed and its local Web API configured for allowlisted trackers. YourTube has local playback history and metadata search; transcript indexing and the proposed AI-generated multi-video chapter overviews are not implemented yet.
