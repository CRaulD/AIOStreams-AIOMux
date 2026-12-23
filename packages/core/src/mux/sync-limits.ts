/**
 * Shared duration-gap limits between selection and playback auto-sync.
 *
 * A card must never be emitted with an A/V duration gap that playback
 * auto-sync will not even attempt to correct.
 */

/** Pairs with a confirmed duration gap above this are "suspicious" at playback. */
export const SUSPICIOUS_SYNC_GAP_S = 15;

/** Same formula used by selection guards and the HLS auto-sync trigger/cap. */
export function maxSyncGapSec(videoDurationSec: number): number {
  return Math.min(150, Math.max(90, Math.round(videoDurationSec * 0.015)));
}
