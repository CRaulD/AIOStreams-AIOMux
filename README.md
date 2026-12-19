<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/selfhst/icons/png/aiostreams.png" width="120" alt="AIOStreams logo" />
</p>

<h1 align="center">AIOStreams + AIOMux</h1>

<p align="center">
  <strong>One addon for all your sources — plus AIOMux, which pairs the best video with the best audio.</strong>
</p>

<p align="center">
  <a href="https://github.com/Viren070/AIOStreams"><img src="https://img.shields.io/badge/upstream-Viren070%2FAIOStreams-6E56CF?style=for-the-badge&logo=github" alt="Upstream AIOStreams"></a>
  <a href="https://github.com/Viren070/AIOStreams/stargazers"><img src="https://img.shields.io/github/stars/Viren070/AIOStreams?style=for-the-badge&logo=github&label=upstream%20stars" alt="Upstream stars"></a>
  <a href="https://discord.viren070.me"><img src="https://img.shields.io/discord/1225024298490662974?style=for-the-badge&logo=discord&color=5865F2&label=discord" alt="Discord"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=for-the-badge" alt="License"></a>
</p>

<p align="center">
  <a href="#what-is-aiostreams">What is AIOStreams?</a> ·
  <a href="#what-is-aiomux">What is AIOMux?</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#requirements">Requirements</a> ·
  <a href="#credits">Credits</a>
</p>

<p align="center">
  <img src="docs/images/aiomux/card.png" alt="AIOMux card pairing a 4K REMUX video source with a PT-BR audio source" width="420" />
</p>

---

## What is AIOStreams?

**[AIOStreams](https://github.com/Viren070/AIOStreams)** (created by [Viren070](https://github.com/Viren070)) is a self-hosted Stremio **super-addon** that brings your addons, debrid services, and Usenet sources together in one place.

Instead of juggling multiple addons with different settings and messy results, you configure AIOStreams once. It fetches results from your sources, removes duplicates, filters/sorts/formats them by your rules, and returns one clean list to play in Stremio.

- **One unified list** from Stremio addons + built-in addons + debrid/Usenet services
- **Powerful control** over filtering, sorting, deduplication, and formatting
- **Self-hosted** (Docker / Node.js) with a web UI for configuration

> [!NOTE]
> This repository is a fork focused on the **AIOMux** server-side feature. For the full upstream project, official docs, apps, and support, see **[Viren070/AIOStreams](https://github.com/Viren070/AIOStreams)** and **[aiostreams.org](https://aiostreams.org)**.
> Upstream AIOStreams also includes separate desktop/TV/mobile player apps — this fork does **not** maintain or distribute those apps.

## What is AIOMux?

**AIOMux** is the feature added in this fork. It automatically combines the **best video source** with the **best audio source** in your preferred language, then delivers a single playable HLS stream.

**Example:** take a high-quality **4K REMUX (DV/HDR10+)** video from one source and pair it with a confirmed **Portuguese (Brazil)** audio track from another source — automatically.

<p align="center">
  <img src="docs/images/aiomux/main.png" alt="AIOMux settings page" width="920" />
</p>

### Why AIOMux?

Sometimes the best video has no audio in your language, and the source with your language has lower video quality. AIOMux fixes that by matching them for you.

### Key features

- **Smart selection (no ghost cards)** — respects your video/audio filter pools, prewarms audio donors in parallel, and only shows the AIOMux card when a playable pair is confirmed.
- **HLS follow-seek playback** — reads MKV/MP4 headers/cues via HTTP Range requests and generates `.ts` segments on demand, so large remuxes start fast and seek smoothly.
- **Persistent A/V auto-sync** — detects and caches per-release sync offsets when video/audio come from different cuts.
- **Resilient playback** — promotes backup video/audio donors on failure (including mid-playback) and supports next-episode prewarm (`?warm=1`).
- **Configurable in the UI** — pick audio language, resolution bounds, quality, video addons, audio addons, and trusted addons for untagged audio.

## Screenshots

<p align="center">
  <img src="docs/images/aiomux/quality.png" alt="AIOMux quality filter" width="260" />
  <img src="docs/images/aiomux/resolution.png" alt="AIOMux resolution bounds" width="260" />
  <img src="docs/images/aiomux/language.png" alt="AIOMux audio language selection" width="260" />
</p>

<p align="center">
  <img src="docs/images/aiomux/audio_addons.png" alt="AIOMux audio addons and trusted addons for untagged audio" width="420" />
</p>

## Quick start

This fork follows the same self-hosted setup as AIOStreams. For full deployment options, use the official guide: **[aiostreams.org/getting-started](https://aiostreams.org/getting-started)**.

### Enable AIOMux

Set these environment variables on your AIOStreams instance:

```bash
STREAM_MERGE_ENABLED=1
MUX_ENABLED=1
MUX_HLS_ENABLED=1
MUX_HLS_PREFETCH=1
# Optional: minimum free disk space before forcing cache eviction (default: 1 GiB)
# MUX_HLS_MIN_FREE_BYTES=1073741824
```

Then open **AIOMux** in AIOStreams settings and configure your preferred language, filters, and addons.

> More details: [docs/AIOMux.md](docs/AIOMux.md)

## Requirements

- `ffmpeg` and `ffprobe` available in `PATH` on the host/container running AIOStreams (used for probing and muxing).
- ARM64 (`aarch64`) supported (e.g. Oracle `VM.Standard.A1.Flex` / Ampere A1). The Docker build compiles required native tooling for the target platform.

## Credits

- **AIOStreams** was created by **[Viren070](https://github.com/Viren070)** — https://github.com/Viren070/AIOStreams
- This repository is an independent fork that adds/experiments with **AIOMux** on top of AIOStreams.
- All original AIOStreams credit belongs to the upstream project and its contributors.

## Disclaimer

This project is not affiliated with or endorsed by the upstream AIOStreams project. AIOMux is an experimental fork feature and behavior may change.

## License

This fork follows the upstream project license. See [LICENSE](LICENSE).
