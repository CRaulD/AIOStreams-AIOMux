# AIOMux

**AIOMux** pairs the best available video stream (such as a 4K UHD BluRay REMUX, DV/HDR10+) with a confirmed audio track in your chosen language (e.g. Portuguese (Brazil)) from another source, delivering a single **HLS VOD** stream with fast startup and full seeking support.

<p align="center">
  <img src="images/aiomux/hero.webp" alt="AIOMux — best video + best audio, one stream" width="900">
</p>

## How It Works

1. **Presets as separate cards:** save up to five AIOMux presets and show up to three of them as their own cards (`AIOMux · <name>`). Each shown preset runs its own selection (language, addons, pool filters and HLS playback profile) in parallel from one shared donor pool and one shared refresh, and the card order follows the preset order (drag rows to reorder). Hidden presets stay saved in their slot and produce no card.
2. **Independent donor pool (always active with AIOMux):** AIOMux collects candidates for its own pool before AIOStreams' global content filters run, so global language/quality/regex/Stream Expression filters never starve the audio or video donors. Its pool still applies AIOMux's own filters (target language, resolution bounds, quality, video codecs, visual tags, audio codecs, audio channels, video/audio addons, trusted audio, stream types, `onlyMerged`, `pinToTop`) plus structural validation (title, year, season/episode, release blocklist, valid addon and URL/infoHash). Hidden donors are used only for selection: they never appear in the native stream list, API responses, preload or visible statistics. The native list keeps respecting every global AIOStreams filter. The pool is not user-configurable: whenever AIOMux is enabled (default best-of-both mode), it runs; setting `STREAM_MERGE_BEST_OF_BOTH=0` (or `false`) restores legacy mode without hidden donors.
3. **Best-of-both selection with strict language filters:** AIOMux picks the best video by your filters (preferred quality, resolution, bitrate, codec, channels) and pairs it with a confirmed audio track in the selected language from another source. The language is a hard filter — no audio in that language means no pair/card and no language fallback. Inside the chosen language, `preferred` filters act as priority and the best available match is used as fallback. Only confirmed pairs are injected as cards. **Title guard:** a stream's parsed title is compared with the requested metadata title and its aliases (for example the Portuguese title), normalised with the same parser used for metadata matching; a video whose title conflicts with all aliases is dropped from the video pools (`title_mismatch`), and an audio donor whose title conflicts with the video is rejected as `title_mismatch` — different known aliases of the requested work remain compatible. Unlabelled streams (or calls without metadata titles) fail open. **Video retry on duration rejection:** if audio donors are rejected only because their probed duration does not match the selected video, selection retries up to 4 video candidates, excluding the failed video and including the safe pool once the strict pool is exhausted; when at least two distinct target-language donors agree within 2s, the next video is prioritized toward that duration cluster. The old fallback that accepted audio up to 300s away by consensus was removed. Selection logs a structured summary of pool sizes, title-filtered videos, pairing rejections and retry reasons. **Stored MediaInfo reuse:** before running its own `ffprobe`, AIOMux looks up the stream's stored media-info record by release/file identity; only a complete record from a real probe (`reportedBy: ffprobe` or a local probe row with positive duration and a valid index/codec on its video/audio tracks; language tags are optional) skips the probe, and the origin link is still opened/revalidated. Partial or inferred records fall back to `ffprobe`, whose fresh result is written back to the same media-info table for the Formatter and later selections.
4. **Formatter-aware card:** the AIOMux card goes through your configured Formatter, and the real video/audio origins are attached without duplication (or available to custom templates through the `merge.*` fields). The card shows the chosen audio track details without changing sorting.
5. **HLS follow-seek engine:** reads only the MKV/MP4 header and cue index via HTTP `Range` requests and generates independent `.ts` segments on demand with video stream copy (`-c:v copy`, never re-encoded) inside a bounded sliding disk cache. Origin URLs and headers are never exposed to the player. **Fallback audio-only transcode:** TS-copy-compatible donors (`aac`, `ac3`, `eac3`, `mp1/2/3`) are always preferred first; only when no copy-compatible donor wins in the target language can a transcodable donor (`dts`, `truehd`, `opus`, `flac`, `vorbis`, `pcm*`) fall back to audio-only transcode (`eac3` 384–448 kbps for multichannel, `aac` 192 kbps for stereo, with `aresample=async=1:first_pts=0`) while the Capacity Guard accounts for the extra CPU weight (~0.12 steady / ~0.05 startup vCPU).
6. **Persistent A/V auto-sync:** when video and audio come from different cuts/editions (for example, a release with an intro or a different duration), AIOMux detects the sync offset in parallel via video-frame comparison (`av-sync`) and, when the donor carries an original-language track alongside the dub, spectral-flux dub-track alignment (`audio-sync`), persisting the result per pair/release in `sync-offsets.json`. Selection and playback share a single duration-gap ceiling, `min(150, max(90, round(videoSeconds × 0.015)))` seconds (15s for audio assumed without a language label): a probe above it is `duration_mismatch` and feeds the video retry cluster, and auto-sync refuses gaps above the same ceiling. Pairs whose confirmed duration gap exceeds **15s** are marked suspicious: during playback a positive frame mismatch from auto-sync (valid non-blank frames compared and correlation below threshold on the coarse or fine pass, or an incompatible mid-stream cut) persists the donor as incompatible and fails the open with `MuxSyncIncompatibleError`, so failover can promote a backup donor. Timeouts, extraction errors, missing reference frames and blank frames are **inconclusive**, never treated as a positive mismatch: the open proceeds with the last confirmed offset (0 when unconfirmed) and the timeout is cached for **90 seconds** without re-probing (aborted waits are never cached). Suspicious direct-only pairs (`requireSyncConfirm`, no HLS video segments) probe video-frame alignment first with a **12s** cap, then only if it is inconclusive run a bounded **5s** reference-audio fallback and, with **≥2.5s** remaining and a suspicious duration gap, cross-file audio alignment requiring `crossFile: true`; a confirmed video mismatch/incompatible cut skips the dub probe. On a new pair without a cached offset, the first open waits up to the configured first-play budget (server default **14s**, capped at **14s** by `MUX_HLS_SYNC_WAIT_MS`; legacy/off and `MUX_HLS_SYNC_WAIT_MS=0` keep the session's 2s critical wait) while detection has its own wall-clock cap of **18s** (`min(readTimeout, autoSyncTimeout)`; audio-sync windows cap at 7s for dub alignment; reference-audio alignment uses 7s windows with the 3 initial windows in parallel when a single offset center is planned, and 5s windows with the search budget sliced fairly across the planned centers when two centers are planned, with no extra round below 2.5s remaining). During the listing-side `?warm=1` preload a configured wait is raised to at least **21s**, leaving room for indexing (~2s) plus the 18s detection cap before the next open. If the first-play wait expires, the session is served immediately with offset 0 (or the last confirmed offset) and the probe continues in the background: with the background worker on, the startup probe is cancelled and re-run after the first segment; whatever settles is cached in `sync-offsets.json` for the next open. Direct (Client) cards run the same dub detector in the client-inject path (`inject`) when a Direct card is active, but suspicious pairs (`requireSyncConfirm` or gap >15s) skip the probe/cache entirely and still emit the Direct card without `audioDelayMs`; only a strict cross-file consensus (`crossFile: true`) can set a client delay. That first open is slower; subsequent opens reuse the cached offset (per-session `index.json`, release cache `sync-offsets.json`, cached timeout or explicit offset) and are fast. Pairs with a cached offset or the legacy flag-off path are unchanged.
7. **Resilience & failover:** automatically promotes backup video and audio donors if an origin fails during session open or mid-playback.
8. **Series & resource friendly:** works with *Pre-cache Next Episode* (warming the index via `?warm=1`) and pauses background work while active HLS segments are being delivered.

### Auto-sync wait and diagnostics

Auto-sync decisions are unchanged by observability: the thresholds, retry order, cache rules and `MIN_AGREEING_WINDOWS=3` gate are the same, and the new fields only explain what happened.

- **Wait fields on HLS auto-sync logs:** `waitSource` is one of `default` (session 2s fallback), `preset` (profile snapshot), `env` (`MUX_HLS_SYNC_WAIT_MS`), `warm-preload` (`?warm=1` raising a configured wait to at least 21s) or `configured` (direct `createHlsSession` call). `effectiveWaitMs` is the wait actually used, `detectionLimitMs` is `min(readTimeout, autoSyncTimeout)` (normally 18s), `warmAudioHead` reports whether the listing warm preload was active, `cacheHit` marks cache paths, and `abortedBy` is `none`, `critical-wait` (the deferred startup probe cancelled for a background session) or `lifetime` (session closed/expired).
- **`waitOutcome`:** `settled` (detection finished within the first-play wait), `deferred` (wait expired; detection continues in the background and its result is cached), `cache-hit` (release `sync-offsets.json` offset reused), `index-cache` (per-session `index.json` offset reused), `cached-timeout` (90-second negative cache), `cached-incompatible` (cached donor rejection) or `explicit-offset` (caller-supplied offset skips detection).
- **Per-call diagnostics (`caller`):** `direct` (default detector call), `inject` (Direct/Client dub alignment in `inject.ts`), `hls-ref-audio` (shared original-language track), `hls-ref-followup` (short dub follow-up), `hls-parallel` (dub alignment alongside video detection), `hls-cross-file` (separate reference file) and `hls-av` (frame comparison). HLS result/deferred/cache logs include a `calls` array with each call's diagnostics.
- **Detection fields:** `timeoutMs`, `elapsedMs`, `probeMs` (ffprobe/HTTP probes), `extractMs` (cumulative ffmpeg decode/extraction time across attempts), `dspMs` (cumulative correlation/DSP time), `perWindowTimeoutMs` (7s dub / 7s single-center reference / 5s multi-center reference cap), `centersPlanned`/`centersAttempted` (reference-audio offset centers), `windowsSucceeded`/`windowsTimedOut`, and `bestClusterSize`/`bestClusterSpreadSec`/`bestClusterScore`. The cluster fields mirror clustering without the 3-window gate, so a 2-window near miss is visible; `bestClusterScore` is the mean candidate score of that cluster.
- **Failure fields (A/V frame sync):** `stderrClass` (`http_4xx`, `http_5xx`, `timeout`, `aborted`, `output_limit`, `eof` or `other`), `stderrTail` (sanitized, bounded to 400 chars; URLs become `<url>`, credentials/tokens are redacted and control characters stripped) and `bytesRead` (ffmpeg raw output bytes; when a failure is recorded it stays paired with that failure).
- Fields are omitted when not applicable (for example, no failure means no `stderrClass`/`stderrTail`) and are attached to the existing dub, reference-audio, A/V and HLS session log events.

## Docker

The fork publishes a Docker image with `ffmpeg` and `ffprobe` already included:

```bash
docker pull ghcr.io/crauld/aiostreams-aiomux:v2.38.1-aiomux-beta.6
```

Images are built for `linux/amd64` and `linux/arm64`. See the [README Docker Quick Start](../README.md#-docker-quick-start) for the full copy-paste setup and the [latest release](https://github.com/CRaulD/AIOStreams-AIOMux/releases) for pinned version tags.

## UI Configuration

Open the **AIOMux** tab in AIOStreams settings:

<p align="center">
  <img src="images/aiomux/features.webp" alt="AIOMux: preset list, HLS playback profiles and server capacity panel" width="900">
</p>

When AIOMux is enabled, it always builds its own donor pool independently from AIOStreams' global content filters. Multi-preset cards and the independent pool are enabled by default; set `STREAM_MERGE_BEST_OF_BOTH=0` (or `false`) on the server to opt out and restore the legacy single-card behavior.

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
- **Playback**: every preset plays through the server-side HLS engine using its playback profile. When the winning video already carries the target audio, the preset still gets its own HLS card and the session reuses the same file for the audio track — unless the global **Point to the file when the video already has the audio** switch is on (see Card display below). AIOMux no longer exposes a separate client-side mode; presets saved with an older mode are normalized to HLS when the configuration loads.

### HLS playback profiles

| Profile | Sync wait | Prefetch (ahead) | Background worker | Background window | Background read rate | Idle close | Cache cap |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Server default | server default (14s with best-of-both) | server default | on | server default (180s) | server default (4× best-of-both / 1.5× legacy) | server default (20s) | server global ceiling |
| Balanced | 12s | on (2) | on | 120s | 2× | 30s | 512 MB |
| Fast | 14s | on (2) | on | 240s | 4× | 60s | 1024 MB |
| Eco | 6s | off (2) | on | 60s | 1× | 15s | 256 MB |
| Custom | 0–14s | on/off (1–4) | on/off | 30–600s | 1–4× | 10–120s | 256–5120 MB |

- **Prefetch controls only act with the background worker off.** With the worker on, it owns read-ahead through its background window and read rate; `Prefetch`/`Prefetch ahead` are ignored (and disabled in the UI).
- **Custom** starts from its own defaults (12s sync wait, prefetch on with 2 segments ahead, background on with a 180s window at 2×, idle close 30s, cache 256 MB) and exposes each field. Sync wait is capped at 14s so index + detection stay under the player's ~20s startup limit; detection itself is capped at 18s, and the listing-side `?warm=1` preload raises a configured wait to at least 21s (the extra margin is intentional, not a new cap for normal playback).
- **Cache:** each session requests its cache cap (clamped to the server's global HLS cache ceiling). The cache root is shared, so while sessions are open it evicts against the **largest cap among open sessions**; when that session closes, the cap falls back to the next active session.
- Server-wide settings stay server-only: `MUX_HLS_ENABLED`, the cache directory, the global cache ceiling, `MUX_HLS_MIN_FREE_BYTES`, the idle sweeper and internal read/job timeouts are configured through environment variables, not presets.

### Card display (global)

These switches apply to every preset and card:

- **Enable AIOMux** — injects the shown preset cards into your stream lists.
- **Pin cards to the top** — places the cards above the other streams in preset order. With it off, cards keep the positions the global sorter gives them, refilled in preset order.
- **Only show merged cards** — hides every original stream and lists only the confirmed cards in preset order. A title with no confirmed pair can end up with no playable streams.
- **Point to the file when the video already has the audio** — off by default, so every confirmed preset keeps building an HLS card. When on (best-of-both multi-preset mode), if the winning video already carries the target language track (`video.url === audio.url`), AIOMux emits one direct card per file instead of an HLS session: the card points at the original video URL and preserves the video's filename, Formatter/metadata, origin, request headers and player hints. Presets that resolve the same file share the first direct card (in preset order), and native streams stay visible as usual; with **Only show merged cards**, only the AIOMux cards remain, including the direct card. Merges that use external audio still build HLS. Direct cards never use the AIOMux HLS cache, prefetch/background worker or playback capacity guard (selection/probing still runs normally), so the player fetches the original file directly with its own URL, headers and hints.

### Server capacity and guard

Optional and off by default; with the flags off, every legacy behavior above is preserved. `AIOMUX_CAPACITY_ENABLED` stays environment-only (it exposes the panel and API). The guard settings live in the `aiomux` runtime config section, are editable by admins in **Dashboard → Settings → AIOMux** and in the compact **Guard settings** card inside **Server capacity**, and persist in the settings store (database) unless overridden by an environment variable. Changes apply to new admissions immediately without a restart.

- **`AIOMUX_CAPACITY_ENABLED=1`** exposes `GET /api/v1/aiomux/capacity` (a sanitized JSON snapshot: hardware summary, raw/safe session budget, bottleneck, reserve, projected live load — no URLs, tokens, paths or IPs) and the **Server capacity** panel in the AIOMux tab. The route is a `404` while the flag is off.
- **`AIOMUX_GUARD_ENABLED=1`** (or `aiomux.guardEnabled` in the dashboard) enables the adaptive guard before preset selection/probing and before opening or serving an HLS playback session. The panel can be shown without enforcement; the guard works with or without the panel. Metering is always active: even with the guard off, the snapshot still counts real playbacks and selections.

#### Adaptive model

Capacity is displayed in **simultaneous Balanced · 1080p equivalent sessions**, estimated from the real server/container limits (cgroup v2, cgroup v1, or a host fallback when AIOMux runs bare-metal — never the browser's hardware):

- Per-resource raw ceilings: CPU `floor(cores / 0.5)`, RAM `floor((total − process baseline) / 64 MiB)`, playback cache/disk `floor(free / 128 MiB)`, and bandwidth `floor(uplinkMbps / 12)` only when `aiomux.uplinkMbps` (editable in the Dashboard / Guard settings card) or `AIOMUX_UPLINK_MBPS` is set. **Without an uplink configured, bandwidth is not evaluated ("Bandwidth not configured") instead of guessed.** Each resource keeps its raw pool separately, and `N_bruto` (raw sessions, shown on the bar) is the **minimum** of those ceilings; the bottleneck is the resource that sets it.
- There is **no fixed limit of equivalent plays** and no default count cap: the guard is adaptive by real demand. A new playback is held only when projected load reaches `100% − reserve` on any resource (CPU target `cores × (1 − effectiveReserve)`, RAM/disk/bandwidth by remaining headroom). With the default 25% reserve (`AIOMUX_CAPACITY_RESERVE_PERCENT`, 0–60), new plays are held near 75% projected load. Running playbacks are never interrupted, and admission resumes as load falls.
- Projected load combines measured server usage (CPU sampled with a short EWMA), the startup reserve of young leases (decays over ~15 s), and the steady plus startup forecast of the new playback. Listing/probing reservations are tracked separately from playback (HLS) reservations.
- The equivalent weight of a preset/playback is normalized by each resource pool: `peso = N_bruto × max_r(cost_r / rawPool_r)`. Profile weights (Eco, Balanced, Fast, Server default, Custom derived from read rate/prefetch/background/cache) and quality tiers (1080p, 1440p, 2160p) feed the per-resource costs. The planning estimate uses the resolution the preset guarantees via `minResolution` (a flexible 1080p–2160p preset is estimated at 1080p; only a preset requiring 1440p/2160p is weighted at that tier), while the displayed preset range runs from that guaranteed tier up to the preset's highest selectable tier. Playback admission always charges the video stream actually selected (probed or parsed height, with the preset estimate as fallback) — a 4K stream is charged as 4K even when it came from a flexible preset. On a 2 vCPU container this gives roughly Default 4K ≈ 2.38 plays, Default 1080p ≈ 1.08, Fast 1080p ≈ 1.20 and Fast 4K ≈ 2.64.
- A hidden preset contributes **zero** load (no card, probing or playback). Visible presets are counted for the configuration estimate.
- The numbers come from a conservative estimate calibrated on a 2 vCPU / 12 GB ARM64 container (stream copy, 1080p and 4K synthetic media, 1–3 concurrent sessions). Real capacity varies with source bitrate, seek behaviour and audio/video layout; treat the numbers as a planning guide, not a hard measurement.

#### Panel, bar and diagnostics

- The panel shows a headline (`Safe for about N simultaneous playbacks`, reference `Balanced · 1080p`) and a thin bar in equivalent plays: green `0..N_seguro` (`floor(N_bruto × (1 − reserve))`), amber `N_seguro..N_bruto`, red above `N_bruto`, a white marker for projected active load, and a subtle band spanning the total weight of the shown presets. A discreet live line below the bar shows active plays, current projected load, CPU %, RAM used/total, optional cap, `probing N` while selections run, a tightened reserve after an OOM, and `Bandwidth not configured` when no uplink is set. The panel polls every 3 s while the tab is visible.
- A preview box lists the shown presets with their weight in `≈x–y plays` (guaranteed 1080p-ish tier up to the highest selectable tier, e.g. `≈1.1–2.4 plays`), the summary `All shown presets at once: ≈x–y plays`, and `Right now: ≈N at 1080p · ≈N at 4K` per preset, recalculated from live projected load on every poll. Each visible preset row shows the same discreet `≈x–y plays` weight; hidden presets show Hidden and no weight. Alerts appear only when needed: projected load at/above the guard threshold or raw capacity, all shown presets together passing the safe/raw margin, a recent OOM event, missing `ffmpeg`, or an informational notice when the guard is off.
- The admin-only **Guard settings** card (and the **AIOMux** tab under Dashboard → Settings) edits `Enable capacity guard`, `Reserve (%)` (0–60), and `Max simultaneous playbacks` (0–64, where `0` disables the optional hard count cap; the guard otherwise relies only on live headroom). Fields overridden by environment variables are shown locked.
- When the guard denies work, the preset still gets a card for its slot, but it is **not playable** (no media URL, no HLS session): fixed safe copy, `AIOMux · <name>` title, `Diagnostic card · <code>` and `streamMergeOrigin.mode = "diagnostic"`. Operational codes only: `server_memory`, `server_cpu`, `session_limit`, `disk_full`, `ffmpeg_unavailable` (not retryable), `selection_timeout` (the list wait budget elapsed; selection keeps running in the background, a refresh reuses it, and if the pair confirms while that same response is still being assembled the diagnostic card is replaced by the confirmed card) and `server_error`. A normal absence of video/audio simply yields no card, as before.
- HLS playlist/segment requests blocked by the guard return `503` with `Retry-After: 2` and a safe JSON body `{ "error": "<fixed copy>", "code": "<diagnostic code>", "retryable": <boolean> }`.
- Leases are synchronous and released in `finally`; a playback lease lasts as long as its follow-seek HLS session and is released on close, idle close, session expiry or shutdown. The legacy stateless path and `?warm=1` preload hold a request-scoped lease only while the request is in flight.

#### Out-of-memory handling

An OOM-killed request cannot report its own failure, so the guard combines proactive admission with after-the-fact detection: it reads the cgroup OOM kill counter (v2 `memory.events`, v1 `memory.oom_control`), persists it in `capacity-oom-state.json` under the HLS cache directory (override with `AIOMUX_OOM_STATE_FILE`), and when the counter grows it marks a recent OOM for `AIOMUX_OOM_COOLDOWN_MS` (default 10 minutes). During the cooldown the reserve for CPU and RAM is tightened automatically and the count cap is halved (`floor(N_seguro × 0.5)`); disk keeps the configured reserve to avoid false `disk_full` denials, and denials use `server_memory`. The panel shows a "Recent out-of-memory event" warning and the tightened reserve. A counter lower than the persisted value means the container was recreated/restarted, so it resets without pretending an OOM happened. Without a readable cgroup counter, OOM status is reported as unavailable.

| Variable | Default | Description |
| --- | --- | --- |
| `AIOMUX_CAPACITY_ENABLED` | off | Enables `GET /api/v1/aiomux/capacity` and the **Server capacity** panel (environment only). |
| `AIOMUX_GUARD_ENABLED` | off | Enables the adaptive guard for preset selection/probing and HLS playback; emits diagnostic cards and `503` responses only when projected load crosses the reserve target. Overrides `aiomux.guardEnabled`. Off preserves legacy blocking behavior while still metering live plays. |
| `AIOMUX_CAPACITY_RESERVE_PERCENT` | `25` | Safety margin for the OS/AIOStreams (clamped 0–60). Overrides `aiomux.reservePercent`. |
| `AIOMUX_GUARD_MAX_PLAYBACKS` | `0` | Optional hard cap on simultaneous AIOMux playbacks (`0` = no extra cap, max 64). Overrides `aiomux.maxPlaybacks`. |
| `AIOMUX_UPLINK_MBPS` | unset | Optional uplink ceiling in Mbps (overrides `aiomux.uplinkMbps` in Dashboard/UI); without it bandwidth is not evaluated. |
| `AIOMUX_OOM_COOLDOWN_MS` | `600000` | Temporary tightened-reserve/half-cap cooldown window after a detected OOM (10 minutes). |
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

With `STREAM_MERGE_BEST_OF_BOTH` set to `0` (or `false`), the legacy selection, card, wait and donor-pool behavior is preserved (no hidden donors are collected, and the legacy top-level AIOMux fields are used).

| Variable | Default | Description |
| --- | --- | --- |
| `STREAM_MERGE_BEST_OF_BOTH` | on (`1`) | Enabled by default. Enables best-of-both selection, multi-preset cards with per-preset HLS profiles, Formatter-aware card with real origins, first-open sync wait and the independent donor pool. Set `0` or `false` to restore legacy mode (no hidden donors, legacy selection/card/wait). |
| `MUX_HLS_SYNC_WAIT_MS` | `14000` | Server default first-open auto-sync wait budget in milliseconds (capped at `14000`). Used by presets on the **Server default** profile; set `0` (or opt out with `STREAM_MERGE_BEST_OF_BOTH=0`) to restore the legacy 2s wait. Independent of this budget, detection is capped at 18s and `?warm=1` preload raises a configured wait to at least 21s. |
| `MUX_HLS_PREFETCH` | off | Server default for segment prefetching and HLS session pre-warming. Presets on the **Server default** profile inherit it; Balanced/Fast/Eco/Custom set their own. |
| `MUX_HLS_PREFETCH_AHEAD` | `1` | Server default prefetch-ahead segments (1–4) for the **Server default** profile. |
| `MUX_HLS_BACKGROUND_READRATE` | `4` (default) / `1.5` (legacy opt-out) | Server default background remux pace multiplier (1–4) for the **Server default** profile (`4` in default best-of-both mode; `1.5` only when `STREAM_MERGE_BEST_OF_BOTH=0`/`false`). |
| `MUX_HLS_IDLE_CLOSE_MS` | `20000` | Server default idle milliseconds before an unused HLS session is closed; presets can override it in their profile (Custom: 10–120s). |
| `MUX_HLS_CACHE_MAX_BYTES` | `5 GiB` | Global HLS cache ceiling. Every per-session cache request is clamped to this value. |
| `MUX_HLS_MIN_FREE_BYTES` | `1073741824` (1 GiB) | Minimum free disk space before forcing HLS cache eviction. |
| `AIOMUX_CAPACITY_ENABLED` | off | Enables the capacity endpoint and the **Server capacity** panel (environment only). |
| `AIOMUX_GUARD_ENABLED` | off | Enables the adaptive guard with diagnostic cards and guarded HLS playback. |
| `AIOMUX_CAPACITY_RESERVE_PERCENT` | `25` | Reserve for OS/AIOStreams (0–60). |
| `AIOMUX_GUARD_MAX_PLAYBACKS` | `0` | Optional hard cap on simultaneous playbacks (`0` disables the extra cap; max 64). |
| `AIOMUX_UPLINK_MBPS` | unset | Optional uplink ceiling in Mbps. |
| `AIOMUX_OOM_COOLDOWN_MS` | `600000` | Tightened-reserve/half-cap cooldown after a detected OOM. |
| `AIOMUX_PROBE_CONCURRENCY` | `1` | Per-role concurrent probe count (`1–3`) for playback, background and precache flows. Default `1` probes sequentially to avoid adding unnecessary torrents to debrid accounts like TorBox; set `2` or `3` for faster parallel fallback. Listing-time selection uses `AIOMUX_LISTING_PROBE_CONCURRENCY` instead (ignored by `AIOMUX_LAZY_PROBE`). |
| `AIOMUX_LISTING_PROBE_CONCURRENCY` | `2` | Per-role concurrent probe count (`1–3`) for listing-time selection of visible modes only. `1` minimizes TorBox/debrid opens (about 1–2 per new title) with slower sequential fallback; `2` keeps a parallel fallback hedge with about 2–3 opens; `3` maximizes speed and opens the most. Ignored by `AIOMUX_LAZY_PROBE`. |
| `AIOMUX_AUDIO_PREWARM` | `0` | Opt-in parallel audio prewarm (`1` or `true` enables). Off by default so audio donors are only opened after the winning video is confirmed; when enabled it still requires effective probe concurrency above `1`, skips when the top video already advertises the target language, and is bounded by `AIOMUX_MAX_PROBE_CANDIDATES`. |
| `AIOMUX_MAX_PROBE_CANDIDATES` | `9` | Maximum candidates probed per role (`1–12`). Also bounds parallel audio prewarm when `AIOMUX_AUDIO_PREWARM=1`. |
| `AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO` | `1` | Skip HTTP `open()` on listing when a cached torrent (`infoHash` + filename) already has a trusted local `ffprobe` MediaInfo record. Set `0` to always revalidate via `open()`. |
| `AIOMUX_LAZY_PROBE` | `0` | Opt-in lazy/on-click probing (`1` enables). Emits pending cards with zero listing-time probes and runs selection only when playback starts (trade-off: cards appear without pre-confirmed audio/codec metadata and the first click is slower). |
| `MUX_VIDEO_BEST_OF_BOTH_BATCH_WAIT_MS` | `2500` | Wait for remaining parallel video probes in the same batch after the first confirmation (only applies when effective probe concurrency is greater than `1`, including listing-time selection). |
| `MUX_OPEN_TIMEOUT_MS` | `4000` | Timeout in milliseconds for opening a candidate origin URL before probing. |
| `MUX_VIDEO_PROBE_TIMEOUT_MS` | `4000` | Timeout in milliseconds for probing a video candidate. |
| `MUX_AUDIO_PROBE_TIMEOUT_MS` | `5000` | Timeout in milliseconds for probing an audio candidate. |
| `AIOMUX_OOM_STATE_FILE` | `<HLS cache dir>/capacity-oom-state.json` | Persisted OOM counter state. |
