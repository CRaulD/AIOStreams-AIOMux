import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@aiostreams/ui/button';
import { toast } from 'sonner';
import { aiomuxCapacityQuery } from '@/lib/queries';
import { useStatus } from '@/context/status';
import { ServerCapacityPanel } from '@/components/menu/miscellaneous/_components/stream-merge/CapacityPanel';
import { GuardSettingsCard } from '@/components/menu/miscellaneous/_components/stream-merge/GuardSettingsCard';
import {
  useAiomuxDashboard,
  useDeleteSyncOffset,
  useResetProbeCircuits,
} from './queries';

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSec(sec: number): string {
  return `${sec >= 0 ? '+' : ''}${sec.toFixed(3)}s`;
}

export function AiomuxDashboardPage() {
  const { status } = useStatus();
  const clientOnly = status?.settings?.streamMerge?.clientOnly === true;
  const { data, isLoading, isError, refetch } = useAiomuxDashboard();
  const {
    data: capacity,
    isLoading: capacityLoading,
    isError: capacityError,
    refetch: refetchCapacity,
  } = useQuery(aiomuxCapacityQuery(true));
  const resetCircuits = useResetProbeCircuits();
  const deleteOffset = useDeleteSyncOffset();

  const handleReset = (origin?: string) => {
    resetCircuits.mutate(origin, {
      onSuccess: (res) => {
        toast.success(`Cleared ${res.cleared} circuit(s)`);
      },
      onError: (err) => {
        toast.error(
          err instanceof Error ? err.message : 'Failed to reset circuits'
        );
      },
    });
  };

  const handleDeleteOffset = (key: string) => {
    deleteOffset.mutate(key, {
      onSuccess: () => {
        toast.success('Sync offset removed');
      },
      onError: (err) => {
        toast.error(
          err instanceof Error ? err.message : 'Failed to delete sync offset'
        );
      },
    });
  };

  if (isLoading) {
    return (
      <div className="p-6 text-sm text-[--muted]">
        Loading AIOMux diagnostics...
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="space-y-3 p-6">
        <p className="text-sm text-[--muted]">
          Could not load AIOMux diagnostics.
        </p>
        <Button size="sm" intent="primary" rounded onClick={() => refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-6 p-4 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold text-white">AIOMux</h1>
          <p className="text-sm text-[--muted]">
            Server capacity, guard settings, live HLS sessions, tripped probe
            circuits, sync-offset cache and recent selections.
          </p>
        </div>
        <Button size="sm" intent="gray-outline" rounded onClick={() => refetch()}>
          Refresh
        </Button>
      </div>

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-white">Server capacity</h2>
        {capacity ? (
          <>
            <ServerCapacityPanel
              capacity={capacity}
              isAdmin={true}
              clientOnly={clientOnly}
            />
            <GuardSettingsCard />
          </>
        ) : capacityLoading ? (
          <p className="rounded-lg border border-white/10 bg-white/[0.02] p-4 text-xs text-[--muted]">
            Loading server capacity...
          </p>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/[0.02] p-4">
            <p className="text-xs text-[--muted]">
              {capacityError
                ? 'Could not load server capacity right now.'
                : 'Server capacity is not available right now.'}
            </p>
            <Button
              size="sm"
              intent="primary"
              rounded
              onClick={() => refetchCapacity()}
            >
              Retry
            </Button>
          </div>
        )}
      </section>

      <section className="space-y-2 rounded-lg border border-white/10 bg-white/[0.02] p-4">
        <h2 className="text-sm font-semibold text-white">
          Active HLS sessions ({data.sessions.length})
        </h2>
        {data.sessions.length === 0 ? (
          <p className="text-xs text-[--muted]">No active HLS sessions.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 text-[--muted]">
                <tr>
                  <th className="py-1.5 pr-3">Session</th>
                  <th className="py-1.5 pr-3">File</th>
                  <th className="py-1.5 pr-3">Sync</th>
                  <th className="py-1.5 pr-3">Worker</th>
                  <th className="py-1.5 pr-3">Hits / Misses</th>
                  <th className="py-1.5 pr-3">Served / Generated</th>
                  <th className="py-1.5 pr-3">Restarts</th>
                  <th className="py-1.5">Flags</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 text-white/90">
                {data.sessions.map((s) => (
                  <tr key={s.sessionId}>
                    <td className="py-1.5 pr-3 font-mono">
                      {s.sessionId.slice(0, 8)}
                    </td>
                    <td
                      className="max-w-[14rem] truncate py-1.5 pr-3 text-[11px]"
                      title={s.videoFilename}
                    >
                      {s.videoFilename ?? '—'}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums">
                      {s.audioOffsetSec !== undefined
                        ? formatSec(s.audioOffsetSec)
                        : '—'}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums text-[11px]">
                      {s.backgroundWindow
                        ? `${s.backgroundWindow.startIndex}..${s.backgroundWindow.lastIndex} (next ${s.backgroundWindow.nextIndex}${s.backgroundWindow.capped ? ', capped' : ''})`
                        : '—'}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums">
                      {s.stats.cacheHits} / {s.stats.cacheMisses}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums">
                      {formatMb(s.stats.bytesServed)} /{' '}
                      {formatMb(s.stats.bytesGenerated)}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums">
                      {s.stats.backgroundRestarts}
                    </td>
                    <td className="py-1.5 space-x-1">
                      {s.audioTranscode && (
                        <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">
                          audio-tx
                        </span>
                      )}
                      {s.hasSecondaryAudio && (
                        <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-200">
                          dual-audio
                        </span>
                      )}
                      {s.requireSyncConfirm && (
                        <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-[10px] text-rose-200">
                          sync-check
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-2 rounded-lg border border-white/10 bg-white/[0.02] p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-white">
            Tripped probe circuits ({data.circuits.length})
          </h2>
          {data.circuits.length > 0 && (
            <Button
              size="sm"
              intent="gray-outline"
              rounded
              disabled={resetCircuits.isPending}
              onClick={() => handleReset()}
            >
              Reset all
            </Button>
          )}
        </div>
        {data.circuits.length === 0 ? (
          <p className="text-xs text-[--muted]">No origins deferred.</p>
        ) : (
          <ul className="divide-y divide-white/5 text-xs">
            {data.circuits.map((c) => (
              <li
                key={c.key}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <div>
                  <span className="font-mono text-white">{c.origin}</span>
                  <span className="ml-2 text-[--muted]">
                    {c.role} · {c.failures} failures ·{' '}
                    {Math.ceil(c.remainingMs / 1000)}s left
                  </span>
                </div>
                <Button
                  size="sm"
                  intent="gray-outline"
                  rounded
                  disabled={resetCircuits.isPending}
                  onClick={() => handleReset(c.origin)}
                >
                  Reset
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2 rounded-lg border border-white/10 bg-white/[0.02] p-4">
        <h2 className="text-sm font-semibold text-white">
          Sync-offset cache ({data.syncOffsets.length})
        </h2>
        {data.syncOffsets.length === 0 ? (
          <p className="text-xs text-[--muted]">No cached sync offsets.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 text-[--muted]">
                <tr>
                  <th className="py-1.5 pr-3">Key</th>
                  <th className="py-1.5 pr-3">Offset</th>
                  <th className="py-1.5 pr-3">State</th>
                  <th className="py-1.5 pr-3">Updated</th>
                  <th className="py-1.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 text-white/90">
                {data.syncOffsets.map((row) => (
                  <tr key={row.key}>
                    <td className="py-1.5 pr-3 font-mono text-[11px]">
                      {row.key.slice(0, 40)}
                    </td>
                    <td className="py-1.5 pr-3 tabular-nums">
                      {formatSec(row.offsetSec)}
                    </td>
                    <td className="py-1.5 pr-3">{row.state ?? 'ok'}</td>
                    <td className="py-1.5 pr-3 text-[--muted]">
                      {new Date(row.updatedAt).toLocaleString()}
                    </td>
                    <td className="py-1.5 text-right">
                      <Button
                        size="sm"
                        intent="alert-outline"
                        rounded
                        disabled={deleteOffset.isPending}
                        onClick={() => handleDeleteOffset(row.key)}
                      >
                        Delete
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-2 rounded-lg border border-white/10 bg-white/[0.02] p-4">
        <h2 className="text-sm font-semibold text-white">
          Recent selections ({data.recentSelections.length})
        </h2>
        {data.recentSelections.length === 0 ? (
          <p className="text-xs text-[--muted]">No recent selections yet.</p>
        ) : (
          <ul className="divide-y divide-white/5 text-xs">
            {data.recentSelections.map((sel, idx) => (
              <li
                key={`${sel.at}-${idx}`}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <div>
                  <span className="font-medium text-white">{sel.outcome}</span>
                  <span className="ml-2 text-[--muted]">
                    {sel.selectionMs}ms · V:{sel.attempted.video} A:
                    {sel.attempted.audio}
                  </span>
                </div>
                <span className="text-[--muted]">
                  {new Date(sel.at).toLocaleTimeString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
