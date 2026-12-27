<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://cdn.jsdelivr.net/gh/selfhst/icons/png/aiostreams-light.png">
    <img alt="AIOStreams-AIOMux" src="https://cdn.jsdelivr.net/gh/selfhst/icons/png/aiostreams.png" width="160" height="160">
  </picture>
</p>

<h1 align="center">AIOStreams-AIOMux</h1>

<p align="center">
  <strong>An AIOStreams fork that pairs the best video with audio in your language, muxed on the fly.</strong>
</p>

<p align="center">
  <img src="docs/images/aiomux/hero.webp" alt="AIOMux — best video + best audio, one stream" width="900">
</p>

<p align="center">
  <a href="https://github.com/CRaulD/AIOStreams-AIOMux/releases"><img src="https://img.shields.io/badge/version-2.39.2--aiomux.2-blue?style=for-the-badge&logo=github" alt="Version 2.39.2-aiomux.2"></a>
  <a href="https://github.com/CRaulD/AIOStreams-AIOMux/pkgs/container/aiostreams-aiomux"><img src="https://img.shields.io/badge/registry-ghcr.io-2496ED?style=for-the-badge&logo=docker&logoColor=white" alt="Docker image on GHCR"></a>
  <a href="https://github.com/Viren070/AIOStreams"><img src="https://img.shields.io/badge/fork%20of-AIOStreams-181717?style=for-the-badge&logo=github" alt="Fork of AIOStreams"></a>
</p>

