import { Router, Request, Response, NextFunction } from 'express';
import {
  aiomuxCapacityEnabled,
  capacityGuard,
  type AiomuxCapacitySnapshot,
} from '@aiostreams/core';
import { createResponse } from '../../utils/responses.js';

const router: Router = Router();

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
