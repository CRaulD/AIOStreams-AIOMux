/**
 * Real server/container hardware probe for the AIOMux capacity meter.
 *
 * Reads cgroup v2 first, then cgroup v1 (the reference VM uses v1 paths), and
 * falls back to host Node metrics when the process is not containerised. It
 * never returns filesystem paths or command output; only numeric metrics and
 * fixed status enums leave this module.
 */
import { execFile, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CapacityHardwareProbe {
  ts: number;
  source: 'cgroup-v2' | 'cgroup-v1' | 'host';
  cpuCores: number;
  /** CPU cores currently in use (delta of cgroup usage between calls). */
  cpuUsageCores: number;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryCacheBytes: number;
  /** Reclaimable-aware available memory for guard checks. */
  memoryAvailableBytes: number;
  memoryBaselineBytes: number;
  diskTotalBytes: number;
  diskFreeBytes: number;
  bandwidthMbps: number | null;
  ffmpegAvailable: boolean;
  oomKillCount: number | null;
  recentOom: boolean;
  oomCounterStatus: 'available' | 'unavailable' | 'reset';
  oomDetectedAt: number | null;
  oomCooldownMs: number;
}

export interface CapacityProbeOptions {
  cgroupRoot?: string;
  cacheDir?: string;
  stateFile?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  ffmpegAvailable?: boolean;
  /**
   * Configured uplink override in Mbps from admin settings. When omitted the
   * probe falls back to the AIOMUX_UPLINK_MBPS environment variable; 0/null
   * explicitly disables bandwidth accounting.
   */
  uplinkMbpsOverride?: number | null;
}

export const AIOMUX_OOM_COOLDOWN_MS = 10 * 60 * 1000;

let ffmpegCache: { at: number; available: boolean } | null = null;
let ffmpegRefreshInFlight = false;
const FFMPEG_CACHE_TTL_MS = 30_000;
const MIN_CPU_SAMPLE_WINDOW_MS = 250;
const PROBE_CACHE_TTL_MS = 500;
let defaultProbeCache: { at: number; probe: CapacityHardwareProbe } | null =
  null;

let lastCpuSample: {
  key: string;
  usageSeconds: number;
  at: number;
} | null = null;

/**
 * Short EWMA of CPU usage. A single probe delta can be noisy when requests
 * arrive close together (or include a burst); smoothing keeps the adaptive
 * admission decision stable while still reacting within a few samples.
 */
const CPU_USAGE_EWMA_ALPHA = 0.4;
let smoothedCpuUsage: { key: string; value: number } | null = null;

function readText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function parseNumber(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'max') return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function readNumber(filePath: string): number | null {
  return parseNumber(readText(filePath));
}

function parseKeyValue(text: string | null): Record<string, number> {
  const result: Record<string, number> = {};
  if (!text) return result;
  for (const line of text.split(/\r?\n/)) {
    const [key, raw] = line.trim().split(/\s+/);
    if (!key || raw === undefined) continue;
    const value = Number(raw);
    if (Number.isFinite(value)) result[key] = value;
  }
  return result;
}

function resolveCgroupRoot(options: CapacityProbeOptions): string {
  return options.cgroupRoot ?? '/sys/fs/cgroup';
}

function detectCgroupVersion(root: string): 'cgroup-v2' | 'cgroup-v1' | 'host' {
  if (
    existsSync(path.join(root, 'cgroup.controllers')) ||
    existsSync(path.join(root, 'cpu.max')) ||
    existsSync(path.join(root, 'memory.max'))
  ) {
    return 'cgroup-v2';
  }
  if (
    existsSync(path.join(root, 'memory', 'memory.limit_in_bytes')) ||
    existsSync(path.join(root, 'memory', 'memory.stat')) ||
    existsSync(path.join(root, 'cpu,cpuacct', 'cpu.cfs_quota_us')) ||
    existsSync(path.join(root, 'cpu,cpuacct', 'cpuacct.usage'))
  ) {
    return 'cgroup-v1';
  }
  return 'host';
}

function hostCpuCores(): number {
  const available =
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length;
  return Math.max(1, available || os.cpus().length || 1);
}

function cgroupCpuCores(
  root: string,
  version: 'cgroup-v2' | 'cgroup-v1'
): { cores: number; usageSeconds: number | null; sampleKey: string } {
  const host = hostCpuCores();
  if (version === 'cgroup-v2') {
    const [quotaRaw, periodRaw] = (readText(path.join(root, 'cpu.max')) ?? '')
      .trim()
      .split(/\s+/);
    const quota = parseNumber(quotaRaw);
    const period = parseNumber(periodRaw) ?? 100_000;
    const cores =
      quota !== null && quota > 0 && period > 0
        ? Math.min(host, quota / period)
        : host;
    const stat = parseKeyValue(readText(path.join(root, 'cpu.stat')));
    const usageMicros = stat.usage_usec;
    return {
      cores: Math.max(0.01, cores),
      usageSeconds:
        usageMicros !== undefined && usageMicros >= 0
          ? usageMicros / 1_000_000
          : null,
      sampleKey: `v2:${root}`,
    };
  }

  const base = path.join(root, 'cpu,cpuacct');
  const quota = readNumber(path.join(base, 'cpu.cfs_quota_us'));
  const period = readNumber(path.join(base, 'cpu.cfs_period_us')) ?? 100_000;
  const cores =
    quota !== null && quota > 0 && period > 0
      ? Math.min(host, quota / period)
      : host;
  const usageNanos = readNumber(path.join(base, 'cpuacct.usage'));
  return {
    cores: Math.max(0.01, cores),
    usageSeconds:
      usageNanos !== null && usageNanos >= 0 ? usageNanos / 1e9 : null,
    sampleKey: `v1:${root}`,
  };
}

function cpuUsageCores(
  sampleKey: string,
  usageSeconds: number | null,
  at: number,
  cores: number
): number {
  if (usageSeconds === null) {
    lastCpuSample = null;
    smoothedCpuUsage = null;
    return 0;
  }
  const previous = lastCpuSample;
  if (!previous || previous.key !== sampleKey) {
    lastCpuSample = { key: sampleKey, usageSeconds, at };
    smoothedCpuUsage = null;
    return 0;
  }
  const elapsedMs = at - previous.at;
  const usedSeconds = usageSeconds - previous.usageSeconds;
  if (elapsedMs < 0 || usedSeconds < 0) {
    lastCpuSample = { key: sampleKey, usageSeconds, at };
    return smoothedCpuUsage?.value ?? 0;
  }
  // Ignore burst calls within the minimum window without overwriting the
  // baseline sample, so rapid polls/presets never distort the EWMA.
  if (elapsedMs < MIN_CPU_SAMPLE_WINDOW_MS) {
    return smoothedCpuUsage?.value ?? 0;
  }
  lastCpuSample = { key: sampleKey, usageSeconds, at };
  const elapsedSeconds = elapsedMs / 1000;
  const raw = Math.min(cores, Math.max(0, usedSeconds / elapsedSeconds));
  if (!smoothedCpuUsage || smoothedCpuUsage.key !== sampleKey) {
    smoothedCpuUsage = { key: sampleKey, value: raw };
  } else {
    smoothedCpuUsage = {
      key: sampleKey,
      value:
        CPU_USAGE_EWMA_ALPHA * raw +
        (1 - CPU_USAGE_EWMA_ALPHA) * smoothedCpuUsage.value,
    };
  }
  return smoothedCpuUsage.value;
}

function readLinuxMemAvailable(): number | null {
  if (process.platform !== 'linux') return null;
  const raw = readText('/proc/meminfo');
  if (!raw) return null;
  const match = raw.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
  if (!match) return null;
  const kb = Number(match[1]);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : null;
}

function hostCpuUsageSeconds(): number | null {
  const cpus = os.cpus();
  if (!cpus || cpus.length === 0) return null;
  let busyMs = 0;
  for (const cpu of cpus) {
    busyMs +=
      cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq;
  }
  return busyMs / 1000;
}

function cgroupMemory(
  root: string,
  version: 'cgroup-v2' | 'cgroup-v1'
): {
  totalBytes: number;
  usedBytes: number;
  cacheBytes: number;
  oomKillCount: number | null;
} {
  const hostTotal = os.totalmem();
  if (version === 'cgroup-v2') {
    const limit = readNumber(path.join(root, 'memory.max'));
    const totalBytes =
      limit !== null && limit > 0 && limit < 1e15 ? limit : hostTotal;
    const current = readNumber(path.join(root, 'memory.current'));
    const stat = parseKeyValue(readText(path.join(root, 'memory.stat')));
    const cacheBytes =
      stat.inactive_file ?? stat.file ?? stat.total_inactive_file ?? 0;
    const events = parseKeyValue(readText(path.join(root, 'memory.events')));
    const oomKillCount =
      events.oom_kill !== undefined
        ? events.oom_kill
        : events.oom !== undefined
          ? events.oom
          : null;
    const fallbackFree = readLinuxMemAvailable() ?? os.freemem();
    return {
      totalBytes,
      usedBytes:
        current !== null && current >= 0
          ? current
          : Math.max(0, hostTotal - fallbackFree),
      cacheBytes: Math.max(0, cacheBytes),
      oomKillCount,
    };
  }

  const base = path.join(root, 'memory');
  const limit = readNumber(path.join(base, 'memory.limit_in_bytes'));
  const totalBytes =
    limit !== null && limit > 0 && limit < 1e15 ? limit : hostTotal;
  const usage = readNumber(path.join(base, 'memory.usage_in_bytes'));
  const stat = parseKeyValue(readText(path.join(base, 'memory.stat')));
  const cacheBytes =
    stat.total_inactive_file ??
    stat.inactive_file ??
    stat.total_cache ??
    stat.cache ??
    0;
  const oomControl = parseKeyValue(
    readText(path.join(base, 'memory.oom_control'))
  );
  const oomKillCount =
    oomControl.oom_kill !== undefined ? oomControl.oom_kill : null;
  return {
    totalBytes,
    usedBytes:
      usage !== null && usage >= 0
        ? usage
        : Math.max(0, hostTotal - os.freemem()),
    cacheBytes: Math.max(0, cacheBytes),
    oomKillCount,
  };
}

function hostMemory(): {
  totalBytes: number;
  usedBytes: number;
  cacheBytes: number;
  oomKillCount: number | null;
} {
  const totalBytes = os.totalmem();
  const free = os.freemem();
  const memAvailable = readLinuxMemAvailable();
  if (memAvailable !== null) {
    const reclaimable = Math.max(0, memAvailable - free);
    return {
      totalBytes,
      usedBytes: Math.max(0, totalBytes - free),
      cacheBytes: reclaimable,
      oomKillCount: null,
    };
  }
  return {
    totalBytes,
    usedBytes: Math.max(0, totalBytes - free),
    cacheBytes: 0,
    oomKillCount: null,
  };
}

function resolveCacheDir(options: CapacityProbeOptions): string {
  const env = options.env ?? process.env;
  return path.resolve(
    options.cacheDir ??
      env.MUX_HLS_CACHE_DIR ??
      path.join(process.cwd(), 'data', 'mux-hls-cache')
  );
}

function resolveStateFile(
  cacheDir: string,
  options: CapacityProbeOptions
): string {
  const env = options.env ?? process.env;
  return path.resolve(
    options.stateFile ??
      env.AIOMUX_OOM_STATE_FILE ??
      path.join(cacheDir, 'capacity-oom-state.json')
  );
}

function diskStats(cacheDir: string): {
  totalBytes: number;
  freeBytes: number;
} {
  const candidates = [
    cacheDir,
    process.cwd(),
    os.platform() === 'win32' ? (process.env.SystemDrive ?? 'C:\\') : '/',
  ];
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const sf = statfsSync(candidate);
      const blockSize = Number(sf.bsize);
      const totalBytes = blockSize * Number(sf.blocks);
      const freeBytes = blockSize * Number(sf.bavail);
      if (Number.isFinite(totalBytes) && Number.isFinite(freeBytes)) {
        return {
          totalBytes: Math.max(0, totalBytes),
          freeBytes: Math.max(0, freeBytes),
        };
      }
    } catch {
      // try the next existing ancestor/root
    }
  }
  return { totalBytes: 0, freeBytes: 0 };
}

