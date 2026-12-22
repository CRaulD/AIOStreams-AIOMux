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

### Server capacity and guard

Optional and off by default; with the flags off, every legacy behavior above is preserved. Both flags are server-side environment variables (`=1` to enable).

- **`AIOMUX_CAPACITY_ENABLED=1`** exposes `GET /api/v1/aiomux/capacity` (a sanitized JSON snapshot: hardware summary, raw/safe session budget, bottleneck, reserve, live playback/selection load — no URLs, tokens, paths or IPs) and the **Server capacity** panel in the AIOMux tab. The route is a `404` while the flag is off.
- **`AIOMUX_GUARD_ENABLED=1`** enforces that budget before preset selection/probing and before opening or serving an HLS playback session. The panel can be shown without enforcement; the guard works with or without the panel.

#### Model

Capacity is expressed in **simultaneous Balanced · 1080p equivalent sessions** (`1.0 eq.`), estimated from the real server/container limits (cgroup v2, cgroup v1, or a host fallback when AIOMux runs bare-metal — never the browser's hardware):

- Per-resource raw ceilings: CPU `floor(cores / 0.5)`, RAM `floor((total − process baseline) / 64 MiB)`, playback cache/disk `floor(free / 128 MiB)`, and bandwidth `floor(AIOMUX_UPLINK_MBPS / 12)` only when `AIOMUX_UPLINK_MBPS` is set. **Without the uplink variable, bandwidth is not evaluated ("Bandwidth not configured") instead of guessed.**
- `N_bruto` (raw sessions) is the **minimum** of those ceilings; the bottleneck is the resource that sets it. `N_seguro` (safe sessions) is `floor(N_bruto × (1 − reserve))`, with a 25% default reserve (`AIOMUX_CAPACITY_RESERVE_PERCENT`, clamped 0–60%) for the OS and AIOStreams.
- Each preset's cost is converted to equivalent sessions: `eq = max(cost[resource] / refCost[resource])`, excluding bandwidth when the uplink is not configured. Profile weights (Eco ≈ 0.85, Balanced = 1.0, Fast ≈ 1.6, default ≈ 1.2, custom derived from its read rate/prefetch/background/cache settings) and quality tiers (1080p = 1.0, 1440p, 2160p) multiply the reference costs. The preset estimate uses the resolution the preset guarantees via `minResolution`: a preset that merely allows up to 2160p is estimated at 1080p; only a preset requiring 1440p or 2160p is weighted at that tier. Playback admission charges the video stream actually selected (probed or parsed height, with the preset estimate as fallback) — a 4K stream is charged as 4K even when it came from a flexible 1080p–2160p preset.
- A hidden preset contributes **zero** load (no card, probing or playback). Visible presets are counted for the configuration estimate; listing/probing reservations are tracked separately from playback (HLS) reservations.
- The numbers come from a conservative estimate calibrated on a 2 vCPU / 12 GB ARM64 container (stream copy, 1080p and 4K synthetic media, 1–3 concurrent sessions). Real capacity varies with source bitrate, seek behaviour and audio/video layout; treat the numbers as a planning guide, not a hard measurement.

#### Panel, bar and diagnostics

- The panel shows a headline (`Safe for about N simultaneous playbacks`, reference `Balanced · 1080p`) and a thin bar in estimated simultaneous plays: green `0..N_seguro`, amber `N_seguro+1..N_bruto`, red above `N_bruto`, with a marker for live playback equivalent sessions. A discreet live line below the bar shows active plays, CPU %, RAM used/total, `probing N` while selections run, and `Bandwidth not configured` when no uplink is set. The panel polls every 3 s while the tab is visible. Alerts appear only when needed: live or visible-configuration load above the safe/raw limits, a recent OOM event, or missing `ffmpeg`. Each visible preset row shows a discreet weight (e.g. `1.2×`, tooltip explains the quality tier considered); hidden presets show Hidden and no weight.
- When the guard denies work, the preset still gets a card for its slot, but it is **not playable** (no media URL, no HLS session): fixed safe copy, `AIOMux · <name>` title, `Diagnostic card · <code>` and `streamMergeOrigin.mode = "diagnostic"`. Operational codes only: `server_memory`, `server_cpu`, `session_limit`, `disk_full`, `ffmpeg_unavailable` (not retryable), `selection_timeout` (the list wait budget elapsed; selection keeps running in the background and a refresh reuses it) and `server_error`. A normal absence of video/audio simply yields no card, as before.
- HLS playlist/segment requests blocked by the guard return `503` with `Retry-After: 2` and a safe JSON body `{ "error": "<fixed copy>", "code": "<diagnostic code>", "retryable": <boolean> }`.
- Leases are synchronous and released in `finally`; a playback lease lasts as long as its follow-seek HLS session and is released on close, idle close, session expiry or shutdown. The legacy stateless path and `?warm=1` preload hold a request-scoped lease only while the request is in flight.

#### Out-of-memory handling

An OOM-killed request cannot report its own failure, so the guard combines proactive admission with after-the-fact detection: it reads the cgroup OOM kill counter (v2 `memory.events`, v1 `memory.oom_control`), persists it in `capacity-oom-state.json` under the HLS cache directory (override with `AIOMUX_OOM_STATE_FILE`), and when the counter grows it marks a recent OOM for `AIOMUX_OOM_COOLDOWN_MS` (default 10 minutes). During the cooldown the temporary budget is halved (`floor(N_seguro × 0.5)`) and denials use `server_memory`; the panel shows a "Recent out-of-memory event" warning. A counter lower than the persisted value means the container was recreated/restarted, so it resets without pretending an OOM happened. Without a readable cgroup counter, OOM status is reported as unavailable.

| Variable | Default | Description |
| --- | --- | --- |
| `AIOMUX_CAPACITY_ENABLED` | off | Enables `GET /api/v1/aiomux/capacity` and the **Server capacity** panel. |
| `AIOMUX_GUARD_ENABLED` | off | Enforces the safe budget for preset selection/probing and HLS playback; emits diagnostic cards and `503` responses. Off preserves legacy behavior. |
| `AIOMUX_CAPACITY_RESERVE_PERCENT` | `25` | Safety margin for the OS/AIOStreams (clamped 0–60). |
| `AIOMUX_UPLINK_MBPS` | unset | Optional uplink ceiling in Mbps; without it bandwidth is not evaluated. |
| `AIOMUX_OOM_COOLDOWN_MS` | `600000` | Temporary half-budget window after a detected OOM (10 minutes). |
| `AIOMUX_OOM_STATE_FILE` | `<HLS cache dir>/capacity-oom-state.json` | Persisted OOM counter state (keep it on a persistent volume if the container is recreated). |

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
| `AIOMUX_CAPACITY_ENABLED` | off | Enables the capacity endpoint and the **Server capacity** panel. |
| `AIOMUX_GUARD_ENABLED` | off | Enforces the capacity budget with diagnostic cards and guarded HLS playback. |
| `AIOMUX_CAPACITY_RESERVE_PERCENT` | `25` | Reserve for OS/AIOStreams (0–60). |
| `AIOMUX_UPLINK_MBPS` | unset | Optional uplink ceiling in Mbps. |
| `AIOMUX_OOM_COOLDOWN_MS` | `600000` | Half-budget cooldown after a detected OOM. |
| `AIOMUX_OOM_STATE_FILE` | `<HLS cache dir>/capacity-oom-state.json` | Persisted OOM counter state. |