> **AIOStreams-AIOMux** is a fork of [AIOStreams](https://github.com/Viren070/AIOStreams) by
> [Viren070](https://github.com/Viren070) and contributors, maintained by
> [CRaulD](https://github.com/CRaulD) under the same AGPL-3.0 license.
> All core AIOStreams features remain; this fork adds the **AIOMux** HLS mux engine.
> Upstream public instances and hosted apps do not include AIOMux — self-host this fork's
> Docker image to use it.

> [!WARNING]
> **Single-IP debrid risk (Real-Debrid, AllDebrid):** AIOMux's HLS engine and probing
> access streams from your server's IP, which can trigger warnings or bans if mixed with
> playback from your home/mobile IP. I've used **TorBox** throughout development without
> issues since it allows multiple concurrent IPs. Always check your provider's ToS —
> [full details below](#-disclaimer).

---

## 🎬 AIOMux (fork feature)

AIOMux takes the best video you have access to (for example a 4K UHD BluRay REMUX with
DV/HDR10+) and pairs it with a confirmed audio track in your chosen language (for example
Portuguese (Brazil)) from another source, delivering one playable **HLS VOD** stream with fast
startup and full seeking support.

<p align="center">
  <img src="docs/images/aiomux/features.webp" alt="AIOMux: preset management, tuned HLS playback profiles and server capacity estimation" width="900">
</p>

- **Independent donor pool (always active with AIOMux).** AIOMux collects its own donors before
  AIOStreams' global content filters run (language, quality, regex, Stream Expressions), while
  its native list keeps respecting every global filter. The pool applies AIOMux's own filters
  and structural validation (title, year, season/episode, blocklist, valid addon/URL) and
  hidden donors never appear in the list, API responses, preload or visible statistics. The
  pool is not user-configurable: when AIOMux is enabled with `STREAM_MERGE_BEST_OF_BOTH=1`,
  it always runs.
- **Presets as separate cards.** Save up to 5 AIOMux presets — each with its own language,
  addons, pool filters and HLS playback profile — and show up to 3 of them as separate cards
  (`AIOMux · <name>`). Drag presets to choose the card order. Playback profiles are
  **Server default**, **Balanced**, **Fast**, **Eco** and **Custom** (sync wait up to 14s,
  prefetch, background worker, idle close and cache cap — shared across open sessions and
  always clamped to the server's cache ceiling).
- **Best-of-both selection with strict language filters.** Picks the best video by your
  filters (preferred quality, resolution, bitrate, codec, channels) and pairs it with a
  confirmed audio track in the selected language. Language is a hard filter: no audio in that
  language means no pair and no card. Within the language, `preferred` filters act as
  priority and the best available match is used as fallback. Parsed stream titles are checked
  against the requested metadata titles and aliases, so a wrong show is rejected
  (`title_mismatch`) instead of forming a false pair; unlabelled streams fail open. When every
  target-language audio donor is rejected only by duration, selection retries the next video
  candidate (including the safe pool, up to 4 videos) and prioritizes the duration agreed by
  the rejected audio cluster. Only confirmed pairs become cards.
- **Formatter-aware card.** The AIOMux card goes through your configured Formatter; the real
  video/audio origins are included without duplication (also exposed to custom templates as
  `merge.*` fields) and the audio details reflect the chosen track without changing sorting.
- **Direct-file option for native audio.** Global switch (off by default) to show one direct
  AIOMux card pointing at the original video file when the winning video already carries the
  target audio, instead of building HLS; external-audio merges still use HLS, and direct cards
  bypass the AIOMux HLS cache/worker and playback capacity guard.
- **On-the-fly HLS follow-seek mux.** Reads only the MKV/MP4 header and cue index via HTTP
  `Range` requests and generates `.ts` segments on demand with stream copy (`-c copy`, no
  re-encode) inside a bounded sliding disk cache. Signed origin URLs and headers never reach
  the player.
- **Persistent A/V auto-sync.** For releases with different cuts or durations, AIOMux detects
  the sync offset and stores it per pair/release in `sync-offsets.json`. Selection and playback
  share one duration-gap limit (`min(150, max(90, round(videoSeconds × 0.015)))`; 15s for
  audio assumed without a language label), so a card is never emitted for a gap that auto-sync
  would refuse to repair; the old 300s consensus fallback was removed. Pairs with a confirmed
  gap above 15s are marked suspicious: on playback a positive frame mismatch (or an
  incompatible cut) rejects the donor with a typed error and caches it as incompatible, while
  a timeout or extraction failure stays inconclusive and falls back to offset 0. A new pair
  without a cached offset waits for detection on first open so playback starts aligned; later
  opens use the cache and are fast.
- **Optional server capacity meter and adaptive guard.** With `AIOMUX_CAPACITY_ENABLED=1`,
  the Server capacity panel and `GET /api/v1/aiomux/capacity` show a one-line ceiling estimate
  per active preset (based on its maximum selectable resolution), live CPU/RAM and projected
  load, plus an optional simulator. With `AIOMUX_GUARD_ENABLED=1`, new plays are held only
  when projected load reaches the reserve target; running plays are never interrupted, and
  actual playback resolution is charged. Both flags are off by default.
- **Resilience & series friendly.** Promotes backup video/audio donors on failure, supports
  *Pre-cache Next Episode* (`?warm=1`), and pauses background remux work while segments are
  being delivered.

See [docs/AIOMux.md](docs/AIOMux.md) for screenshots, behavior details and tuning variables.

---

## 🐳 Docker Quick Start

The published image already contains everything AIOMux needs (`ffmpeg` and `ffprobe`
included) and is built for `linux/amd64` and `linux/arm64`.

The sample `compose.yaml` tracks the latest stable release (`:latest`, currently `v2.39.2-aiomux.2`).
Changes on the `aiomux` branch that have not been tagged yet are not part of the quick start.

**Requirements**

- Docker Engine 24+ (or Docker Desktop) with Docker Compose v2.
- A few GB of free disk space for `./data` (the HLS follow-seek cache lives there).
- A `BASE_URL` reachable by your player: `http://localhost:3000` works for local testing;
  for Stremio on other devices use a public **HTTPS** URL (for example behind a reverse proxy).

### 1. Download the compose file and environment sample

```bash
mkdir aiomux && cd aiomux
curl -fsSL -O https://raw.githubusercontent.com/CRaulD/AIOStreams-AIOMux/aiomux/compose.yaml
curl -fsSL -o .env https://raw.githubusercontent.com/CRaulD/AIOStreams-AIOMux/aiomux/.env.sample
```

### 2. Set your URL and secret key

Edit `.env` and set:

- `BASE_URL` — e.g. `http://localhost:3000` or `https://aiomux.example.com`
- `SECRET_KEY` — a 64-character hex string; generate one with:

```bash
openssl rand -hex 32
```

(Windows PowerShell: `-join ((0..31) | ForEach-Object { '{0:x2}' -f (Get-Random -Minimum 0 -Maximum 255) })`)

The AIOMux flags (`STREAM_MERGE_ENABLED`, `STREAM_MERGE_BEST_OF_BOTH`, `MUX_ENABLED`,
`MUX_HLS_ENABLED`, `MUX_HLS_PREFETCH`) are already enabled in the sample.
Never commit or share your `.env`.

### 3. Start the container

```bash
docker compose up -d
docker compose ps
curl http://localhost:3000/api/v1/status
```

The first run pulls the image. The container includes a healthcheck and exposes port
`3000`; `./data` is mounted at `/app/data` and keeps config, cache and sync offsets.

### 4. Configure and install

1. Open `${BASE_URL}/stremio/configure` (for local tests:
   `http://localhost:3000/stremio/configure`).
2. Add your debrid/service credentials and addons as usual.
3. Open the **AIOMux** tab, enable AIOMux and configure the audio language, video/audio
   addons and pool filters. AIOMux always uses its own donor pool when enabled, regardless of
   AIOStreams' global filters; the native stream list keeps respecting those global filters.
   Presets, their HLS playback profiles and the optional server capacity panel are described
   in [docs/AIOMux.md](docs/AIOMux.md).
4. Save, then install the addon in Stremio (or another Stremio-compatible app) from the
   Save & Install step.

The first play of a new video/audio pair may wait a few seconds for A/V sync detection (the
default wait budget is 13s, capped at 14s); later plays of that pair are fast.

### 5. Update

New images are published by GitHub Actions only when a release tag (`v*-aiomux*`) is
pushed. To update, change the image tag in `compose.yaml` to the new release, then run:

```bash
docker compose pull
docker compose up -d
```

### Image tags

| Tag | Meaning |
| --- | --- |
| `ghcr.io/crauld/aiostreams-aiomux:latest` | Latest stable release (default in the sample `compose.yaml`). |
| `ghcr.io/crauld/aiostreams-aiomux:v2.39.2-aiomux.2` | Current pinned stable release. |

Use the versioned tag above for installation. For rollback or debugging, a specific commit build is available as `ghcr.io/crauld/aiostreams-aiomux:sha-<short>`.

<details>
<summary><strong>Build from source instead</strong></summary>

This tracks the `aiomux` branch (unreleased development code). For the validated release,
use the pinned image above.

```bash
git clone --branch aiomux https://github.com/CRaulD/AIOStreams-AIOMux.git
cd AIOStreams-AIOMux
cp .env.sample .env
# Set BASE_URL and SECRET_KEY in .env, then build the image locally:
docker build -t aiostreams-aiomux:local .
docker run -d --name aiostreams --restart unless-stopped \
  --env-file .env -p 3000:3000 -v ./data:/app/data aiostreams-aiomux:local
```

The first build compiles the app inside Docker and takes several minutes.
</details>

---

## ⚙️ AIOMux environment variables

The full list and tuning options are in [docs/AIOMux.md](docs/AIOMux.md#environment-variables).
The essentials enabled by the sample `.env`:

| Variable | Default | Description |
| --- | --- | --- |
| `STREAM_MERGE_ENABLED` | off | Enables Stream Merge / AIOMux in the server. |
| `STREAM_MERGE_BEST_OF_BOTH` | off | Best-of-both selection, multi-preset cards with per-preset HLS profiles, Formatter-aware card with real origins, strict language pairing, independent donor pool and first-open sync wait. Off keeps legacy behavior including the legacy donor pool. |
| `MUX_ENABLED` | off | Enables the mux subsystem and session routes. |
| `MUX_HLS_ENABLED` | off | Enables HLS playback mode. |
| `MUX_HLS_PREFETCH` | off | Pre-warms confirmed HLS sessions and next-episode indexes. |
| `MUX_HLS_SYNC_WAIT_MS` | `13000` | Server default first-open sync wait budget in ms (max `14000`); used by presets on **Server default**, while each preset profile can set its own wait. `0` restores the legacy 2s wait. |
| `AIOMUX_CAPACITY_ENABLED` | off | Shows the **Server capacity** panel and `GET /api/v1/aiomux/capacity` (sanitized snapshot from the real server/container limits). Off keeps the route as a `404`. |
| `AIOMUX_GUARD_ENABLED` | off | Enables the adaptive admission guard before selection/probing and HLS playback, holding new plays only when projected load reaches the reserve target. Also editable by admins in Dashboard → Settings → AIOMux. Off keeps legacy behavior while still metering live plays. |

---

## 🧩 What else comes from AIOStreams

This fork keeps the upstream AIOStreams feature set: one addon for your Stremio addons,
debrid services and Usenet providers, with filters, sorting, deduplication, stream
expressions, a custom Formatter, catalogs, groups, templates and profiles. It also includes the
configuration UI, built-in addons, dashboard and companion apps.

- [AIOStreams documentation](https://aiostreams.org)
- [AIOStreams upstream repository](https://github.com/Viren070/AIOStreams)
- [AIOMux changes in this fork](docs/AIOMux.md)

---

## ⚠️ Disclaimer

> [!WARNING]
> **Debrid account / IP-sharing ban risk (Real-Debrid, AllDebrid, etc.):** Services like
> **Real-Debrid** and **AllDebrid** strictly enforce single-IP usage and may warn or ban
> accounts that access the service from multiple IPs simultaneously.
>
> - In **HLS (Server)** mode, AIOMux fetches the video and audio streams through your
>   **server's IP** (via HTTP `Range` requests / `ffmpeg`). If your device also plays a
>   stream directly from your home/mobile IP at the same time — or if multiple people use
>   the same account through different IPs — your debrid provider may flag or ban the
>   account.
> - Even probing (`ffprobe` / fast-probe) accesses the stream URL from the server's IP.
>   Avoid using strict single-IP debrid accounts on shared or public instances where
>   server requests and client playback come from different IPs.
> - When self-hosting, route traffic consistently (for example, keep playback on the same
>   network/IP or behind a proxy) and check your debrid provider's Terms of Service before
>   enabling AIOMux.
> - Providers that allow concurrent access from multiple IPs (such as **TorBox**, depending
>   on plan) are generally unaffected by this restriction — I've used TorBox throughout
>   development without issues. Still, always verify your provider's current Terms of
>   Service.

AIOStreams-AIOMux does not host, store or distribute any content. It connects to the sources
you configure (addons, debrid services and Usenet providers) and plays what they return.
Nothing here endorses or promotes access to copyrighted content. You are responsible for
complying with the laws that apply to you and with the terms of every service you use.

## 🙏 Credits

- **AIOStreams** by [Viren070](https://github.com/Viren070) and contributors — the upstream
  project this fork is based on, licensed under AGPL-3.0.
- **AIOMux fork** maintained by [CRaulD](https://github.com/CRaulD).
- Upstream AIOStreams builds on [mpv](https://mpv.io), [FFmpeg](https://ffmpeg.org),
  [libass](https://github.com/libass/libass), [Media3 ExoPlayer](https://github.com/androidx/media),
  [WebGPU-Player](https://github.com/alchemyyy/WebGPU-Player), [JASSUB](https://github.com/ThaUnknown/jassub),
  Jellyfin, [MediaFlow Proxy](https://github.com/mhdzumair/mediaflow-proxy),
  [StremThru](https://github.com/MunifTanjim/stremthru), [NzbDAV](https://github.com/nzbdav-dev/nzbdav),
  [AltMount](https://github.com/javi11/altmount), and the addon/formatter projects credited in the
  [upstream README](https://github.com/Viren070/AIOStreams#credits).