function normalizeUplinkMbps(value: unknown): number | null {
  if (typeof value === 'string') {
    const raw = value.trim();
    if (!raw) return null;
    value = Number(raw);
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function parseUplinkMbps(env: NodeJS.ProcessEnv): number | null {
  return normalizeUplinkMbps(env.AIOMUX_UPLINK_MBPS);
}

function parseCooldownMs(env: NodeJS.ProcessEnv): number {
  const raw = env.AIOMUX_OOM_COOLDOWN_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return AIOMUX_OOM_COOLDOWN_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0
    ? value
    : AIOMUX_OOM_COOLDOWN_MS;
}

interface OomState {
  oomKillCount: number | null;
  lastOomAt: number | null;
}

function readOomState(filePath: string): OomState {
  const raw = readText(filePath);
  if (!raw) return { oomKillCount: null, lastOomAt: null };
  try {
    const parsed = JSON.parse(raw) as Partial<OomState>;
    return {
      oomKillCount:
        typeof parsed.oomKillCount === 'number' &&
        Number.isFinite(parsed.oomKillCount) &&
        parsed.oomKillCount >= 0
          ? parsed.oomKillCount
          : null,
      lastOomAt:
        typeof parsed.lastOomAt === 'number' &&
        Number.isFinite(parsed.lastOomAt) &&
        parsed.lastOomAt > 0
          ? parsed.lastOomAt
          : null,
    };
  } catch {
    return { oomKillCount: null, lastOomAt: null };
  }
}

function writeOomState(filePath: string, state: OomState): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(state), 'utf8');
  } catch {
    // Persistence is best-effort; never fail playback or the status endpoint.
  }
}

