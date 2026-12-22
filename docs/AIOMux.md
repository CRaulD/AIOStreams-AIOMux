# AIOMux

**AIOMux** pairs the best available video stream (such as a 4K UHD BluRay REMUX, DV/HDR10+) with a confirmed audio track in your chosen language (e.g. Portuguese (Brazil)) from another source, delivering a single **HLS VOD** stream with fast startup and full seeking support.

<p align="center">
  <img src="images/aiomux/hero.webp" alt="AIOMux — best video + best audio, one stream" width="900">
</p>

## How It Works

1. **Presets as separate cards:** save up to five AIOMux presets and show up to three of them as their own cards (`AIOMux · <name>`). Each shown preset runs its own selection (language, addons, pool filters and HLS playback profile) in parallel from one shared donor pool and one shared refresh, and the card order follows the preset order (drag rows to reorder). Hidden presets stay saved in their slot and produce no card.
2. **Independent donor pool (always active with AIOMux):** AIOMux collects candidates for its own pool before AIOStreams' global content filters run, so global language/quality/regex/Stream Expression filters never starve the audio or video donors. Its pool still applies AIOMux's own filters (target language, resolution bounds, quality, video codecs, visual tags, audio codecs, audio channels, video/audio addons, trusted audio, stream types, `onlyMerged`, `pinToTop`) plus structural validation (title, year, season/episode, release blocklist, valid addon and URL/infoHash). Hidden donors are used only for selection: they never appear in the native stream list, API responses, preload or visible statistics. The native list keeps respecting every global AIOStreams filter. The pool is not user-configurable: whenever AIOMux is enabled with `STREAM_MERGE_BEST_OF_BOTH=1`, it runs; legacy configurations are split by the server flag only.
3. **Best-of-both selection with strict language filters:** AIOMux picks the best video by your filters (preferred quality, resolution, bitrate, codec, channels) and pairs it with a confirmed audio track in the selected language from another source. The language is a hard filter — no audio in that language means no pair/card and no language fallback. Inside the chosen language, `preferred` filters act as priority and the best available match is used as fallback. Only confirmed pairs are injected as cards.
4. **Formatter-aware card:** the AIOMux card goes through your configured Formatter, and the real video/audio origins are attached without duplication (or available to custom templates through the `merge.*` fields). The card shows the chosen audio track details without changing sorting.
5. **HLS follow-seek engine:** reads only the MKV/MP4 header and cue index via HTTP `Range` requests and generates independent `.ts` segments on demand with stream copy (`-c copy`, no re-encode) inside a bounded sliding disk cache. Origin URLs and headers are never exposed to the player.
6. **Persistent A/V auto-sync:** when video and audio come from different cuts/editions (for example, a release with an intro or a different duration), AIOMux detects the sync offset and persists it per pair/release in `sync-offsets.json`. On a new pair without a cached offset, the first open waits for detection (default budget **13s**, capped at **14s**, so index + detection stay under the player's ~20s startup limit) and creates the session already aligned. That first open is slower; subsequent opens reuse the cached offset and are fast. If detection cannot confirm an offset, the session falls back to offset 0. Pairs with a cached offset or the legacy flag-off path are unchanged.
7. **Resilience & failover:** automatically promotes backup video and audio donors if an origin fails during session open or mid-playback.
8. **Series & resource friendly:** works with *Pre-cache Next Episode* (warming the index via `?warm=1`) and pauses background work while active HLS segments are being delivered.

## Docker

The fork publishes a Docker image with `ffmpeg` and `ffprobe` already included:

```bash
docker pull ghcr.io/crauld/aiostreams-aiomux:aiomux
```

Images are built for `linux/amd64` and `linux/arm64`. See the [README Docker Quick Start](../README.md#-docker-quick-start) for the full copy-paste setup and the [latest release](https://github.com/CRaulD/AIOStreams-AIOMux/releases) for pinned version tags.

## UI Configuration

Open the **AIOMux** tab in AIOStreams settings:

<p align="center">
  <img src="images/aiomux/main.png" alt="AIOMux settings page with the preset list and global card display options" width="820">
</p>

When AIOMux is enabled, it always builds its own donor pool independently from AIOStreams' global content filters. `STREAM_MERGE_BEST_OF_BOTH=1` must be set on the server for multi-preset cards and the independent pool; with the flag off the legacy single-card behavior is preserved.

### Presets

- **Presets** lists every saved preset (up to 5). Drag a row to change the card order; the order of the list is the order of the cards in Stremio.
- The switch on each row controls whether the preset is shown as a card. At most 3 presets can be shown at once; turning on a fourth shows an error toast. A hidden preset keeps its position in the list and produces no card.
- Row actions let you edit, duplicate or delete a preset. Duplicating inserts the copy right after the original, **Add preset** creates a fresh preset with default settings and appends it to the end, and the last remaining preset cannot be deleted. Deleting or hiding a preset leaves the others in place.
- Click a preset name (or the edit action) to open its editor, split into four groups:
  - **General** — name (card title `AIOMux · <name>`), Show as a card and Language.
  - **HLS playback** — the playback profile for this preset (see below).
  - **Video pool** — Resolution bounds, Quality, Video codecs, Visual tags, Video addons and Stream types.
  - **Audio pool** — Audio addons & trusted, Audio codecs and Audio channels.
- Each filter category opens in the same drill-in list layout used across AIOStreams. Required passes when at least one value matches (candidates without parsed metadata are not restricted), Excluded always wins and Preferred only adds ranking weight.
- **Language** is a hard filter for that preset: no audio in the language means no pair and no card. Leave it empty to follow the global Preferred Languages order.
- **Playback**: every preset plays through the server-side HLS engine using its playback profile. When the winning video already carries the target audio, the preset still gets its own HLS card and the session reuses the same file for the audio track. AIOMux no longer exposes a separate client-side mode; presets saved with an older mode are normalized to HLS when the configuration loads.

### HLS playback profiles

| Profile | Sync wait | Prefetch (ahead) | Background worker | Background window | Background read rate | Idle close | Cache per session |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Server default | server default (13s with best-of-both) | server default | on | server default (180s) | server default (4× best-of-both / 1.5× legacy) | server default (20s) | server global ceiling |
| Balanced | 12s | on (2) | on | 180s | 2× | 30s | 256 MB |
| Fast | 14s | on (3) | on | 300s | 4× | 60s | 512 MB |
| Eco | 6s | off (1) | on | 60s | 1× | 15s | 256 MB |
| Custom | 0–14s | on/off (1–4) | on/off | 30–600s | 1–4× | 10–120s | 256–5120 MB |

- **Custom** starts from the Balanced values and exposes each field. Sync wait is capped at 14s so index + detection stay under the player's ~20s startup limit.
- The server cap always wins: a per-session cache request is clamped to the server's global HLS cache ceiling.
- Server-wide settings stay server-only: `MUX_HLS_ENABLED`, the cache directory, the global cache ceiling, `MUX_HLS_MIN_FREE_BYTES`, the idle sweeper and internal read/job timeouts are configured through environment variables, not presets.

### Card display (global)

These switches apply to every preset and card:

- **Enable AIOMux** — injects the shown preset cards into your stream lists.
- **Pin cards to the top** — places the cards above the other streams in preset order. With it off, cards keep the positions the global sorter gives them, refilled in preset order.
- **Only show merged cards** — hides every original stream and lists only the confirmed cards in preset order. A title with no confirmed pair can end up with no playable streams.

## Requirements

- **Docker (recommended):** the published image already includes `ffmpeg` and `ffprobe` — nothing to install on the host.
- **Bare-metal / custom container:** `ffmpeg` and `ffprobe` must be available in `PATH` (used for probing and muxing).
- **ARM64 (`aarch64`)** is supported; images are built natively for `linux/arm64`.
- **Disk space:** the HLS follow-seek cache lives under `./data` (Docker volume `/app/data`); keep a few GB free for the sliding segment cache.

## Environment Variables

Enable the fork flags in your `.env` (the sample `.env` already enables them):

```bash
STREAM_MERGE_ENABLED=1
STREAM_MERGE_BEST_OF_BOTH=1
MUX_ENABLED=1
MUX_HLS_ENABLED=1
MUX_HLS_PREFETCH=1
```

With `STREAM_MERGE_BEST_OF_BOTH` unset/`0`, the legacy selection, card, wait and donor-pool behavior is preserved (no hidden donors are collected, and the legacy top-level AIOMux fields are used).

| Variable | Default | Description |
| --- | --- | --- |
| `STREAM_MERGE_BEST_OF_BOTH` | off | Enables best-of-both selection, multi-preset cards with per-preset HLS profiles, Formatter-aware card with real origins, first-open sync wait and the independent donor pool. |
| `MUX_HLS_SYNC_WAIT_MS` | `13000` | Server default first-open auto-sync wait budget in milliseconds (capped at `14000`). Used by presets on the **Server default** profile; set `0` to restore the legacy 2s wait. |
| `MUX_HLS_PREFETCH` | off | Server default for segment prefetching and HLS session pre-warming. Presets on the **Server default** profile inherit it; Balanced/Fast/Eco/Custom set their own. |
| `MUX_HLS_PREFETCH_AHEAD` | `1` | Server default prefetch-ahead segments (1–4) for the **Server default** profile. |
| `MUX_HLS_BACKGROUND_READRATE` | `1.5` (legacy) / `4` (best-of-both) | Server default background remux pace multiplier (1–4) for the **Server default** profile. |
| `MUX_HLS_IDLE_CLOSE_MS` | `20000` | Server default idle milliseconds before an unused HLS session is closed; presets can override it in their profile (Custom: 10–120s). |
| `MUX_HLS_CACHE_MAX_BYTES` | `5 GiB` | Global HLS cache ceiling. Every per-session cache request is clamped to this value. |
| `MUX_HLS_MIN_FREE_BYTES` | `1073741824` (1 GiB) | Minimum free disk space before forcing HLS cache eviction. |
