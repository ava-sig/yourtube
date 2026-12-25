# YourTube

**Your personal video library, built to stay with you.**

Collect videos from YouTube, X, Yahoo Finance and your own media folders. Watch locally, organize your collection, and take your library between your computer and an external drive.

YourTube runs on your own computer. Its browser extension helps discover and capture videos, while the app keeps your files, metadata and viewing history under your control.

## Get started

You need Node.js 22.5 or newer and npm. Install `yt-dlp`, `ffmpeg` and `ffprobe` for video acquisition and media preparation.

```sh
npm ci
npm start
```

Open [YourTube on localhost](http://127.0.0.1:4173).

To capture videos from browser pages, open `chrome://extensions`, enable Developer mode, select **Load unpacked**, and choose the repository's `extension` folder. See the [technical guide](docs/README-TECHNICAL.md#load-the-extension) for extension setup, Safari notes and automatic discovery. You can also [run with Docker](docs/README-TECHNICAL.md#run-in-docker).

## Explore the app

### Discover and organize

- **Home** brings together your feed, saved discoveries and locally available videos. Browse topic chips, including current X trends, and explore videos captured from X and Yahoo Finance.
- **Search** finds videos, channels and playlists in your library. Online mode can also use available source metadata.
- **Playlists and channels** organize your collection. Use Watch later, your queue, and generated mixes to build a viewing session.
- **Library insights** show viewing activity, sources and collection statistics.

### Watch your way

- **Local player** plays saved files with seeking, playback speed, subtitles and Up next. Continue in the mini player while moving around the app.
- **Shorts** provides a vertical viewing session with quick navigation, saved conversations and a Keep action. Unavailable items can be skipped while their acquisition is deferred.
- **Live feeds** can play while online when the source provides a playable stream.
- **Comments** stay with the library when available. X conversations preserve the original post and nested replies, with source links and saved snapshots.

### Capture and download

- **Browser capture** adds a download control to supported YouTube, X and Yahoo Finance pages. Captured items retain their source links and available metadata.
- **Automatic discovery** can collect new stubs from YouTube, Yahoo Finance and X Explore on a schedule. Run individual sources manually or pause discovery in the app.
- **Media download limit** in Settings sets the maximum simultaneous downloads across sources. Choose 5, 10, 20 or 30.
- **Downloads** shows transfers, preparation, failures and completed items. Retry, dismiss or stop an acquisition, and move on to the next item in a playlist.
- **Home Cinema** imports torrent files and groups season packs by collection. Choose individual episodes, prioritize or exclude them, play ready episodes, and retain subtitles. With qBittorrent, original payloads can remain available for seeding.
- **Metadata** is collected alongside the media where available, including artwork, authors and comments. TVmaze and the optional FileList integration can enrich torrent collections.

### Keep your library yours

- **Storage** can use your computer and an external drive together. Move files in either direction, see where they live, and review conflicting copies in Reconcile.
- **Keep** makes a playable local copy available on this computer when the original lives on a drive. Auto-delete can remove eligible downloads after 24 hours while retaining their records.
- **Offline mode** limits browsing and playback to local material and pauses online discovery. Drive-only files become available again when their drive reconnects.
- **History and records** remain useful after a media file is deleted. YourTube retains metadata and integrity fingerprints for later downloads.
- **Activity notices** show background work, connection changes and storage moves. The system ledger records operations for later inspection.

### Planned transcript search

We’re exploring a local transcript index that could search spoken words and jump to matching moments. Reusing subtitles and transcribing missing audio are proposed steps. Library-wide transcription and semantic search are not implemented yet.

### Planned discovery nodes

We’re exploring a headless version of YourTube for VPS deployments. A discovery node would collect video stubs and their source details, then share them with personal YourTube libraries. It would run without a player or personal viewing history. A browser extension could still perform discovery in Chrome.

Syndication would let libraries receive these discoveries. Federation between independent YourTube instances is a possible later step. Neither remote syndication nor a headless deployment role is available yet. See the [technical guide](docs/README-TECHNICAL.md#planned-headless-discovery-nodes) for the proposed design.

## Screenshots

[![Local playback with Up next and saved comments](screenshots/local-playback-and-queue.jpg)](screenshots/local-playback-and-queue.jpg)

<details>
<summary>More screens</summary>

| Screen | What it shows |
| --- | --- |
| [Downloads](screenshots/downloads-active-progress.jpg) | Transfer and preparation progress |
| [Downloaded library](screenshots/downloaded-library.jpg) | Browse saved videos |
| [Library by topic](screenshots/library-by-topic.jpg) | Group and filter the collection |
| [Shorts](screenshots/shorts-player-and-navigation.jpg) | Vertical playback and navigation |
| [Shorts conversation](screenshots/shorts-local-conversation.jpg) | Read saved replies |
| [Library insights](screenshots/library-insights.jpg) | Explore library statistics |
| [Recently finished](screenshots/downloads-recently-finished.jpg) | Find newly saved media |
| [Background preparation](screenshots/background-preparation.jpg) | Inspect preparation work |

</details>

## Documentation

- [Technical guide](docs/README-TECHNICAL.md) covers installation, configuration, integrations, storage paths and operating commands.
- [Feature reference](docs/FEATURES.md) describes the implemented behavior in more detail.
- [Architecture](docs/ARCHITECTURE.md) explains the components and data flow.
- [Decision record](docs/DECISIONS.md) explains key design choices.
- [Contributing](CONTRIBUTING.md) explains development and contribution expectations.

## License

YourTube is source available under the [PolyForm Noncommercial License 1.0.0](LICENSE). The license covers the code and does not grant rights to third-party media. See [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md).