interface OomEvaluation {
  recentOom: boolean;
  status: 'available' | 'unavailable' | 'reset';
  oomKillCount: number | null;
  lastOomAt: number | null;
}

interface OomEvaluationResult extends OomEvaluation {
  changed: boolean;
}

/**
 * Compare the live cgroup kill counter with the lightweight persisted value.
 * A higher counter is a new OOM (even after a process restart where the state
 * file survived). A lower counter means the container/cgroup was recreated and
 * its counter reset, so the persisted timestamp is discarded instead of
 * pretending an OOM happened.
 */
export function evaluateOomCounter(
  counter: number | null,
  previous: OomState,
  now: number,
  cooldownMs: number
): OomEvaluationResult {
  const state: OomState = { ...previous };
  let status: OomEvaluation['status'] =
    counter === null ? 'unavailable' : 'available';
  let changed = false;

  if (counter !== null) {
    if (state.oomKillCount === null) {
      state.oomKillCount = counter;
      changed = true;
    } else if (counter > state.oomKillCount) {
      state.oomKillCount = counter;
      state.lastOomAt = now;
      changed = true;
    } else if (counter < state.oomKillCount) {
      state.oomKillCount = counter;
      state.lastOomAt = null;
      status = 'reset';
      changed = true;
    }
  }

  const recentOom =
    state.lastOomAt !== null &&
    now - state.lastOomAt >= 0 &&
    now - state.lastOomAt < cooldownMs;
  return {
    recentOom,
    status,
    oomKillCount: state.oomKillCount,
    lastOomAt: state.lastOomAt,
    changed,
  };
}

