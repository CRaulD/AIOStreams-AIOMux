import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export interface AiomuxActiveSession {
  sessionId: string;
  createdAt: number;
  lastActivityAt: number;
  videoFilename?: string;
  audioDurationSec?: number;
  videoDurationSec?: number;
  audioOffsetSec?: number;
  backgroundWindow?: {
    startIndex: number;
    lastIndex: number;
    nextIndex: number;
    capped: boolean;
  };
  requireSyncConfirm: boolean;
  audioTranscode: boolean;
  hasSecondaryAudio: boolean;
  stats: {
    cacheHits: number;
    cacheMisses: number;
    bytesServed: number;
    bytesGenerated: number;
    bytesEvicted: number;
    evictions: number;
    backgroundStarts: number;
    backgroundRestarts: number;
  };
}

export interface AiomuxCircuitEntry {
  key: string;
  role: 'video' | 'audio';
  origin: string;
  failures: number;
  deferredUntil: number;
  remainingMs: number;
}

export interface AiomuxSyncOffsetEntry {
  key: string;
  offsetSec: number;
  state?: 'ok' | 'timeout' | 'incompatible';
  updatedAt: number;
  videoOffsetSec?: number;
  dubOffsetSec?: number;
  dubVerified?: boolean;
}

export interface AiomuxSelectionEntry {
  at: number;
  selectionMs: number;
  attempted: { video: number; audio: number };
  outcome: string;
  candidates: Array<{
    position: number;
    role: 'video' | 'audio';
    filename: string | null;
    host: string | null;
    status: string | null;
  }>;
}

export interface AiomuxDashboardSnapshot {
  sessions: AiomuxActiveSession[];
  circuits: AiomuxCircuitEntry[];
  syncOffsets: AiomuxSyncOffsetEntry[];
  recentSelections: AiomuxSelectionEntry[];
}

const KEY = ['dashboard', 'aiomux'] as const;

export function useAiomuxDashboard() {
  return useQuery({
    queryKey: KEY,
    queryFn: () => api<AiomuxDashboardSnapshot>('/dashboard/aiomux'),
    refetchInterval: 10_000,
  });
}

export function useResetProbeCircuits() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (origin?: string) =>
      api<{ cleared: number }>('POST /dashboard/aiomux/circuits/reset', {
        body: origin ? { origin } : {},
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}

export function useDeleteSyncOffset() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (key: string) =>
      api<{ deleted: boolean }>(
        `DELETE /dashboard/aiomux/sync-offsets/${encodeURIComponent(key)}`
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
}
