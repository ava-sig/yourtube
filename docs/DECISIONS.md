# Design decisions

These notes capture the current choices and their practical consequences. They describe the implementation as it exists now, including tradeoffs and known boundaries.

## Local-first, single-user data

**Decision:** Keep the library, watch history, playlists, search history, metadata, and media on the user's machine. Use video ID as the canonical key. Do not add tenants or user accounts to this prototype.

**Reason:** The project's central value is a private, portable viewing corpus. Stable IDs make repeated homepage, search, playlist, and channel captures update one stub while provenance remains independently recorded.

**Consequence:** The repository tracks only a clean starter SQLite database with default settings and empty library tables. A user's working database, media, cached images, transcription audio, and playback/search history remain private runtime data and are excluded from Git. Backups must preserve the working database and media/images directories to restore a library completely.

## Media-folder imports use the video ID as the filename key

**Decision:** Watch the media directory and import only stable `.webm` or `.mp4` files named with an 11-character YouTube video ID. Reuse the matching stub; if none exists, create a minimal stub and queue metadata completion. Integrity-check an imported file before marking it ready. Keep unmatched filenames visible in media-folder diagnostics rather than guessing their identity.

**Reason:** A media file copied back from a USB backup should reconnect with the library's retained metadata. The canonical ID avoids title-based collisions and supports stubs restored separately from media.

**Consequence:** Files with arbitrary names need to be renamed to the ID format before import. Folder-imported media is exempt from the app's 24-hour Auto-delete policy so restoring a backup does not silently start a deletion timer.

## Browser extension reads rendered pages

**Decision:** Use an extension content script on YouTube to read visible rendered DOM and selected page metadata. Send structured records to localhost, not full page HTML, browser profiles, or cookies.

**Reason:** The extension can observe the signed-in browser's rendered homepage, search, channel, and playlist pages without making the backend a holder of the browser session.

**Consequence:** Captures depend on the YouTube DOM and page rendering. Sponsored/Playable filtering, source classification, and duration detection are heuristic and need maintenance when YouTube changes. Extension version baselines make duration coverage measurable.

## Preserve rendered homepage shelf placement

**Decision:** The extension sends ordered homepage shelf records and video placements alongside the normal video metadata. SQLite stores capture snapshots, shelf order, within-shelf order, content kind, topic label, and any Mix playlist identity separately from the video row. The app renders those shelves in that order; a refresh may shuffle only For you, preserving two-day recency bands.

**Reason:** A video can be recommended in several contexts, and its source category is part of the feed structure. A single `videos.section` or `topic` value cannot represent multiple placements without losing the homepage layout.

**Consequence:** Homepage grouping follows the DOM YouTube rendered during capture. A one-time migration builds a best-effort layout for older stubs, but cannot recover exact historical shelf order. Shorts keep their own content kind and navigation while using the ordinary local playback path. Mix seed videos remain playable video cards; their Mix playlist IDs remain separate identities handled by the playlist adapter.

## Keep Live Shorts in a session playlist

**Decision:** Build an ordered Live Shorts playlist from the currently eligible, unplayed stubs and persist its IDs in `sessionStorage`. Keep a Short in that active list after it is viewed, and append newly captured eligible Shorts without reordering the existing list. Clear the list when the user switches to Local; create a fresh list the next time Live is selected. Keep Unseen navigation based on view state, independently of playlist membership.

**Reason:** A feed that removes a Short immediately after playback cannot behave like a playlist: the user loses the ability to navigate backward and rewatch it. Separating membership from viewed state preserves both playlist navigation and the existing “skip watched” action.

**Consequence:** Refreshing the same browser tab restores the active Live playlist and its order. Switching sources intentionally starts a new Live session. Downloaded media already queued for acquisition is not cancelled by clearing the playlist; only the Live session ordering and batch reservations are reset. Local Shorts continue to show downloaded files only.

## Capture personalized homepage topics separately

**Decision:** Read the rendered YouTube topic chips, persist their labels and order, and capture each chip's results in one sequential inactive tab. Keep category membership separate from the canonical video row and refresh category results no more than daily.

