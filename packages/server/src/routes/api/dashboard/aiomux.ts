import { Router } from 'express';
import {
  deleteSyncOffsetEntry,
  getProbeCircuitSnapshot,
  getRecentMuxDiagnostics,
  isValidSyncOffsetKey,
  listSyncOffsetEntries,
  muxHlsCacheDir,
  resetProbeCircuits,
} from '@aiostreams/core';
import { createResponse } from '../../../utils/responses.js';
import { listActiveHlsFollowSessions } from '../../mux.js';

const router: Router = Router();

// GET /dashboard/aiomux — sanitized snapshot of live HLS sessions, circuits, sync cache and recent selections.
router.get('/', async (_req, res, next) => {
  try {
    const syncOffsets = await listSyncOffsetEntries(muxHlsCacheDir());
    res.status(200).json(
      createResponse({
        success: true,
        data: {
          sessions: listActiveHlsFollowSessions(),
          circuits: getProbeCircuitSnapshot(),
          syncOffsets,
          recentSelections: getRecentMuxDiagnostics(),
        },
      })
    );
  } catch (err) {
    next(err);
  }
});

// POST /dashboard/aiomux/circuits/reset — clear one origin's tripped circuits or all circuits.
router.post('/circuits/reset', (req, res) => {
  const body = (req.body ?? {}) as { origin?: unknown };
  const origin =
    typeof body.origin === 'string' && body.origin.trim().length > 0
      ? body.origin.trim().slice(0, 255)
      : undefined;
  const cleared = resetProbeCircuits(origin);
  res
    .status(200)
    .json(createResponse({ success: true, data: { cleared } }));
});

// DELETE /dashboard/aiomux/sync-offsets/:key — remove one cached sync-offset entry so next play re-syncs.
router.delete('/sync-offsets/:key', async (req, res, next) => {
  try {
    const key = typeof req.params.key === 'string' ? req.params.key : '';
    if (!isValidSyncOffsetKey(key)) {
      res.status(400).json(
        createResponse({
          success: false,
          error: {
            code: 'INVALID_KEY',
            message: 'Invalid sync offset key',
          },
        })
      );
      return;
    }
    const deleted = await deleteSyncOffsetEntry(key, muxHlsCacheDir());
    if (!deleted) {
      res.status(404).json(
        createResponse({
          success: false,
          error: {
            code: 'NOT_FOUND',
            message: 'Sync offset entry not found',
          },
        })
      );
      return;
    }
    res
      .status(200)
      .json(createResponse({ success: true, data: { deleted: true } }));
  } catch (err) {
    next(err);
  }
});

export default router;
