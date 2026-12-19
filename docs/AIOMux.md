# AIOMux

**AIOMux** pairs the best available video stream (such as a 4K UHD BluRay REMUX, DV/HDR10+) with a confirmed audio track in your chosen language (e.g. Portuguese (Brazil)) from another source, delivering a single **HLS VOD** stream with fast startup and full seeking support.

<p align="center">
  <img src="images/aiomux/card.png" alt="AIOMux card in the player pairing a 4K REMUX video source with a PT-BR audio source" width="380">
</p>

## How It Works

1. **Smart selection (no ghost cards):** AIOMux respects your configured video and audio filter pools, prewarms audio donors in parallel, and only injects the card once a playable video + audio pair is confirmed within the list wait budget.
2. **HLS follow-seek engine:** reads only the MKV/MP4 header and cue index via HTTP `Range` requests and generates independent `.ts` segments on demand ? a 60-90+ GB remux opens fast and plays within a **5 GB** sliding disk cache window (guarded by a `statfs` free-disk-space check).
3. **Persistent A/V auto-sync:** when video and audio come from slightly different cuts/editions, AIOMux automatically detects the sync offset and persists it per release in `sync-offsets.json` so subsequent opens skip re-probing.
4. **Resilience & failover:** automatically promotes backup video and audio donors if an origin fails during session open or mid-playback.
5. **Series & resource friendly:** works with *Pre-cache Next Episode* (prewarming the next episode via `?warm=1`) and pauses background work while active HLS segments are being delivered.

## UI Configuration

Open the **AIOMux** tab in AIOStreams settings (enable *Advanced* mode to configure per-pool filters and sources):

<p align="center">
  <img src="images/aiomux/main.png" alt="AIOMux main settings page" width="820">
</p>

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

- `ffmpeg` and `ffprobe` available in `PATH` on the host/container running AIOStreams (used for probing and muxing).
- ARM64 (`aarch64`) is supported (e.g. Oracle `VM.Standard.A1.Flex`); the project Docker build compiles required native tooling for the target platform.

## Environment Variables

```bash
STREAM_MERGE_ENABLED=1
MUX_ENABLED=1
MUX_HLS_ENABLED=1
MUX_HLS_PREFETCH=1
# Optional: minimum free disk space before forcing cache eviction (default: 1 GiB)
# MUX_HLS_MIN_FREE_BYTES=1073741824
```