**Reason:** Topic chips vary by account and session. A fixed YourTube chip list cannot match YouTube's changing categories, and one video can belong to several captured contexts.

**Consequence:** The category row reflects topics that the extension has actually seen. Capture is bounded to 24 cards per topic and uses rendered-page data; it stops when YourTube goes Offline. Category identity and titles can change when YouTube changes the personalized chips or their DOM.

## Keep acquisition credentials separate

**Decision:** The Node backend invokes yt-dlp with cookies disabled. Browser-visible metadata can be read by the extension, but session cookies and credentials are never sent to the server or downloader. Do not bypass DRM or technical protections; do not fall back to online playback when local acquisition fails.

**Reason:** This keeps the downloader independent of the user's signed-in profile and makes local playback behavior explicit.

**Consequence:** Age-gated, members-only, paid, unavailable, or otherwise restricted videos may fail. YourTube exposes the failure and retry state; it does not silently borrow browser credentials.

## SQLite queues instead of RabbitMQ

**Decision:** Use SQLite tables for durable server-side queues and `chrome.storage.local` for extension-side delivery retries. Do not add RabbitMQ.

**Reason:** There is one local Node process and one user's library. A broker would require installation, configuration, another persistent service, and recovery behavior without a current multi-host consumer.

**Consequence:** The Node process must remain running for server jobs. SQLite is the source of durable status after restart; extension retries survive service-worker suspension in Chrome storage. A future multi-user/multi-worker hosted system would need a deliberate queue and tenancy redesign.

## Keep capture work asynchronous and bounded

**Decision:** Feed sync, channel capture, browser metadata capture, comments, durations, and downloaded-file metadata run in background queues with visible state. Channel sections are serialized through one tab; missing video-length jobs use up to five configurable concurrent inactive watch tabs and can overlap channel capture when capacity allows.

**Reason:** Large page scans and metadata operations should not block navigation or require users to open every section manually. Bounded concurrency reduces bursts and gives the user a path to see and diagnose work.

**Consequence:** Browser work needs the extension loaded, YouTube reachable, and the server online. A queued state is distinct from a claimed/capturing state; stale tabs are timed out and retried rather than treated as success.

## Prefer WebM and support finite-video MP4 fallback

**Decision:** Prefer one merged WebM file per video ID. For finite videos with no compatible WebM formats, accept a compatible MP4. Use ffmpeg when yt-dlp returns separate audio and video tracks. The watch page plays the locally saved container and serves its matching MIME type.

**Reason:** A single local media file simplifies seeking, pause/resume, autoplay, portability, and file accounting. A container fallback prevents videos available only as MP4 from entering a futile retry loop.

**Consequence:** ffmpeg is needed for videos whose available tracks are separate. Without it, only a suitable single-file WebM or MP4 can be acquired. MP4 fallback is limited to items with a recognized finite duration; live and unknown-duration captures keep the WebM path used by the partial-recording finalizer. If neither supported container is available, the item pauses with a clear error rather than retrying unchanged.

## Verify media integrity before playback

**Decision:** Fully decode audio/video files with ffmpeg at the save boundary, before marking a new or recovered file ready. Keep playback direct and do not run integrity checks before it starts. Move a file that fails verification to `data/quarantine/` and send the video through the ordinary retry policy.

**Reason:** A successful yt-dlp exit and a plausible container do not prove that the video packets can be decoded. A damaged file can otherwise be reported as downloaded while the player produces audio with missing or undecodable video frames.

**Consequence:** Save-time verification reads and decodes the whole file and can take time, especially for large high-resolution videos; the download remains in progress and reports a verification stage until it passes. A passed check stores the checksum, byte size, and modification time so later integrity checks and the grouped Downloads size sort can reuse them. Older records without a stored size use a bounded, short-lived local-stat fallback only when the user selects the size sort. A failed copy is not exposed as ready and is queued for replacement, which pauses while Offline. When ffmpeg is unavailable, ffprobe can only confirm the container and presence of a video stream, and the result is explicitly recorded as `container-checked`, not fully decoded. Previously saved files are not rechecked automatically. Quarantined files still occupy disk space and are included in storage totals; deleting the video removes its quarantine copy too.

