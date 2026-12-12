import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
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
