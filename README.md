# SoundCloud True Shuffle

Chromium extension that gives SoundCloud a real, full-collection shuffle instead of only shuffling the tracks currently loaded in the DOM.

It fetches the entire collection through SoundCloud's internal API, keeps a shuffled queue in the background, and drives SoundCloud's native player directly without page reloads.

![SoundCloud True Shuffle popup](docs/screenshots/popup.png)

## Features

- **Full-library shuffle** — works on Likes, Reposts, Tracks, Profile Mix (tracks + reposts), single playlists, and All Playlists (including liked sets on `/you/sets`).
- **Native playback** — plays through SoundCloud's own player without hard reloads, respects native Repeat One, and handles scrubbing to `0:00` cleanly.
- **Queue popup** — Now Playing controls (`Prev`, `Next`, `Reshuffle`, `Loop`), jump to any upcoming track, live search across the full remaining queue, and tab handoff.
- **Page controls** — context shuffle buttons on SoundCloud pages and compact `Prev / Stop / Next` controls next to the footer player.
- **Update check** — checks GitHub Releases periodically and on demand from the popup footer.

## Install

No build step is needed — compiled JS is included in the repo and in release archives.

1. Download the latest archive from [Releases](https://github.com/ledgerkeeper/soundcloud-true-shuffle/releases/latest) (or clone the repo).
2. Open `chrome://extensions/` (or your Chromium browser's extensions page).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the extracted folder.

## Usage

Open any SoundCloud profile, likes page, or playlist and click the injected **Shuffle** button on the page or pick an action from the extension popup.

If this is a fresh install and SoundCloud hasn't sent a `client_id` yet, the extension will try to fetch it automatically (or just play any track for a second).

## Permissions

- `storage` — saves your queue, playback position, and settings across worker restarts.
- `cookies` — reuses your SoundCloud `oauth_token` for `/you/*` and private playlists.
- `webRequest` — passively reads `client_id` / `app_version` from SoundCloud API traffic.

No telemetry, no external servers (aside from optional GitHub release checks).

## Development

```bash
pnpm install
pnpm run verify   # tests + typecheck + generated JS check + build + dist check
```

Edit files under `src/**/*.ts`, then run `pnpm run build` so `src/*.js` and `dist/` stay in sync. Architecture notes live in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## License

Apache 2.0 — see [LICENSE](LICENSE). Not affiliated with SoundCloud.