**Transcription audio:** Do not retain audio derivatives by default. Users may opt in with `YOURTUBE_KEEP_TRANSCRIPTION_AUDIO=on`; enabled retention stores a model-ready 16 kHz mono FLAC and its path, size, SHA-256, source-media SHA-256, format, and status in `transcription_assets`. Successful assets begin at `awaiting_transcription`; files with no audio and extraction failures receive explicit states. Audio extraction failure does not invalidate an otherwise verified playable video. Imported media uses the same save-boundary process. Turning retention off does not delete audio files already present.

## Preserve progress and distinguish counters

**Decision:** Save the latest playback position and a per-video play-start count, then separately accumulate playback time and content time in per-player sessions. Resume unfinished playback and use local progress in Up next.

**Reason:** The local library should remember where playback stopped without relying on YouTube's profile.

**Consequence:** Playback time counts only intervals where the media timeline advances, excluding seeks and stalls. Content time is the timeline distance advanced, so replayed ranges count again; playback rate changes content time without inflating wall-clock playback time. The same element keeps counting in the mini-player. Concurrent browser sessions count independently, so the aggregate is media playback time, not proof of human attention. Each session stores cumulative totals and start/update timestamps rather than a record for every sample. Totals begin with this implementation; previous view counts and latest progress snapshots cannot be converted into accurate historical playback time. Existing view-start counts remain a separate metric.

## Estimate avoided YouTube ad load

**Decision:** Show an explicitly labeled estimate based on cumulative local playback: about three ad breaks and two to three minutes of ad time per ten minutes played. Show the break estimate in the persistent sidebar and both the break and time range in History; disclose the assumptions on hover.

**Reason:** Local playback has no ad interruptions, but YourTube cannot know which ads or placements a user would otherwise have received.

**Consequence:** This is a modeled comparison, not a measured or guaranteed count. Actual ad load varies by video, viewer, device, and region. Concurrent local playback sessions contribute separately because the underlying playback total counts them separately.

## Keep acquisition provenance

**Decision:** Record broad provision category and detailed source context independently of the canonical video row. `video_provenance` keeps source type, key, label, safe YouTube URL, first/last observation times, and observation count; cards can show the source and pull age. Channel captures retain channel and section identifiers.

**Reason:** The same video may arrive through a homepage refresh, search, playlist, or channel. Provenance helps explain why it appears and supports separate recommendation policies.

**Consequence:** Video ID deduplication does not erase the fact that a stub has multiple sources. The extension records rendered homepage sections, search queries, channel tabs, playlists, Shorts feeds, and other observed YouTube pages. Some section assignment remains best-effort because YouTube may not expose reliable category data in its rendered cards; URLs are restricted to YouTube and do not include watch-page query parameters or account credentials.

## Separate library discovery from media acquisition

**Decision:** A stub is useful before its media is downloaded. Search and feed views can contain stubs; the local search mode contains downloaded files only. Playback starts the acquisition pipeline for an eligible stub.

**Reason:** The extension can build a searchable local catalog from what the user has browsed, while the user chooses which videos to retain as media.

**Consequence:** A recommendation can be a stub that needs downloading before it plays. Downloaded media has its own queue and expiry lifecycle. YouTube-mode search is a hybrid of locally indexed stubs and asynchronous extension capture, not a direct backend search endpoint.

**Direct ID entry:** A user can open `/watch/<11-character YouTube ID>` without first collecting a feed card. When Online, YourTube creates a minimal stub with `direct` provenance and hands it to the existing download-and-play flow; downloaded metadata can replace the ID placeholder with the rendered title. Offline mode refuses to create that stub, preserving the rule that no new discovery occurs while Offline.

## Handle access limits with transparent retry states

**Decision:** Use classified errors, scheduled retries, attempt limits, a paused queue, and optional download-protection modes. Keep protections off by default, with `auto` and `always` available.

**Reason:** YouTube may rate-limit or temporarily fail requests; repeatedly retrying a blocked connection can worsen the problem. Users also asked to retain control over those protections.

**Consequence:** Ordinary failures retry with increasing delays; after ten failures items remain paused. In `auto` mode, a sign-in/bot-check signal starts a shared cooldown and serializes requests. The downloader still does not use cookies.

