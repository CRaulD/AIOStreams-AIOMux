import { Router, Request, Response, NextFunction } from 'express';
import {
  aiomuxCapacityEnabled,
  capacityGuard,
  type AiomuxCapacitySnapshot,
} from '@aiostreams/core';
import { createResponse } from '../../utils/responses.js';

const router: Router = Router();

const CAPACITY_RATE_WINDOW_MS = 60_000;
const CAPACITY_RATE_MAX = 120;
const CAPACITY_RATE_MAX_KEYS = 4_096;
const capacityRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkCapacityRateLimit(req: Request, res: Response): boolean {
  const now = Date.now();
  const key = req.requestIp || req.userIp || req.ip || 'unknown';
  let bucket = capacityRateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    if (capacityRateBuckets.size >= CAPACITY_RATE_MAX_KEYS) {
      for (const [k, b] of capacityRateBuckets) {
        if (now >= b.resetAt) capacityRateBuckets.delete(k);
      }
      if (capacityRateBuckets.size >= CAPACITY_RATE_MAX_KEYS) {
        const oldest = capacityRateBuckets.keys().next().value;
        if (oldest !== undefined) capacityRateBuckets.delete(oldest);
      }
    }
    bucket = { count: 0, resetAt: now + CAPACITY_RATE_WINDOW_MS };
    capacityRateBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > CAPACITY_RATE_MAX) {
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res
      .status(429)
      .set('retry-after', String(retryAfterSec))
      .json(
        createResponse({
          success: false,
          error: { code: 'RATE_LIMITED', message: 'Too many requests' },
        })
      );
    return false;
  }
  return true;
}

/**
 * Sanitized AIOMux capacity snapshot. Only mounted while
 * AIOMUX_CAPACITY_ENABLED=1; otherwise it is indistinguishable from a missing
 * route. The payload has no paths, URLs, tokens or raw probe data.
 */
router.get('/capacity', (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!aiomuxCapacityEnabled()) {
      res.status(404).json(
        createResponse({
          success: false,
          error: { code: 'NOT_FOUND', message: 'Not found' },
        })
      );
      return;
    }
    if (!checkCapacityRateLimit(req, res)) return;
    res
      .status(200)
      .set('cache-control', 'no-store')
      .json(
        createResponse<AiomuxCapacitySnapshot>({
          success: true,
          data: capacityGuard.snapshot(),
        })
      );
  } catch (error) {
    next(error);
  }
});

export default router;
