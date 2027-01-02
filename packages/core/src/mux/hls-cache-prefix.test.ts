import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import type { FileReader } from '../media-info/loopback.js';
import { cachedRangeReader } from './hls-session.js';

describe('cachedRangeReader head prefix reuse', () => {
  it('retains the 12 MiB start=0 head prefix even on oversized reads and upgrades prefix hits', async () => {
    const KB = 1024;
    const MB = 1024 * KB;
    const size = 20 * MB;
    const data = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) data.writeUInt32BE(i, i);

    const makeMockReader = () => {
      let openCalls = 0;
      const reader: FileReader = {
        size,
        open: async (start, end, signal) => {
          openCalls++;
          return Readable.from(
            (async function* () {
              for (let pos = start; pos < end; pos += 64 * KB) {
                if (signal.aborted) return;
                yield data.subarray(pos, Math.min(end, pos + 64 * KB));
              }
            })()
          );
        },
      };
      return { reader, getOpenCalls: () => openCalls };
    };

    const readPrefixAndAbort = async (
      reader: FileReader,
      start: number,
      end: number,
      limitBytes: number
    ): Promise<Buffer> => {
      const ac = new AbortController();
      const stream = await reader.open(start, end, ac.signal);
      const chunks: Buffer[] = [];
      let read = 0;
      for await (const chunk of stream) {
        const buf = Buffer.from(chunk);
        const take = Math.min(buf.length, limitBytes - read);
        chunks.push(buf.subarray(0, take));
        read += take;
        if (read >= limitBytes) {
          ac.abort();
          stream.destroy();
          break;
        }
      }
      return Buffer.concat(chunks, read);
    };

    // 1) Oversized 15 MiB read from start=0 retains the first 12 MiB; second 7 MiB read hits RAM cleanly.
    const mock1 = makeMockReader();
    const cached1 = cachedRangeReader(mock1.reader);
    const first = await readPrefixAndAbort(cached1, 0, size, 15 * MB);
    assert.equal(first.length, 15 * MB);
    assert.equal(mock1.getOpenCalls(), 1);

    const second = await readPrefixAndAbort(cached1, 0, size, 7 * MB);
    assert.equal(mock1.getOpenCalls(), 1, 'second head read must reuse cached 12 MiB prefix without opening upstream');
    assert.ok(second.equals(data.subarray(0, 7 * MB)));

    // 2) Prefix-hit upgrade: 128 KiB head read followed by 512 KiB open-ended read upgrades start=0 to 512 KiB.
    const mock2 = makeMockReader();
    const cached2 = cachedRangeReader(mock2.reader);
    await readPrefixAndAbort(cached2, 0, 128 * KB, 128 * KB);
    assert.equal(mock2.getOpenCalls(), 1);

    const upgraded = await readPrefixAndAbort(cached2, 0, size, 512 * KB);
    assert.equal(mock2.getOpenCalls(), 2);
    assert.ok(upgraded.equals(data.subarray(0, 512 * KB)));

    const fullHit = await readPrefixAndAbort(cached2, 0, 512 * KB, 512 * KB);
    assert.equal(mock2.getOpenCalls(), 2, 'subsequent 512 KiB read must be a full RAM hit');
    assert.ok(fullHit.equals(data.subarray(0, 512 * KB)));
  });

  it('extends the cached start=0 prefix when the next read starts exactly at the cached end', async () => {
    const KB = 1024;
    const MB = 1024 * KB;
    const size = 20 * MB;
    const data = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) data.writeUInt32BE(i, i);

    let openCalls = 0;
    const reader: FileReader = {
      size,
      open: async (start, end, signal) => {
        openCalls++;
        return Readable.from(
          (async function* () {
            for (let pos = start; pos < end; pos += 64 * KB) {
              if (signal.aborted) return;
              yield data.subarray(pos, Math.min(end, pos + 64 * KB));
            }
          })()
        );
      },
    };
    const cached = cachedRangeReader(reader);

    const readExact = async (start: number, end: number): Promise<Buffer> => {
      const stream = await cached.open(start, end, new AbortController().signal);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    };

    // Prime prefix [0, 128KB)
    const first = await readExact(0, 128 * KB);
    assert.ok(first.equals(data.subarray(0, 128 * KB)));
    assert.equal(openCalls, 1);

    // Read starts exactly at end of stored prefix -> should extend prefix to [0, 512KB)
    const second = await readExact(128 * KB, 512 * KB);
    assert.ok(second.equals(data.subarray(128 * KB, 512 * KB)));
    assert.equal(openCalls, 2);

    // Now [0, 512KB) should be fully cached
    const third = await readExact(0, 512 * KB);
    assert.ok(third.equals(data.subarray(0, 512 * KB)));
    assert.equal(openCalls, 2, 'extended prefix must be served from cache without reopening upstream');
  });
});

