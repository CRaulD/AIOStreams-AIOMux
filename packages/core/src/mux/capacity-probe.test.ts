import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evaluateOomCounter,
  probeCapacityHardwareSync,
  resetCapacityProbeState,
} from './capacity-probe.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aiomux-capacity-probe-'));
  resetCapacityProbeState();
});

afterEach(() => {
  resetCapacityProbeState();
  rmSync(root, { recursive: true, force: true });
});

function writeCgroupV2(files: Record<string, string>): string {
  const cgroup = join(root, 'cgroup');
  mkdirSync(cgroup, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(cgroup, name), content, 'utf8');
  }
  return cgroup;
}

describe('capacity probe', () => {
  it('reads cgroup v2 limits, usage, cache, uplink and sanitized hardware fields', () => {
    const cgroupRoot = writeCgroupV2({
      'cgroup.controllers': 'cpu memory pids\n',
      'cpu.max': '150000 100000\n',
      'cpu.stat': 'usage_usec 1000000\n',
      'memory.max': String(2 * 1024 ** 3),
      'memory.current': String(700 * 1024 ** 2),
      'memory.stat': `inactive_file ${200 * 1024 ** 2}\nfile ${250 * 1024 ** 2}\n`,
      'memory.events': 'low 0\noom 0\noom_kill 0\n',
    });
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const probe = probeCapacityHardwareSync({
      cgroupRoot,
      cacheDir,
      stateFile: join(cacheDir, 'oom.json'),
      env: { AIOMUX_UPLINK_MBPS: '120' },
      now: 10_000,
      ffmpegAvailable: true,
    });
    assert.equal(probe.source, 'cgroup-v2');
    assert.equal(probe.cpuCores, 1.5);
    assert.equal(probe.memoryTotalBytes, 2 * 1024 ** 3);
    assert.equal(probe.memoryUsedBytes, 700 * 1024 ** 2);
    assert.equal(probe.memoryCacheBytes, 200 * 1024 ** 2);
    assert.equal(probe.memoryAvailableBytes, 2 * 1024 ** 3 - 500 * 1024 ** 2);
    assert.equal(probe.bandwidthMbps, 120);
    assert.equal(probe.oomKillCount, 0);
    assert.equal(probe.recentOom, false);
    assert.equal(probe.oomCounterStatus, 'available');
    assert.equal(probe.ffmpegAvailable, true);
    assert.ok(probe.diskTotalBytes > 0);
    assert.ok(probe.diskFreeBytes > 0);
  });

  it('applies a settings uplink override and lets 0 disable the env uplink', () => {
    const cgroupRoot = writeCgroupV2({
      'cgroup.controllers': 'cpu memory pids\n',
      'cpu.max': '150000 100000\n',
      'cpu.stat': 'usage_usec 1000000\n',
      'memory.max': String(2 * 1024 ** 3),
      'memory.current': String(700 * 1024 ** 2),
      'memory.stat': `inactive_file ${200 * 1024 ** 2}\nfile ${250 * 1024 ** 2}\n`,
      'memory.events': 'low 0\noom 0\noom_kill 0\n',
    });
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const base = {
      cgroupRoot,
      cacheDir,
      stateFile: join(cacheDir, 'oom.json'),
      env: { AIOMUX_UPLINK_MBPS: '120' },
      now: 10_000,
      ffmpegAvailable: true,
    };
    const configured = probeCapacityHardwareSync({
      ...base,
      uplinkMbpsOverride: 500,
    });
    assert.equal(configured.bandwidthMbps, 500);
    const disabled = probeCapacityHardwareSync({
      ...base,
      uplinkMbpsOverride: 0,
    });
    assert.equal(disabled.bandwidthMbps, null);
  });

  it('reads cgroup v1 paths like the reference VM and tracks CPU usage deltas', () => {
    const cgroup = join(root, 'cgroup');
    const mem = join(cgroup, 'memory');
    const cpu = join(cgroup, 'cpu,cpuacct');
    mkdirSync(mem, { recursive: true });
    mkdirSync(cpu, { recursive: true });
    writeFileSync(join(mem, 'memory.limit_in_bytes'), String(4 * 1024 ** 3));
    writeFileSync(join(mem, 'memory.usage_in_bytes'), String(1 * 1024 ** 3));
    writeFileSync(
      join(mem, 'memory.stat'),
      `total_inactive_file ${300 * 1024 ** 2}\n`
    );
    writeFileSync(
      join(mem, 'memory.oom_control'),
      'oom_kill_disable 0\nunder_oom 0\noom_kill 0\n'
    );
    writeFileSync(join(cpu, 'cpu.cfs_quota_us'), '200000\n');
    writeFileSync(join(cpu, 'cpu.cfs_period_us'), '100000\n');
    writeFileSync(join(cpu, 'cpuacct.usage'), '1000000000\n');
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const options = {
      cgroupRoot: cgroup,
      cacheDir,
      stateFile: join(cacheDir, 'oom.json'),
      env: {},
      ffmpegAvailable: true,
    };
    const first = probeCapacityHardwareSync({ ...options, now: 20_000 });
    assert.equal(first.source, 'cgroup-v1');
    assert.equal(first.cpuCores, 2);
    assert.equal(first.memoryTotalBytes, 4 * 1024 ** 3);
    assert.equal(first.memoryCacheBytes, 300 * 1024 ** 2);
    assert.equal(first.bandwidthMbps, null);

    // 0.5 CPU-seconds over 1s wall time = 0.5 cores.
    writeFileSync(join(cpu, 'cpuacct.usage'), '1500000000\n');
    const second = probeCapacityHardwareSync({ ...options, now: 21_000 });
    assert.ok(Math.abs(second.cpuUsageCores - 0.5) < 1e-9);

    // The next sample is smoothed with a short EWMA (alpha 0.4):
    // raw 1.0 core -> 0.4 * 1.0 + 0.6 * 0.5 = 0.7.
    writeFileSync(join(cpu, 'cpuacct.usage'), '2500000000\n');
    const third = probeCapacityHardwareSync({ ...options, now: 22_000 });
    assert.ok(Math.abs(third.cpuUsageCores - 0.7) < 1e-9);

    // A quiet sample damps the average instead of jumping to zero: raw 0 ->
    // 0.4 * 0 + 0.6 * 0.7 = 0.42.
    const fourth = probeCapacityHardwareSync({ ...options, now: 23_000 });
    assert.ok(Math.abs(fourth.cpuUsageCores - 0.42) < 1e-9);
  });

  it('detects a new OOM counter, persists it, and clears it after a container reset', () => {
    const cgroupRoot = writeCgroupV2({
      'cgroup.controllers': 'cpu memory\n',
      'cpu.max': '200000 100000\n',
      'memory.max': String(2 * 1024 ** 3),
      'memory.current': String(500 * 1024 ** 2),
      'memory.events': 'oom_kill 0\n',
    });
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const options = {
      cgroupRoot,
      cacheDir,
      stateFile: join(cacheDir, 'oom.json'),
      env: {},
      ffmpegAvailable: true,
    };
    const first = probeCapacityHardwareSync({ ...options, now: 100_000 });
    assert.equal(first.oomKillCount, 0);
    assert.equal(first.recentOom, false);

    writeFileSync(join(cgroupRoot, 'memory.events'), 'oom_kill 1\n');
    const second = probeCapacityHardwareSync({ ...options, now: 110_000 });
    assert.equal(second.oomKillCount, 1);
    assert.equal(second.recentOom, true);
    assert.equal(second.oomDetectedAt, 110_000);

    const stillRecent = probeCapacityHardwareSync({ ...options, now: 120_000 });
    assert.equal(stillRecent.recentOom, true);
    assert.equal(stillRecent.oomDetectedAt, 110_000);

    const cooled = probeCapacityHardwareSync({
      ...options,
      now: 110_000 + 11 * 60 * 1000,
    });
    assert.equal(cooled.recentOom, false);

    // A recreated container/cgroup starts its counter at zero again.
    writeFileSync(join(cgroupRoot, 'memory.events'), 'oom_kill 0\n');
    const reset = probeCapacityHardwareSync({
      ...options,
      now: 130_000,
    });
    assert.equal(reset.oomCounterStatus, 'reset');
    assert.equal(reset.recentOom, false);
    assert.equal(reset.oomDetectedAt, null);
  });

  it('evaluates OOM transitions through the pure helper', () => {
    const initial = evaluateOomCounter(
      2,
      { oomKillCount: null, lastOomAt: null },
      1000,
      600_000
    );
    assert.equal(initial.changed, true);
    assert.equal(initial.recentOom, false);
    assert.equal(initial.oomKillCount, 2);

    const detected = evaluateOomCounter(
      3,
      { oomKillCount: 2, lastOomAt: null },
      2000,
      600_000
    );
    assert.equal(detected.recentOom, true);
    assert.equal(detected.lastOomAt, 2000);
    assert.equal(detected.status, 'available');

    const reset = evaluateOomCounter(
      0,
      { oomKillCount: 3, lastOomAt: 2000 },
      3000,
      600_000
    );
    assert.equal(reset.status, 'reset');
    assert.equal(reset.recentOom, false);
    assert.equal(reset.lastOomAt, null);
  });

  it('reports host fallback when no cgroup exists and marks OOM unavailable', () => {
    const cacheDir = join(root, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    const probe = probeCapacityHardwareSync({
      cgroupRoot: join(root, 'missing'),
      cacheDir,
      stateFile: join(cacheDir, 'oom.json'),
      env: {},
      now: 1_000,
      ffmpegAvailable: false,
    });
    assert.equal(probe.source, 'host');
    assert.ok(probe.cpuCores >= 1);
    assert.ok(probe.memoryTotalBytes > 0);
    assert.equal(probe.oomCounterStatus, 'unavailable');
    assert.equal(probe.recentOom, false);
    assert.equal(probe.ffmpegAvailable, false);
  });
});
