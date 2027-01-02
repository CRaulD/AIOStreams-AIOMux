import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getAiomuxMaxUsers,
  isAiomuxOneConfigPerAccount,
  muxAudioPrewarmEnabled,
  muxLazyProbeEnabled,
  muxListingProbeConcurrency,
  muxProbeConcurrency,
  muxSkipOpenOnCachedMediaInfo,
  streamMergeBestOfBothEnabled,
} from './env.js';

describe('AIOMux signup limit env helpers', () => {
  it('parses AIOMUX_MAX_USERS strictly as a positive integer', () => {
    assert.equal(getAiomuxMaxUsers({}), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: '0' }), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: '-5' }), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: 'abc' }), null);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: '300' }), 300);
    assert.equal(getAiomuxMaxUsers({ AIOMUX_MAX_USERS: ' 300 ' }), 300);
  });

  it('parses AIOMUX_ONE_CONFIG_PER_ACCOUNT boolean flag', () => {
    assert.equal(isAiomuxOneConfigPerAccount({}), false);
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: '0' }),
      false
    );
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: '1' }),
      true
    );
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: 'true' }),
      true
    );
    assert.equal(
      isAiomuxOneConfigPerAccount({ AIOMUX_ONE_CONFIG_PER_ACCOUNT: ' TRUE ' }),
      true
    );
  });

  it('clamps AIOMUX_PROBE_CONCURRENCY to [1, 3] with default 1', () => {
    assert.equal(muxProbeConcurrency({}), 1);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: '0' }), 1);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: '-2' }), 1);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: '1' }), 1);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: '2' }), 2);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: '3' }), 3);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: '9' }), 3);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: 'abc' }), 1);
    assert.equal(muxProbeConcurrency({ AIOMUX_PROBE_CONCURRENCY: '1.5' }), 1);
  });

  it('clamps AIOMUX_LISTING_PROBE_CONCURRENCY to [1, 3] with default 2', () => {
    assert.equal(muxListingProbeConcurrency({}), 2);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: '' }), 2);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: '0' }), 1);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: '-2' }), 1);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: '1' }), 1);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: ' 2 ' }), 2);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: '3' }), 3);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: '9' }), 3);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: 'abc' }), 2);
    assert.equal(muxListingProbeConcurrency({ AIOMUX_LISTING_PROBE_CONCURRENCY: '1.5' }), 2);
  });

  it('parses AIOMUX_AUDIO_PREWARM defaulting to false', () => {
    assert.equal(muxAudioPrewarmEnabled({}), false);
    assert.equal(muxAudioPrewarmEnabled({ AIOMUX_AUDIO_PREWARM: '0' }), false);
    assert.equal(muxAudioPrewarmEnabled({ AIOMUX_AUDIO_PREWARM: 'false' }), false);
    assert.equal(muxAudioPrewarmEnabled({ AIOMUX_AUDIO_PREWARM: '1' }), true);
    assert.equal(muxAudioPrewarmEnabled({ AIOMUX_AUDIO_PREWARM: 'true' }), true);
    assert.equal(muxAudioPrewarmEnabled({ AIOMUX_AUDIO_PREWARM: ' TRUE ' }), true);
  });

  it('parses AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO defaulting to true', () => {
    assert.equal(muxSkipOpenOnCachedMediaInfo({}), true);
    assert.equal(
      muxSkipOpenOnCachedMediaInfo({
        AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO: '1',
      }),
      true
    );
    assert.equal(
      muxSkipOpenOnCachedMediaInfo({
        AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO: '0',
      }),
      false
    );
    assert.equal(
      muxSkipOpenOnCachedMediaInfo({
        AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO: 'false',
      }),
      false
    );
    assert.equal(
      muxSkipOpenOnCachedMediaInfo({
        AIOMUX_SKIP_OPEN_ON_CACHED_MEDIA_INFO: ' FALSE ',
      }),
      false
    );
  });

  it('parses AIOMUX_LAZY_PROBE defaulting to false', () => {
    assert.equal(muxLazyProbeEnabled({}), false);
    assert.equal(muxLazyProbeEnabled({ AIOMUX_LAZY_PROBE: '0' }), false);
    assert.equal(muxLazyProbeEnabled({ AIOMUX_LAZY_PROBE: '1' }), true);
    assert.equal(muxLazyProbeEnabled({ AIOMUX_LAZY_PROBE: 'true' }), true);
    assert.equal(muxLazyProbeEnabled({ AIOMUX_LAZY_PROBE: ' TRUE ' }), true);
  });

  it('parses STREAM_MERGE_BEST_OF_BOTH defaulting to true with 0/false opt-out', () => {
    assert.equal(streamMergeBestOfBothEnabled({}), true);
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: '' }),
      true
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: '   ' }),
      true
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: '1' }),
      true
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: 'true' }),
      true
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: ' TRUE ' }),
      true
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: '0' }),
      false
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: ' 0 ' }),
      false
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: 'false' }),
      false
    );
    assert.equal(
      streamMergeBestOfBothEnabled({ STREAM_MERGE_BEST_OF_BOTH: ' FALSE ' }),
      false
    );
  });
});