describe('PR3 cachedRangeReader single-flight, seeding and memory cap', () => {
  const KB = 1024;
  const MB = 1024 * KB;

  function makeData(size: number): Buffer {
    const data = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) data.writeUInt32BE(i, i);
    return data;
  }

  function makeMock(data: Buffer, options?: { delayMs?: number; chunkBytes?: number }) {
    const openCalls: Array<{ start: number; end: number; signal: AbortSignal }> = [];
    const chunkBytes = options?.chunkBytes ?? 64 * KB;
    const reader: FileReader = {
      size: data.length,
      open: async (start, end, signal) => {
        openCalls.push({ start, end, signal });
        return Readable.from(
          (async function* () {
            for (let pos = start; pos < end; pos += chunkBytes) {
              if (options?.delayMs) {
                await new Promise((resolve) => setTimeout(resolve, options.delayMs));
              }
              if (signal.aborted) return;
              yield data.subarray(pos, Math.min(end, pos + chunkBytes));
            }
          })()
        );
      },
    };
    return { reader, openCalls };
  }

  async function readRange(
    reader: Pick<FileReader, 'open'>,
    start: number,
    end: number,
    signal: AbortSignal = new AbortController().signal
  ): Promise<Buffer> {
    const stream = await reader.open(start, end, signal);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  it('serves seeded ranges without opening upstream and hits partial video ranges from cache', async () => {
    const size = 20 * MB;
    const data = makeData(size);
    const { reader, openCalls } = makeMock(data);
    const cached = cachedRangeReader(reader, 'video');

    cached.seed(4 * MB, data.subarray(4 * MB, 4 * MB + 256 * KB));
    assert.equal(cached.cacheStats().bytes, 256 * KB);
    const seeded = await readRange(cached, 4 * MB + 64 * KB, 4 * MB + 192 * KB);
    assert.equal(openCalls.length, 0, 'seeded range must not open upstream');
    assert.ok(seeded.equals(data.subarray(4 * MB + 64 * KB, 4 * MB + 192 * KB)));

    // Partial hit on a video-role reader extends the stored head prefix.
    const head = await readRange(cached, 0, 128 * KB);
    assert.ok(head.equals(data.subarray(0, 128 * KB)));
    assert.equal(openCalls.length, 1);
    const span = await readRange(cached, 64 * KB, 256 * KB);
    assert.ok(span.equals(data.subarray(64 * KB, 256 * KB)));
    assert.equal(openCalls.length, 2);
    const full = await readRange(cached, 0, 256 * KB);
    assert.equal(openCalls.length, 2, 'partial video hit must extend the cached head prefix');
    assert.ok(full.equals(data.subarray(0, 256 * KB)));
  });

  it('deduplicates concurrent identical Range requests into one upstream open', async () => {
    const size = 20 * MB;
    const data = makeData(size);
    const { reader, openCalls } = makeMock(data, { delayMs: 2 });
    const cached = cachedRangeReader(reader, 'video');
    const acA = new AbortController();
    const acB = new AbortController();
    const [streamA, streamB] = await Promise.all([
      cached.open(1 * MB, 1 * MB + 512 * KB, acA.signal),
      cached.open(1 * MB, 1 * MB + 512 * KB, acB.signal),
    ]);
    assert.equal(openCalls.length, 1, 'concurrent identical reads must share one open');
    const collect = async (stream: Readable): Promise<Buffer> => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    };
    const [bufA, bufB] = await Promise.all([collect(streamA), collect(streamB)]);
    const expected = data.subarray(1 * MB, 1 * MB + 512 * KB);
    assert.ok(bufA.equals(expected));
    assert.ok(bufB.equals(expected));
    assert.equal(openCalls.length, 1);
  });

  it('keeps abort independent per consumer and cancels upstream only when the last leaves', async () => {
    const size = 20 * MB;
    const data = makeData(size);
    const { reader, openCalls } = makeMock(data, { delayMs: 2 });
    const cached = cachedRangeReader(reader, 'video');

    const acA = new AbortController();
    const acB = new AbortController();
    const [streamA, streamB] = await Promise.all([
      cached.open(0, 1 * MB, acA.signal),
      cached.open(0, 1 * MB, acB.signal),
    ]);
    assert.equal(openCalls.length, 1);
    const iterA = streamA[Symbol.asyncIterator]();
    const iterB = streamB[Symbol.asyncIterator]();
    const firstA = await iterA.next();
    const firstB = await iterB.next();
    assert.ok(!firstA.done && !firstB.done);

    acA.abort();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(streamA.destroyed, true);
    assert.equal(openCalls[0].signal.aborted, false, 'aborting A must not cancel the shared fetch');

    const chunksB: Buffer[] = [Buffer.from(firstB.value as Buffer)];
    for (;;) {
      const next = await iterB.next();
      if (next.done) break;
      chunksB.push(Buffer.from(next.value as Buffer));
    }
    assert.ok(
      Buffer.concat(chunksB).equals(data.subarray(0, 1 * MB)),
      'consumer B must still receive the complete range'
    );
    assert.equal(openCalls.length, 1);

    // When the last consumer aborts, the shared upstream fetch is cancelled.
    const acC = new AbortController();
    const acD = new AbortController();
    const [streamC, streamD] = await Promise.all([
      cached.open(2 * MB, 3 * MB, acC.signal),
      cached.open(2 * MB, 3 * MB, acD.signal),
    ]);
    assert.equal(openCalls.length, 2);
    const iterC = streamC[Symbol.asyncIterator]();
    const iterD = streamD[Symbol.asyncIterator]();
    await Promise.all([iterC.next(), iterD.next()]);

    acC.abort();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(openCalls[1].signal.aborted, false, 'one abort must not cancel the shared fetch');
    acD.abort();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(openCalls[1].signal.aborted, true, 'last consumer abort must cancel upstream');
    assert.equal(streamD.destroyed, true);
  });

  it('enforces a rigid 16 MiB cap across cache entries and in-flight replay buffers', async () => {
    const size = 40 * MB;
    const data = makeData(size);
    const { reader, openCalls } = makeMock(data);
    const cached = cachedRangeReader(reader, 'video');

    cached.seed(0, data.subarray(0, 12 * MB));
    let stats = cached.cacheStats();
    assert.equal(stats.bytes, 12 * MB);
    assert.ok(stats.bytes + stats.inflightBytes <= stats.maxBytes);
    assert.equal(stats.maxBytes, 16 * MB);

    cached.seed(16 * MB, data.subarray(16 * MB, 20 * MB));
    stats = cached.cacheStats();
    assert.equal(stats.bytes, 16 * MB);
    assert.equal(stats.entries, 2);

    // New non-head data evicts the older non-head entry, never the head prefix.
    cached.seed(24 * MB, data.subarray(24 * MB, 28 * MB));
    stats = cached.cacheStats();
    assert.equal(stats.bytes, 16 * MB);
    assert.equal(stats.entries, 2);
    assert.ok(stats.bytes + stats.inflightBytes <= stats.maxBytes);

    const head = await readRange(cached, 0, 12 * MB);
    assert.ok(head.equals(data.subarray(0, 12 * MB)));
    assert.equal(openCalls.length, 0, 'head prefix must survive non-head eviction');

    const evicted = await readRange(cached, 16 * MB, 16 * MB + 64 * KB);
    assert.ok(evicted.equals(data.subarray(16 * MB, 16 * MB + 64 * KB)));
    assert.equal(openCalls.length, 1, 'evicted non-head range must be fetched again');
    stats = cached.cacheStats();
    assert.ok(stats.bytes + stats.inflightBytes <= stats.maxBytes);

    // In-flight replay bytes are counted against the cap and evict entries if needed.
    cached.seed(24 * MB, data.subarray(24 * MB, 28 * MB));
    assert.ok(cached.cacheStats().bytes <= 16 * MB);
    const stream = await cached.open(28 * MB, 28 * MB + 512 * KB, new AbortController().signal);
    let sawInflight = false;
    let sawEviction = false;
    let peak = 0;
    for await (const chunk of stream) {
      assert.ok(Buffer.isBuffer(chunk));
      const current = cached.cacheStats();
      peak = Math.max(peak, current.bytes + current.inflightBytes);
      assert.ok(
        current.bytes + current.inflightBytes <= current.maxBytes,
        `cap exceeded: ${current.bytes}+${current.inflightBytes}`
      );
      if (current.inflightBytes > 0) sawInflight = true;
      if (current.bytes < 16 * MB) sawEviction = true;
    }
    assert.ok(sawInflight, 'expected replay buffer accounting while streaming');
    assert.ok(sawEviction, 'expected an LRU eviction to fit the in-flight replay');
    assert.ok(peak <= 16 * MB);
    stats = cached.cacheStats();
    assert.equal(stats.inflightBytes, 0);
    assert.ok(stats.bytes + stats.inflightBytes <= stats.maxBytes);
  });

  it('truncates oversized head reads at 12 MiB and drops oversize non-head ranges', async () => {
    const size = 40 * MB;
    const data = makeData(size);

    const headMock = makeMock(data);
    const headCached = cachedRangeReader(headMock.reader, 'video');
    const stream = await headCached.open(0, 15 * MB, new AbortController().signal);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
      const current = headCached.cacheStats();
      assert.ok(current.bytes + current.inflightBytes <= current.maxBytes);
    }
    assert.ok(Buffer.concat(chunks).equals(data.subarray(0, 15 * MB)));
    assert.equal(headMock.openCalls.length, 1);
    let stats = headCached.cacheStats();
    assert.ok(stats.bytes <= 12 * MB);
    assert.equal(stats.inflightBytes, 0);
    const headHit = await readRange(headCached, 0, 12 * MB);
    assert.ok(headHit.equals(data.subarray(0, 12 * MB)));
    assert.equal(headMock.openCalls.length, 1, '12 MiB head prefix must be a RAM hit');

    const nonHeadMock = makeMock(data);
    const nonHeadCached = cachedRangeReader(nonHeadMock.reader, 'audio');
    const out = await readRange(nonHeadCached, 1 * MB, 6 * MB);
    assert.ok(out.equals(data.subarray(1 * MB, 6 * MB)));
    assert.equal(nonHeadMock.openCalls.length, 1);
    stats = nonHeadCached.cacheStats();
    assert.equal(stats.bytes, 0, 'oversize non-head range must not be retained');
    assert.equal(stats.inflightBytes, 0);
    assert.equal(stats.inflightRequests, 0);
  });

  it('does not fail or retry when upstream emits synchronously under cap saturation or near 12 MiB head', async () => {
    const size = 40 * MB;
    const data = makeData(size);

    // 1) Near-cap head extension with synchronous stream emission must not retry.
    const headOpenCalls: Array<{ start: number; end: number }> = [];
    const syncReader: FileReader = {
      size,
      open: async (start, end) => {
        headOpenCalls.push({ start, end });
        return Readable.from([data.subarray(start, end)]);
      },
    };
    const headCached = cachedRangeReader(syncReader, 'video');
    headCached.seed(0, data.subarray(0, 12 * MB - 16 * KB));
    const extended = await readRange(headCached, 0, 12 * MB + 128 * KB);
    assert.ok(extended.equals(data.subarray(0, 12 * MB + 128 * KB)));
    assert.equal(headOpenCalls.length, 1, 'near-cap head extension must not fail/retry');
    assert.equal(headCached.cacheStats().bytes, 12 * MB);

    // 2) Full 16 MiB in-flight saturation must still allow a new concurrent read to succeed.
    const gates: Array<() => void> = [];
    let satOpens = 0;
    const satReader: FileReader = {
      size,
      open: async (start, end) => {
        satOpens++;
        if (start >= 20 * MB) {
          // Synchronous fast stream while 16 MiB inflight is saturated.
          return Readable.from([data.subarray(start, end)]);
        }
        let released = false;
        const release = new Promise<void>((r) => {
          gates.push(() => {
            released = true;
            r();
          });
        });
        return Readable.from(
          (async function* () {
            // Buffer just under 4 MiB per fetch so 4 fetches fill all 16 MiB of inflightBytes.
            yield data.subarray(start, start + 4 * MB);
            if (!released) await release;
            yield data.subarray(start + 4 * MB, end);
          })()
        );
      },
    };
    const satCached = cachedRangeReader(satReader, 'audio');
    const holders = await Promise.all([
      satCached.open(1 * MB, 5 * MB + 64 * KB, new AbortController().signal),
      satCached.open(6 * MB, 10 * MB + 64 * KB, new AbortController().signal),
      satCached.open(11 * MB, 15 * MB + 64 * KB, new AbortController().signal),
      satCached.open(15 * MB, 19 * MB + 64 * KB, new AbortController().signal),
    ]);
    // Pull first chunk from each holder so inflightBytes reaches 16 MiB.
    const iters = holders.map((s) => s[Symbol.asyncIterator]());
    await Promise.all(iters.map((it) => it.next()));
    assert.equal(satCached.cacheStats().inflightBytes, 16 * MB);

    const fifth = await readRange(satCached, 20 * MB, 20 * MB + 256 * KB);
    assert.ok(fifth.equals(data.subarray(20 * MB, 20 * MB + 256 * KB)));
    assert.equal(satOpens, 5, 'saturated 5th read must open upstream once without retrying');
    assert.ok(
      satCached.cacheStats().bytes + satCached.cacheStats().inflightBytes <= 16 * MB
    );

    for (const g of gates) g();
    for (const s of holders) s.destroy();
  });

  it('keeps shared upstream alive when first consumer detaches while a waiter is joining', async () => {
    const size = 20 * MB;
    const data = makeData(size);
    const { reader, openCalls } = makeMock(data, { delayMs: 2 });
    const cached = cachedRangeReader(reader, 'video');

    const acA = new AbortController();
    const acB = new AbortController();
    const streamA = await cached.open(2 * MB, 2 * MB + 256 * KB, acA.signal);
    assert.equal(openCalls.length, 1);

    // Start consumer B joining the active shared fetch, then immediately abort A
    // before B's await waitForSharedReady microtask settles.
    const openB = cached.open(2 * MB, 2 * MB + 256 * KB, acB.signal);
    acA.abort();
    const streamB = await openB;
    assert.equal(openCalls.length, 1, 'waiter must keep the shared upstream alive');
    assert.equal(openCalls[0].signal.aborted, false);
    const chunks: Buffer[] = [];
    for await (const chunk of streamB) chunks.push(Buffer.from(chunk));
    assert.ok(Buffer.concat(chunks).equals(data.subarray(2 * MB, 2 * MB + 256 * KB)));
  });

  it('preserves shorter upstream actualRange on partial video prefix hits', async () => {
    const size = 20 * MB;
    const data = makeData(size);
    const reader: FileReader = {
      size,
      open: async (start, end) => {
        const cappedEnd = Math.min(end, start + 128 * KB);
        return Object.assign(Readable.from([data.subarray(start, cappedEnd)]), {
          actualRange: { start, end: cappedEnd },
        });
      },
    };
    const cached = cachedRangeReader(reader, 'video');
    cached.seed(0, data.subarray(0, 64 * KB));
    const stream = await cached.open(0, 512 * KB, new AbortController().signal);
    assert.deepEqual(
      stream.actualRange,
      { start: 0, end: 192 * KB },
      'actualRange.end must match upstream actualEnd to avoid Content-Length mismatch'
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    assert.ok(Buffer.concat(chunks).equals(data.subarray(0, 192 * KB)));
  });

  it('protects the 12 MiB head prefix from eviction by non-head in-flight replay buffers', async () => {
    const size = 40 * MB;
    const data = makeData(size);
    const { reader, openCalls } = makeMock(data, { delayMs: 1 });
    const cached = cachedRangeReader(reader, 'video');

    cached.seed(0, data.subarray(0, 12 * MB));
    assert.equal(cached.cacheStats().bytes, 12 * MB);

    const [a, b] = await Promise.all([
      readRange(cached, 16 * MB, 21 * MB),
      readRange(cached, 24 * MB, 29 * MB),
    ]);
    assert.ok(a.equals(data.subarray(16 * MB, 21 * MB)));
    assert.ok(b.equals(data.subarray(24 * MB, 29 * MB)));
    assert.equal(openCalls.length, 2);

    // The 12 MiB head prefix must still be cached in RAM.
    const head = await readRange(cached, 0, 12 * MB);
    assert.ok(head.equals(data.subarray(0, 12 * MB)));
    assert.equal(openCalls.length, 2, 'head prefix must survive concurrent non-head reads');
  });

  it('delivers exact replay bytes to a late joiner and pauses pre-buffered streams before attach', async () => {
    const size = 20 * MB;
    const data = makeData(size);
    const pt = new PassThrough();
    let opens = 0;
    const reader: FileReader = {
      size,
      open: async (start, end) => {
        opens++;
        if (start === 3 * MB) {
          // Pre-buffer more than 4 MiB into a PassThrough before resolving open().
          const fast = new PassThrough();
          fast.end(data.subarray(start, end));
          return fast;
        }
        return pt;
      },
    };
    const cached = cachedRangeReader(reader, 'video');

    // 1) Pre-buffered >4 MiB stream must pause until consumer attaches and deliver all bytes once.
    const big = await readRange(cached, 3 * MB, 8 * MB);
    assert.ok(big.equals(data.subarray(3 * MB, 8 * MB)));
    assert.equal(opens, 1, 'pre-buffered >4 MiB stream must not overflow/retry before attach');

    // 2) Late joiner joining after initial chunks were already pushed receives full range in order.
    const streamA = await cached.open(1 * MB, 1 * MB + 256 * KB, new AbortController().signal);
    const iterA = streamA[Symbol.asyncIterator]();
    pt.write(data.subarray(1 * MB, 1 * MB + 64 * KB));
    pt.write(data.subarray(1 * MB + 64 * KB, 1 * MB + 128 * KB));
    const chunkA1 = await iterA.next();
    assert.ok(!chunkA1.done);

    // Join after 128 KiB is already in the replay buffer.
    const streamB = await cached.open(1 * MB, 1 * MB + 256 * KB, new AbortController().signal);
    assert.equal(opens, 2, 'late joiner must share the active upstream');

    pt.write(data.subarray(1 * MB + 128 * KB, 1 * MB + 192 * KB));
    pt.end(data.subarray(1 * MB + 192 * KB, 1 * MB + 256 * KB));

    const collectFrom = async (
      initial: Buffer[],
      iter: AsyncIterator<unknown>
    ): Promise<Buffer> => {
      const out = [...initial];
      for (;;) {
        const next = await iter.next();
        if (next.done) break;
        out.push(Buffer.from(next.value as Buffer));
      }
      return Buffer.concat(out);
    };
    const [bufA, bufB] = await Promise.all([
      collectFrom([Buffer.from(chunkA1.value as Buffer)], iterA),
      collectFrom([], streamB[Symbol.asyncIterator]()),
    ]);
    const expected = data.subarray(1 * MB, 1 * MB + 256 * KB);
    assert.ok(bufA.equals(expected), 'consumer A must get exact bytes');
    assert.ok(bufB.equals(expected), 'late joiner B must replay and finish with exact bytes');
    assert.equal(cached.cacheStats().inflightBytes, 0);
  });
});