function evaluateAndPersistOom(
  counter: number | null,
  stateFile: string,
  now: number,
  cooldownMs: number
): OomEvaluation {
  const previous = readOomState(stateFile);
  const evaluation = evaluateOomCounter(counter, previous, now, cooldownMs);
  if (evaluation.changed) {
    writeOomState(stateFile, {
      oomKillCount: evaluation.oomKillCount,
      lastOomAt: evaluation.lastOomAt,
    });
  }
  return evaluation;
}

export function isFfmpegAvailableSync(
  now = Date.now(),
  options: { ffmpegAvailable?: boolean } = {}
): boolean {
  if (options.ffmpegAvailable !== undefined) return options.ffmpegAvailable;
  if (ffmpegCache) {
    if (now - ffmpegCache.at >= FFMPEG_CACHE_TTL_MS && !ffmpegRefreshInFlight) {
      ffmpegRefreshInFlight = true;
      execFile(
        'ffmpeg',
        ['-version'],
        { timeout: 2_000, windowsHide: true },
        (error) => {
          ffmpegRefreshInFlight = false;
          ffmpegCache = { at: Date.now(), available: !error };
        }
      );
    }
    return ffmpegCache.available;
  }
  let available = false;
  try {
    const result = spawnSync('ffmpeg', ['-version'], {
      stdio: 'ignore',
      timeout: 2_000,
      windowsHide: true,
    });
    available = result.status === 0 && !result.error;
  } catch {
    available = false;
  }
  ffmpegCache = { at: now, available };
  return available;
}