## Keep system decisions inspectable

**Decision:** Write API write outcomes, consequential state transitions, and policy decisions to an append-only SQLite `system_action_ledger`, including the responsible component/rule and sanitized evidence. Do not record routine read/poll requests or request bodies. Require a video-specific YouTube paid-content diagnostic or an explicit rendered paid badge before excluding a video, and provide a manual, ledgered reversal.

**Reason:** A permanent exclusion deletes the active stub and can look like an ordinary missing-video failure. Without the decision and its evidence, users cannot distinguish a correct policy result from a false positive or recover the item safely.

**Consequence:** API mutation outcomes, download and duration state transitions, failure classifications, exclusions, direct-ID resolver decisions, and reversals are inspectable through `/api/system-ledger`. The ledger starts with this implementation; it cannot reconstruct evidence for earlier decisions, but those records can still be reversed with a new event explaining the review.

## Online and Offline are policy modes

**Decision:** Online requires connectivity validation. Offline pauses discovery and retries, restricts surfaces to local content, and runs a preparation sequence over downloaded assets. A normal switch waits for active work; an immediate switch pauses preparation for later resume.

**Reason:** Offline should describe what the app can actually serve without a network, not merely a visual preference.

**Consequence:** Offline preparation can be long and reports its current phase/item. If internet connectivity is lost, Online is revoked with a visible notice. The extension follows the server's persisted mode.

## Retention is separate from Offline mode

**Decision:** Auto-delete is a distinct switch with a 24-hour lifetime per ready file. Turning it off clears active expiry deadlines; media expiry preserves the stub and history.

**Reason:** Temporary local caching gives the user storage control without erasing the catalog or their playback history.

**Consequence:** Deleting soon is a separate Up next section and is not labeled “unwatched.” Deletion rechecks the saved setting and deadline transactionally immediately before unlinking the media file.

## Use a read-only adapter for YouTube playlists

**Decision:** Normalize YouTube playlist and Mix identity across rendered tile, search, channel, and playlist-page captures. Treat `/playlist?list=` and valid `/watch?list=` links as inputs to one adapter and one sync path. Import captured entries as read-only local records; keep local playlists editable in YourTube.

**Reason:** Homepage/search/channel playlist cards are meaningful content, not just a user's personal playlist list. Structural cues and list IDs are more stable than title-string rules, and a shared sync path prevents a surface-specific capture from being silently skipped.

**Consequence:** The extension imports what YouTube has rendered; it does not change the user's YouTube playlists or guarantee hidden/unloaded entries are captured. Playlist records discovered from tiles can initially have no entries; opening an incomplete playlist in YourTube asks the extension to open an inactive acquisition tab, scroll and capture the playlist container, and update the same record while the detail view polls for new entries.

## Keep local metadata bounded and useful

**Decision:** Store capped comment data (up to 1,000), durations, thumbnails, channel avatars, and commenter avatars for downloaded media, and expose metadata work by phase.

**Reason:** The media file is only part of a useful local library; presentation and context should remain available offline too. Capping comments bounds storage and request cost.

**Consequence:** Comment availability and completeness follow YouTube's output and restrictions. Metadata can remain pending or unavailable with a reason; the app does not claim an item is fully prepared before the local assets are saved.

## A displayed video thumbnail is a permanent local asset

**Decision:** Every video thumbnail shown by YourTube is served from `data/images/`. The first successfully cached thumbnail is linked to the video ID and remains canonical across later extension captures and metadata refreshes. Uncached, unsupported external image URLs are not displayed directly.

**Reason:** Once a thumbnail has appeared in the local library, the app already owns the image bytes and should not fetch or transfer that thumbnail again just because a capture repeats or changes its URL.

**Consequence:** The first display waits for the local server to cache the image; if acquisition fails, YourTube shows a placeholder. The per-video asset link and image cache are stored in SQLite and `data/images/`, so both must be included in backups. A later upstream thumbnail change does not replace the saved one.

## Keep analysis and future AI features grounded in local records

**Decision:** Current recommendations use local titles, channels, provenance, search selections, views, progress, and media state. Transcript indexing, semantic search, generated scripts, and stitched multi-video overviews are future work.

