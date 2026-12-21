# AIOMux

**AIOMux** pairs the best available video stream (such as a 4K UHD BluRay REMUX, DV/HDR10+) with a confirmed audio track in your chosen language (e.g. Portuguese (Brazil)) from another source, delivering a single **HLS VOD** stream with fast startup and full seeking support.

<p align="center">
  <img src="images/aiomux/hero.webp" alt="AIOMux — best video + best audio, one stream" width="900">
</p>

## How It Works

1. **Independent donor pool (on by default):** AIOMux collects candidates for its own pool before AIOStreams' global content filters run, so global language/quality/regex/Stream Expression filters never starve the audio or video donors. Its pool still applies AIOMux's own filters (target language, resolution bounds, quality, video codecs, visual tags, audio codecs, audio channels, video/audio addons, trusted audio, stream types, `onlyMerged`, `pinToTop`) plus structural validation (title, year, season/episode, release blocklist, valid addon and URL/infoHash). Hidden donors are used only for selection: they never appear in the native stream list, API responses, preload or visible statistics. The native list keeps respecting every global AIOStreams filter. Turn **Independent donor pool** off to return to the legacy model where AIOMux only uses streams approved by the global filters (its resolution, quality, codec, tag and audio filters are then disabled and ignored, while language, addons, stream types, `onlyMerged` and `pinToTop` remain active and saved filter values are preserved).
2. **Best-of-both selection with strict language filters:** AIOMux picks the best video by your filters (preferred quality, resolution, bitrate, codec, channels) and pairs it with a confirmed audio track in the selected language from another source. The language is a hard filter — no audio in that language means no pair/card and no language fallback. Inside the chosen language, `preferred` filters act as priority and the best available match is used as fallback. Only confirmed pairs are injected as cards.
3. **Formatter-aware card:** the AIOMux card goes through your configured Formatter, and the real video/audio origins are attached without duplication (or available to custom templates through the `merge.*` fields). The card shows the chosen audio track details without changing sorting.
4. **HLS follow-seek engine:** reads only the MKV/MP4 header and cue index via HTTP `Range` requests and generates independent `.ts` segments on demand with stream copy (`-c copy`, no re-encode) inside a bounded sliding disk cache. Origin URLs and headers are never exposed to the player.
5. **Persistent A/V auto-sync:** when video and audio come from different cuts/editions (for example, a release with an intro or a different duration), AIOMux detects the sync offset and persists it per pair/release in `sync-offsets.json`. On a new pair without a cached offset, the first open waits for detection (default budget **13s**, capped at **14s**, so index + detection stay under the player's ~20s startup limit) and creates the session already aligned. That first open is slower; subsequent opens reuse the cached offset and are fast. If detection cannot confirm an offset, the session falls back to offset 0. Pairs with a cached offset or the legacy flag-off path are unchanged.
6. **Resilience & failover:** automatically promotes backup video and audio donors if an origin fails during session open or mid-playback.
7. **Series & resource friendly:** works with *Pre-cache Next Episode* (warming the index via `?warm=1`) and pauses background work while active HLS segments are being delivered.

## Docker

The fork publishes a Docker image with `ffmpeg` and `ffprobe` already included:

```bash
docker pull ghcr.io/crauld/aiostreams-aiomux:aiomux
```

Images are built for `linux/amd64` and `linux/arm64`. See the [README Docker Quick Start](../README.md#-docker-quick-start) for the full copy-paste setup and the [latest release](https://github.com/CRaulD/AIOStreams-AIOMux/releases) for pinned version tags.

## UI Configuration

Open the **AIOMux** tab in AIOStreams settings (enable *Advanced* mode to configure per-pool filters and sources):

<p align="center">
  <img src="images/aiomux/main.png" alt="AIOMux main settings page" width="820">
</p>

Enable **Independent donor pool** (default when AIOMux is enabled) to let AIOMux build its own donor pool independently from AIOStreams' global content filters. Switch it off to only use streams that pass the global filters; in that mode the pool's **Resolution bounds**, **Quality**, **Video codecs**, **Visual tags**, **Audio codecs** and **Audio channels** rows are greyed out and ignored (their saved values stay intact and become active again when the switch is turned back on). **Language**, **Video addons**, **Audio addons & trusted**, **Stream types**, **Only merged** and **Pin merged streams to the top** remain active in both modes. `STREAM_MERGE_BEST_OF_BOTH=1` must be set on the server for the independent pool to work; with the flag off the legacy behavior is preserved.

Each filter category (such as **Quality** and **Resolution bounds**) follows AIOStreams' native drill-in layout with searchable selectors:

<p align="center">
  <img src="images/aiomux/quality.png" alt="Quality subpage in AIOMux" width="420">
  <img src="images/aiomux/resolution.png" alt="Resolution bounds subpage in AIOMux" width="420">
</p>

Language, video addons, and audio addons (including trusted addons for untagged audio) are configured the same way:

<p align="center">
  <img src="images/aiomux/language.png" alt="Audio language selection in AIOMux" width="420">
  <img src="images/aiomux/audio_addons.png" alt="Audio addons and trusted addons for untagged audio in AIOMux" width="420">
</p>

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

With `STREAM_MERGE_BEST_OF_BOTH` unset/`0`, the legacy selection, card, wait and donor-pool behavior is preserved (no hidden donors are collected).

| Variable | Default | Description |
| --- | --- | --- |
| `STREAM_MERGE_BEST_OF_BOTH` | off | Enables best-of-both selection, Formatter-aware card with real origins, first-open sync wait and the independent donor pool (`streamMerge.independentPool`, on by default in the UI). |
| `MUX_HLS_SYNC_WAIT_MS` | `13000` | First-open auto-sync wait budget in milliseconds (capped at `14000`). Set `0` to restore the legacy 2s wait. |
| `MUX_HLS_MIN_FREE_BYTES` | `1073741824` (1 GiB) | Minimum free disk space before forcing HLS cache eviction. |
| `MUX_HLS_BACKGROUND_READRATE` | `1.5` (best-of-both) | Background remux pace multiplier (1–4) to keep foreground segment delivery fast. |
| `MUX_HLS_IDLE_CLOSE_MS` | `20000` | Idle milliseconds before an unused HLS session is closed. |
