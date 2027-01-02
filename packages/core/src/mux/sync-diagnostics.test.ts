import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendStderrTail,
  classifySyncStderr,
  isSyncProcessError,
  isSyncTimeoutError,
  prepareSyncDiagnostics,
  recordSyncProcessFailure,
  sanitizeStderrTail,
  SYNC_STDERR_TAIL_MAX_CHARS,
  syncDiagnosticsLogFields,
  syncProcessError,
  type SyncCallDiagnostics,
} from './sync-diagnostics.js';

describe('sync diagnostics helpers', () => {
  it('prepares a caller-tagged sink and resets per-call fields', () => {
    assert.equal(prepareSyncDiagnostics(undefined, 9_000), undefined);

    const injected: SyncCallDiagnostics = {
      caller: 'inject',
      probeMs: 123,
      extractMs: 456,
      dspMs: 789,
      centersPlanned: 2,
      centersAttempted: 1,
      perWindowTimeoutMs: 7_000,
      windowsSucceeded: 3,
      windowsTimedOut: 1,
      bestClusterSize: 2,
      bestClusterSpreadSec: 0.01,
      bestClusterScore: 0.5,
      stderrClass: 'http_4xx',
      stderrTail: 'stale tail',
      bytesRead: 42,
      lateCheckTimedOut: true,
    };
    prepareSyncDiagnostics(injected, 9_000);
    assert.deepEqual(injected, {
      caller: 'inject',
      timeoutMs: 9_000,
      elapsedMs: 0,
    });

    const direct: SyncCallDiagnostics = {};
    prepareSyncDiagnostics(direct, 1_500);
    assert.equal(direct.caller, 'direct');
    assert.equal(direct.timeoutMs, 1_500);
    assert.equal(direct.elapsedMs, 0);
  });

  it('projects only populated fields for structured logs', () => {
    assert.deepEqual(syncDiagnosticsLogFields(undefined), {});
    const fields = syncDiagnosticsLogFields({
      caller: 'hls-av',
      timeoutMs: 8_000,
      elapsedMs: 0,
      windowsSucceeded: 0,
      bestClusterSize: null,
      stderrTail: '',
      lateCheckTimedOut: true,
      dspMs: undefined,
    });
    assert.deepEqual(fields, {
      caller: 'hls-av',
      timeoutMs: 8_000,
      elapsedMs: 0,
      windowsSucceeded: 0,
      bestClusterSize: null,
      stderrTail: '',
      lateCheckTimedOut: true,
    });
  });

  it('sanitizes stderr tails without leaking URLs, secrets or control bytes', () => {
    const sanitized = sanitizeStderrTail(
      'fetch https://user:pass@cdn.example/file?token=abc&sig=def failed\r\n' +
        '\u0007token=inline-secret\u001b[0m password="hunter 2" bearer abcdef123456\n' +
        'Authorization: Bearer topsecret\n[next]'
    );
    assert.equal(
      sanitized,
      'fetch <url> failed token=<redacted> password=<redacted> bearer <redacted> Authorization=<redacted> [next]'
    );
    assert.ok(!sanitized.includes('cdn.example'));
    assert.ok(!sanitized.includes('inline-secret'));
    assert.ok(!sanitized.includes('hunter 2'));
    assert.ok(!sanitized.includes('abcdef123456'));
    assert.ok(!sanitized.includes('topsecret'));

    const long = sanitizeStderrTail('x'.repeat(100) + 'y'.repeat(500));
    assert.equal(long.length, SYNC_STDERR_TAIL_MAX_CHARS);
    assert.equal(long, 'y'.repeat(SYNC_STDERR_TAIL_MAX_CHARS));
  });

  it('keeps the raw stderr tail bounded while appending chunks', () => {
    let tail = '';
    tail = appendStderrTail(tail, Buffer.from('a'.repeat(3_000)));
    tail = appendStderrTail(tail, Buffer.from('b'.repeat(3_000)));
    assert.equal(tail.length, 4_096);
    assert.equal(tail, 'a'.repeat(1_096) + 'b'.repeat(3_000));
  });

  it('classifies common ffmpeg/HTTP failures', () => {
    assert.equal(classifySyncStderr('Server returned 403 Forbidden'), 'http_4xx');
    assert.equal(
      classifySyncStderr('HTTP error 404 Not Found'),
      'http_4xx'
    );
    assert.equal(
      classifySyncStderr('Server returned 503 Service Unavailable'),
      'http_5xx'
    );
    assert.equal(classifySyncStderr('Connection timed out'), 'timeout');
    assert.equal(
      classifySyncStderr('Invalid data found when processing input'),
      'eof'
    );
    assert.equal(classifySyncStderr('Unexpected End of file'), 'eof');
    assert.equal(classifySyncStderr('something odd happened'), 'other');
    assert.equal(
      classifySyncStderr('Server returned 403 Forbidden', 'timeout'),
      'timeout'
    );
    assert.equal(classifySyncStderr('', 'aborted'), 'aborted');
    assert.equal(classifySyncStderr('', 'output_limit'), 'output_limit');
    assert.equal(classifySyncStderr('', 'eof'), 'eof');
  });

  it('records sanitized process failures into a diagnostics sink', () => {
    const error = syncProcessError(
      'av-sync ffmpeg exited 1 (17 bytes)',
      'https://host/path?token=secret Server returned 403 Forbidden',
      17
    );
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'av-sync ffmpeg exited 1 (17 bytes)');
    assert.equal(error.name, 'SyncProcessError');
    assert.equal(error.stderrClass, 'http_4xx');
    assert.equal(error.bytesRead, 17);
    assert.ok(!error.stderrTail.includes('secret'));
    assert.equal(isSyncProcessError(error), true);
    assert.equal(isSyncProcessError(new Error('plain')), false);

    const diagnostics: SyncCallDiagnostics = {};
    recordSyncProcessFailure(diagnostics, error);
    assert.equal(diagnostics.stderrClass, 'http_4xx');
    assert.equal(diagnostics.stderrTail, error.stderrTail);
    assert.equal(diagnostics.bytesRead, 17);
    recordSyncProcessFailure(diagnostics, new Error('plain'));
    assert.equal(diagnostics.bytesRead, 17, 'plain errors do not overwrite sink');
    recordSyncProcessFailure(
      diagnostics,
      syncProcessError('av-sync aborted', '', 5, 'aborted')
    );
    assert.equal(
      diagnostics.stderrClass,
      'http_4xx',
      'a sibling abort must not hide the root failure'
    );
    assert.equal(diagnostics.bytesRead, 17);
    recordSyncProcessFailure(
      diagnostics,
      syncProcessError('av-sync timeout', 'Connection timed out', 0, 'timeout')
    );
    assert.equal(
      diagnostics.stderrClass,
      'http_4xx',
      'a later timeout must not overwrite the first non-abort failure'
    );
    assert.equal(diagnostics.stderrTail, error.stderrTail);
    assert.equal(diagnostics.bytesRead, 17);
    recordSyncProcessFailure(undefined, error);

    const abortedOnly: SyncCallDiagnostics = {};
    recordSyncProcessFailure(
      abortedOnly,
      syncProcessError('av-sync aborted', '', 5, 'aborted')
    );
    assert.equal(abortedOnly.stderrClass, 'aborted');
    assert.equal(abortedOnly.bytesRead, 5);
  });

  it('recognizes timeout errors by class or message', () => {
    assert.equal(
      isSyncTimeoutError(syncProcessError('av-sync ffmpeg timeout', '', 0, 'timeout')),
      true
    );
    assert.equal(isSyncTimeoutError(new Error('dub-sync ffmpeg timeout')), true);
    assert.equal(
      isSyncTimeoutError(syncProcessError('dub-sync aborted', '', 0, 'aborted')),
      false
    );
    assert.equal(isSyncTimeoutError(null), false);
  });
});