**Reason:** A local corpus could support personal analysis without depending on a remote profile, but any content-level AI needs timestamped transcripts and a source-linked editing manifest.

**Consequence:** The recent database analysis was a read-only assistant analysis of current local records, not a built-in YourTube AI feature. Since playback history is aggregated, precise historical watch-session timelines are not available yet.

## Generate a deterministic Daily Mix from local viewing behavior

**Decision:** Build one immutable Daily Mix playlist per Europe/Berlin calendar day, using a deterministic weighted score over saved playback and metadata. Use repeat starts and completion/progress as implicit preference evidence; favor artist matches and shared style tags, then apply recency, local availability, and diversity rules. Recompute tomorrow from the updated database.

**Reason:** A reproducible ranking can make an explainable daily selection without sending viewing history to a service or requiring users to manually rate every artist.

**Consequence:** Artist affinity is inferred from channel identity and title prefixes; style affinity is limited to tags discoverable in stored titles, channel descriptions, topic/section fields, and playlist names. It is not an audio fingerprint or a promise that a never-heard artist is similar. Missing tags mean the candidate receives freshness/variety consideration but no invented style affinity.

## Keep automatic playlists as saved rules over the local library

**Decision:** Store a smart playlist's matching rules and resolve its membership from the current video library when the playlist is opened or refreshed. Support source, comma-separated alternative terms matched against title/topic/section/channel, local-only, unwatched-only, liked-only, ordering, and a bounded result count. Keep a short-lived playback snapshot so changes to views or downloads cannot reorder an active playlist session. Exclude Shorts.

**Reason:** A fixed snapshot becomes stale as stubs arrive, downloads finish, and viewing or like state changes. Saved rules make the playlist follow those changes without creating duplicate playlist-item rows or adding a remote recommendation dependency.

**Consequence:** Membership is deterministic for the same database state and criteria. It refreshes on open or explicit refresh; it does not continuously poll while the playlist remains on screen. Source/category matching is limited to metadata already stored locally. A playback snapshot expires after six hours or server restart.

## Preserve one local player across app navigation

**Decision:** Keep one watch view and one media element alive in the app shell. Move that same element into a draggable mini player when a user navigates away, and restore it on return. Use the existing SQLite playback queue for playlist, card, and mini-player actions.

**Reason:** Recreating the video element on each route interrupts playback and loses its live playback state. A second player or separate queue would create conflicting playback and ordering state.

**Consequence:** SPA navigation preserves the active media element and local progress handlers. Queued items take priority after the current clip ends, even with Autoplay off; automatic playlist and recommendation progression still follows the Autoplay setting. Full page reloads still recreate the document and are outside this in-page continuity behavior.

## Repository and commit boundary

**Decision:** Track source, bundled runtime/license notices, scripts, documentation, and a clean starter database. Ignore the user's runtime database changes, local media, cached images, transcription audio, SQLite WAL/SHM files, logs, environment files, and machine-specific `.DS_Store` files.

**Reason:** A clean starter database makes first-run defaults explicit without publishing a user's media or history. Runtime libraries can contain many gigabytes of private assets and remain outside the repository.

**Consequence:** This project had no prior Git metadata. The first commit is a complete source snapshot, not a continuation of earlier feature-by-feature history. Feature chronology is summarized in the project docs rather than fabricated as commit history.

## Source-available noncommercial release

**Decision:** Publish the project under PolyForm Noncommercial 1.0.0. Keep the copyright and required attribution notice with redistributions. Personal entertainment and hobby use are permitted; the license also allows use by certain listed noncommercial institutions regardless of funding. Other commercial use requires separate permission from the copyright holder; the holder may separately license the code for Ultima. Require contributors to accept `CLA.md` so the copyright holder may also offer separate commercial licenses for their contributions.

**Reason:** The project is intended to be usable by people for private, noncommercial viewing while reserving commercial licensing for the copyright holder.

**Consequence:** This is source available, not OSI-approved open source. The license governs the YourTube code only; it does not grant rights to third-party video content or platform services.

## Keep external media IDs separate from YourTube IDs

