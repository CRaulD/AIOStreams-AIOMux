import type {
  ParsedStream,
  StreamMergeOrigin,
} from '../db/schemas.js';

export interface MergeFormatterLike {
  format(stream: ParsedStream): Promise<{ name: string; description: string }>;
}

type OriginPart = {
  addonName?: string | null;
  serviceId?: string | null;
  filename?: string | null;
};

/** Same "Addon / service: filename" shape the AIOMux card has always shown. */
export function describeMergeOriginPart(part: OriginPart | undefined): string | null {
  if (!part) return null;
  const addon = part.addonName?.trim() || 'unknown';
  const service = part.serviceId?.trim() ? ` / ${part.serviceId.trim()}` : '';
  const filename = part.filename?.trim() || 'unknown';
  return `${addon}${service}: ${filename}`;
}

/**
 * Display stream for the user's Formatter: real video metadata stays untouched,
 * while the audio fields reflect the confirmed donor track instead of the
 * video file's own audio tags. Only used for rendering, never for sorting.
 */
export function mergeDisplayStream(stream: ParsedStream): ParsedStream {
  const audio = stream.streamMergeOrigin?.audio;
  if (!audio || !stream.parsedFile) return stream;
  const audioTags = [
    ...(audio.codec ? [audio.codec] : []),
    ...(audio.atmos && !(audio.codec ?? '').toLowerCase().includes('atmos')
      ? ['Atmos']
      : []),
  ];
  const audioChannels =
    audio.channelLabel && audio.channelLabel !== 'Unknown'
      ? [audio.channelLabel]
      : audio.channels
        ? [`${audio.channels}ch`]
        : [];
  return {
    ...stream,
    parsedFile: {
      ...stream.parsedFile,
      languages: audio.language
        ? [audio.language]
        : stream.parsedFile.languages,
      audioTags,
      audioChannels,
      audioTracks: [],
    },
  };
}

function appendOriginLines(
  description: string | undefined,
  origin: StreamMergeOrigin
): string | undefined {
  const base = description ?? '';
  const lines: string[] = [];
  const videoOrigin = describeMergeOriginPart(origin.video);
  if (videoOrigin && !base.includes(videoOrigin)) {
    lines.push(`🎬 Vídeo [${videoOrigin}]`);
  }
  const audio = origin.audio;
  if (audio) {
    const audioOrigin = describeMergeOriginPart(audio);
    const label = [audio.language, audio.summary]
      .filter((value): value is string => Boolean(value && value.trim()))
      .join(' · ');
    if (!audioOrigin || !base.includes(audioOrigin)) {
      lines.push(
        `🔊 Áudio ${label}${audioOrigin ? ` [${audioOrigin}]` : ''}`.trim()
      );
    }
  } else if (
    origin.label &&
    !base.includes('will be strictly validated when playback starts')
  ) {
    lines.push(
      `⏳ Áudio ${origin.label} will be strictly validated when playback starts; no pair is confirmed yet.`
    );
  }
  if (lines.length === 0) return description;
  return base ? `${base}\n${lines.join('\n')}` : lines.join('\n');
}

/**
 * Format a stream with the user's Formatter, then guarantee the AIOMux card
 * still shows the real video and audio origins. Legacy passthrough streams
 * keep their originalName/originalDescription.
 */
export async function formatStreamForDisplay(
  stream: ParsedStream,
  formatter: MergeFormatterLike
): Promise<{ name: string; description: string }> {
  const formatted = stream.addon.formatPassthrough
    ? {
        name: stream.originalName || stream.addon.name,
        description: stream.originalDescription ?? '',
      }
    : await formatter.format(mergeDisplayStream(stream));
  const origin = stream.streamMergeOrigin;
  // Diagnostic cards carry fixed, safe copy and have no media origins to add.
  if (!origin || origin.mode === 'diagnostic') return formatted;
  return {
    name: formatted.name,
    description: appendOriginLines(formatted.description, origin) ?? '',
  };
}
