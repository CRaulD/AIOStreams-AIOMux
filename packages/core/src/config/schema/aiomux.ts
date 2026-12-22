import { z } from 'zod';
import type { RuntimeConfigSection } from '../types.js';

/** Accepts booleans (DB) and 1/0/true/false (environment). */
const booleanFlag = z
  .union([z.boolean(), z.number(), z.string()])
  .transform((value, ctx) => {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (value === 1) return true;
      if (value === 0) return false;
    }
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
      if (['0', 'false', 'no', 'off', ''].includes(lower)) return false;
    }
    ctx.addIssue({
      code: 'custom',
      message: `Expected a boolean (true/false or 1/0), got ${JSON.stringify(value)}.`,
    });
    return z.NEVER;
  });

/** Reserve percentage 0..60, accepting a number or a numeric string. */
const reservePercent = z
  .union([z.number(), z.string()])
  .transform((value, ctx) => {
    const n = typeof value === 'string' ? Number(value.trim()) : value;
    if (!Number.isFinite(n) || n < 0 || n > 60) {
      ctx.addIssue({
        code: 'custom',
        message: `Reserve percent must be between 0 and 60, got ${JSON.stringify(value)}.`,
      });
      return z.NEVER;
    }
    return n;
  });

/** Optional playback count cap: whole number, 0 disables the cap (max 64). */
const maxPlaybacks = z
  .union([z.number(), z.string()])
  .transform((value, ctx) => {
    const n = typeof value === 'string' ? Number(value.trim()) : value;
    if (!Number.isInteger(n) || n < 0 || n > 64) {
      ctx.addIssue({
        code: 'custom',
        message: `Max simultaneous playbacks must be a whole number from 0 to 64, got ${JSON.stringify(value)}.`,
      });
      return z.NEVER;
    }
    return n;
  });

/** Uplink in Mbps: 0 disables bandwidth checks; positive finite values enable them. */
const uplinkMbps = z
  .union([z.number(), z.string()])
  .transform((value, ctx) => {
    const n = typeof value === 'string' ? Number(value.trim()) : value;
    if (!Number.isFinite(n) || n < 0 || n > 100_000) {
      ctx.addIssue({
        code: 'custom',
        message: `Uplink bandwidth must be between 0 and 100000 Mbps, got ${JSON.stringify(value)}.`,
      });
      return z.NEVER;
    }
    return n;
  });

export const aiomuxSchema = {
  guardEnabled: {
    schema: booleanFlag,
    default: false,
    label: 'Enable capacity guard',
    description:
      'Admits or holds new AIOMux playbacks and preset selections based on live server headroom. The guard only blocks when projected CPU, memory, disk or configured bandwidth reaches the reserve threshold; running plays are never interrupted.',
    env: 'AIOMUX_GUARD_ENABLED',
    requiresRestart: false,
    secret: false,
    ui: { kind: 'boolean' as const },
  },
  reservePercent: {
    schema: reservePercent,
    default: 25,
    label: 'Reserve percent',
    description:
      'Headroom kept free for the OS and AIOStreams. New playbacks are held once projected load reaches `100% − reserve` of a resource (25% keeps the admission target at 75%). During an OOM cooldown the reserve is tightened automatically.',
    env: 'AIOMUX_CAPACITY_RESERVE_PERCENT',
    requiresRestart: false,
    secret: false,
    ui: { kind: 'number' as const, min: 0, max: 60, step: 1 },
  },
  maxPlaybacks: {
    schema: maxPlaybacks,
    default: 0,
    label: 'Max simultaneous playbacks',
    description:
      'Optional hard cap on concurrent AIOMux playbacks, on top of the live headroom checks. `0` disables the extra cap; the guard then relies only on measured/projected resource usage.',
    env: 'AIOMUX_GUARD_MAX_PLAYBACKS',
    requiresRestart: false,
    secret: false,
    ui: { kind: 'number' as const, min: 0, max: 64, step: 1 },
  },
  uplinkMbps: {
    schema: uplinkMbps,
    default: 0,
    label: 'Uplink bandwidth (Mbps)',
    description:
      'Server upload bandwidth in Mbps used by capacity estimates and the bandwidth guard check. `0` leaves bandwidth unconfigured (network ignored, which is optimistic for 4K). When set, the environment variable AIOMUX_UPLINK_MBPS overrides this value.',
    env: 'AIOMUX_UPLINK_MBPS',
    requiresRestart: false,
    secret: false,
    ui: { kind: 'number' as const, min: 0, max: 100000, step: 1 },
  },
} as const satisfies RuntimeConfigSection;