**Decision:** Give media from other providers a stable YourTube-local ID and store the provider name, provider-native content ID, canonical source URL, extractor ID, and capture issues in `external_media_sources`. Do not place X post IDs in YouTube ID fields or use yt-dlp's extractor ID as the local media key. X video posts are manually acquired through a browser overlay, classified as Shorts, and stored through the existing integrity-checked media pipeline.

**Reason:** Provider IDs have different formats and identity rules. A mapping table keeps the app's video, playback, checksum, and filename references stable while preserving the exact source identity and making future adapters possible.

**Consequence:** X posts can have a post ID, a different yt-dlp media ID, and a YourTube-local ID; all are retained with explicit roles. The browser sends only rendered post metadata and the canonical status URL, never cookies or direct media URLs. This first adapter does not passively collect X feed stubs or comments/replies. X metadata can omit title, author, poster, avatar, or duration, and yt-dlp support or X access policies can change; the app records those gaps and surfaces download errors instead of treating the X pipeline as equivalent to YouTube's richer rendered-page capture.

## Generate Magic Playlists from local signals

**Decision:** Derive temporary homepage playlists from same-day source downloads, recurring named terms in recent unplayed local downloads, and repeated topic labels or phrases in recent unplayed stubs. Match named topics back across the local library so each playlist can include the seed downloads, related viewing history, and matching stubs. Interleave the cards among homepage video grids and keep a generated membership snapshot stable for six hours of playback.

**Reason:** The library already records source, title/topic/section, download time, views, and playback progress. Those signals can create timely, personal playlists without requiring a remote inference service or changing the stored media model.

**Consequence:** Magic Playlists are generated on demand and are not saved as editable user playlists. Offline mode only includes local files; Shorts and X media are excluded. The current theme and entity discovery is a conservative deterministic text heuristic, so a detected “emerging theme” means a repeated stored label or phrase, not a model-verified semantic relationship. Cards use a restrained blue-pink aura and reduced-motion-aware sparkle animation.
## Keep torrent identity separate from platform adapters

**Decision:** On `experiment/torrent-acquisition`, model a torrent as a distinct source, not as a YouTube/X adapter. The server-managed worker watches `YOURTUBE_MEDIA_DIR/torrents/` and its `incoming/` folder. WebTorrent is the default and limits uploads to zero. An optional qBittorrent backend delegates tracker and peer negotiation to a real local qBittorrent process through its Web API, supporting trackers that allowlist specific client versions. It downloads only the selected episode and matching subtitles at a time, applies no YourTube per-torrent upload cap, and retains YourTube-owned staged data across restarts. A single video maps to a stable YourTube ID from the info hash; files in a multi-file pack each map from `(info_hash, torrent_path)` and appear in one ordered local playlist. MP4/WebM pass through; MKV streams are inspected and prepared as MP4, copying compatible H.264 video when possible, converting incompatible audio to AAC while retaining up to 5.1 channels, retaining supported embedded text subtitles, and transcoding video only when required. Matching external SRT, ASS, SSA, and VTT sidecars are discovered beside the payload. All supported text tracks are stored as managed WebVTT sidecars. Track profile, level, dimensions, frame rate, bitrate, language, and channel layout stay in source metadata. The original torrent payload's size/checksum and each prepared file's integrity record remain distinguishable. Prepared media enters YourTube's existing media-folder integrity pipeline before playback.

**Reason:** Torrent identity describes a package and its payload, not a YouTube or X post. Reusing `external_media_sources` would route torrent records into X/yt-dlp metadata behavior. A separate table preserves the source boundary while reusing YourTube's local file naming, player, and integrity gate.

**Consequence:** Placing a supported `.torrent` manifest in the watched folder starts acquisition automatically. A series pack creates separate playable episode records plus a collection playlist; an individual-file torrent creates one playable item. The worker handles one manifest at a time and moves successfully imported and invalid manifests to separate data folders. qBittorrent credentials are runtime configuration and must not be committed. An existing qBittorrent torrent outside YourTube's staging folder is left untouched. BitTorrent v2/hybrid manifests and bitmap subtitles are unsupported. Re-queuing a manifest restores a missing local file.