/** Reset cached probe state (CPU delta + ffmpeg check). Tests only. */
export function resetCapacityProbeState(): void {
  lastCpuSample = null;
  smoothedCpuUsage = null;
  ffmpegCache = null;
  ffmpegRefreshInFlight = false;
  defaultProbeCache = null;
}

function isDefaultProbeCall(options: CapacityProbeOptions): boolean {
  return (
    options.cgroupRoot === undefined &&
    options.cacheDir === undefined &&
    options.stateFile === undefined &&
    options.env === undefined &&
    options.now === undefined &&
    options.ffmpegAvailable === undefined
  );
}

/** Read hardware/container metrics synchronously (small cgroup files only). */
export function probeCapacityHardwareSync(
  options: CapacityProbeOptions = {}
): CapacityHardwareProbe {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const useDefaultCache = isDefaultProbeCall(options);
  if (
    useDefaultCache &&
    defaultProbeCache &&
    now - defaultProbeCache.at < PROBE_CACHE_TTL_MS &&
    defaultProbeCache.probe.bandwidthMbps ===
      (options.uplinkMbpsOverride !== undefined
        ? normalizeUplinkMbps(options.uplinkMbpsOverride)
        : parseUplinkMbps(env))
  ) {
    return defaultProbeCache.probe;
  }
  const root = resolveCgroupRoot(options);
  const version = detectCgroupVersion(root);
  const source: CapacityHardwareProbe['source'] = version;

  let cores = hostCpuCores();
  let cpuUsage = 0;
  let memory = hostMemory();
  if (version !== 'host') {
    const cpu = cgroupCpuCores(root, version);
    cores = cpu.cores;
    cpuUsage = cpuUsageCores(cpu.sampleKey, cpu.usageSeconds, now, cores);
    memory = cgroupMemory(root, version);
  } else {
    cpuUsage = cpuUsageCores('host:cpus', hostCpuUsageSeconds(), now, cores);
  }

  const baseline = process.memoryUsage().rss;
  const cacheDir = resolveCacheDir(options);
  const disk = diskStats(cacheDir);
  const cooldownMs = parseCooldownMs(env);
  const stateFile = resolveStateFile(cacheDir, options);
  const oom = evaluateAndPersistOom(
    memory.oomKillCount,
    stateFile,
    now,
    cooldownMs
  );
  const memoryAvailableBytes = Math.max(
    0,
    memory.totalBytes - Math.max(0, memory.usedBytes - memory.cacheBytes)
  );

  const result: CapacityHardwareProbe = {
    ts: now,
    source,
    cpuCores: cores,
    cpuUsageCores: cpuUsage,
    memoryTotalBytes: memory.totalBytes,
    memoryUsedBytes: memory.usedBytes,
    memoryCacheBytes: memory.cacheBytes,
    memoryAvailableBytes,
    memoryBaselineBytes: baseline,
    diskTotalBytes: disk.totalBytes,
    diskFreeBytes: disk.freeBytes,
    bandwidthMbps:
      options.uplinkMbpsOverride !== undefined
        ? normalizeUplinkMbps(options.uplinkMbpsOverride)
        : parseUplinkMbps(env),
    ffmpegAvailable: isFfmpegAvailableSync(now, {
      ...(options.ffmpegAvailable !== undefined
        ? { ffmpegAvailable: options.ffmpegAvailable }
        : {}),
    }),
    oomKillCount: oom.oomKillCount,
    recentOom: oom.recentOom,
    oomCounterStatus: oom.status,
    oomDetectedAt: oom.lastOomAt,
    oomCooldownMs: cooldownMs,
  };
  if (useDefaultCache) {
    defaultProbeCache = { at: now, probe: result };
  }
  return result;
}
