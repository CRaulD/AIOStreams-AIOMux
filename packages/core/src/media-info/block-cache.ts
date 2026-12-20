import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createLogger } from '../utils/index.js';
import type { OpenedFile } from './probe.js';

const logger = createLogger('mux-cache');

export const BLOCK_SIZE = 4 * 1024 * 1024;
const DEFAULT_MAX_MB = 1024;

export interface BlockCacheOptions {
  dir?: string;
  maxMb?: number;
}

interface CachedBlock {
  kind: 'disk';
  path: string;
  length: number;
  cached: boolean;
  eofAfter: boolean;
}

type Block =
  | CachedBlock
  | { kind: 'direct' }
  | { kind: 'eof' };

class CacheWriteError extends Error {
  constructor(cause: unknown) {
    super('mux cache write failed', { cause });
  }
}

class BlockEofError extends Error {}

const inFlight = new Map<string, Promise<void>>();
const metrics = { hits: 0, misses: 0, cacheBytes: 0, originBytes: 0 };
let warned = false;

function warnCache(error: unknown): void {
  if (warned) return;
  warned = true;
  const cause =
    error instanceof Error
      ? (error as Error & { cause?: unknown }).cause
      : undefined;
  const causeMessage =
    cause instanceof Error
      ? cause.message
      : cause !== undefined
        ? String(cause)
        : undefined;
  logger.warn(
    {
      err: error instanceof Error ? error.message : String(error),
      ...(causeMessage ? { cause: causeMessage.slice(0, 200) } : {}),
    },
    'mux cache I/O failed; serving from origin'
  );
}

function isRangeEof(error: unknown): boolean {
  return String(error).includes('range read failed (416)');
}

export function withBlockCache(
  file: OpenedFile,
  opts: BlockCacheOptions = {}
): OpenedFile {
  if (
    process.env.AIOSTREAMS_MUX_CACHE === '0' ||
    file.hlsUrl ||
    !file.resolvedUrl
  ) {
    return file;
  }

  const source = new URL(file.resolvedUrl);
  const dir =
    opts.dir ??
    process.env.AIOSTREAMS_MUX_CACHE_DIR ??
    path.join(process.cwd(), 'data', 'mux-cache');
  const configuredMax = Number(
    opts.maxMb ?? process.env.AIOSTREAMS_MUX_CACHE_MAX_MB ?? DEFAULT_MAX_MB
  );
  const maxBytes =
    (Number.isFinite(configuredMax) && configuredMax >= 0
      ? configuredMax
      : DEFAULT_MAX_MB) *
    1024 *
    1024;

  const blockPath = (index: number): string => {
    // Debrid query signatures vary. Premise: origin+path+size identify the
    // content; if a path is reused for different bytes, delete this directory.
    const key = `${source.origin}${source.pathname}:${file.size}:${index}`;
    return path.join(dir, createHash('sha256').update(key).digest('hex'));
  };

  const trim = async (): Promise<void> => {
    try {
      const names = await fs.readdir(dir);
      const files = (
        await Promise.all(
          names
            .filter((name) => /^[a-f0-9]{64}$/.test(name))
            .map(async (name) => {
              const filePath = path.join(dir, name);
              const stat = await fs.stat(filePath).catch(() => undefined);
              return stat
                ? { filePath, size: stat.size, mtime: stat.mtimeMs }
                : undefined;
            })
        )
      )
        .filter((entry) => entry !== undefined)
        .sort((a, b) => a.mtime - b.mtime);
      let total = files.reduce((sum, entry) => sum + entry.size, 0);
      for (const entry of files) {
        if (total <= maxBytes) break;
        await fs.rm(entry.filePath, { force: true });
        total -= entry.size;
      }
    } catch (error) {
      warnCache(error);
    }
  };

  const download = async (
    cachePath: string,
    start: number,
    end: number,
    signal: AbortSignal
  ): Promise<void> => {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (error) {
      throw new CacheWriteError(error);
    }

    let origin;
    try {
      origin = await file.open(start, end, signal);
    } catch (error) {
      if (isRangeEof(error)) throw new BlockEofError();
      throw error;
    }

    const hash = path.basename(cachePath);
    const temp = path.join(
      dir,
      `.${hash}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
    );
    let writeError: unknown;
    try {
      const output = createWriteStream(temp);
      output.once('error', (error) => {
        writeError = error;
      });
      try {
        await pipeline(origin, output);
        signal.throwIfAborted();
        metrics.originBytes += output.bytesWritten;
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        if (writeError) throw new CacheWriteError(writeError);
        throw error;
      }
      try {
        await fs.rename(temp, cachePath);
      } catch (error) {
        throw new CacheWriteError(error);
      }
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
    await trim();
  };

  const ensure = async (
    index: number,
    start: number,
    end: number,
    signal: AbortSignal
  ): Promise<Block> => {
    const cachePath = blockPath(index);
    const expected = Math.max(0, Math.min(BLOCK_SIZE, file.size - start));
    const existing = await fs.stat(cachePath).catch(() => undefined);
    if (existing?.isFile() && expected > 0 && existing.size === expected) {
      metrics.hits++;
      return {
        kind: 'disk',
        path: cachePath,
        length: existing.size,
        cached: true,
        eofAfter: expected < BLOCK_SIZE,
      };
    }

    metrics.misses++;
    if (existing) await fs.rm(cachePath, { force: true }).catch(() => undefined);
    let pending = inFlight.get(cachePath);
    if (!pending) {
      pending = download(cachePath, start, end, signal).finally(() => {
        if (inFlight.get(cachePath) === pending) inFlight.delete(cachePath);
      });
      inFlight.set(cachePath, pending);
    }
    try {
      await pending;
    } catch (error) {
      if (error instanceof BlockEofError) return { kind: 'eof' };
      if (error instanceof CacheWriteError) {
        warnCache(error);
        return { kind: 'direct' };
      }
      throw error;
    }

    const stat = await fs.stat(cachePath).catch(() => undefined);
    if (!stat?.isFile()) return { kind: 'direct' };
    return {
      kind: 'disk',
      path: cachePath,
      length: stat.size,
      cached: false,
      eofAfter: stat.size < end - start,
    };
  };

  async function* direct(
    start: number,
    end: number,
    signal: AbortSignal
  ): AsyncGenerator<Buffer, number> {
    let origin;
    try {
      origin = await file.open(start, end, signal);
    } catch (error) {
      if (isRangeEof(error)) return 0;
      throw error;
    }
    let read = 0;
    for await (const chunk of origin) {
      const buffer = Buffer.from(chunk);
      read += buffer.length;
      metrics.originBytes += buffer.length;
      yield buffer;
    }
    return read;
  }

  return {
    ...file,
    open: async (start, end, signal) => {
      const stream = Readable.from(
        (async function* () {
          try {
            let position = start;
            while (position < end) {
              signal.throwIfAborted();
              const index = Math.floor(position / BLOCK_SIZE);
              const blockStart = index * BLOCK_SIZE;
              const blockEnd = blockStart + BLOCK_SIZE;
              const wantedEnd = Math.min(end, blockEnd);
              const block = await ensure(index, blockStart, blockEnd, signal);
              if (block.kind === 'eof') break;
              if (block.kind === 'direct') {
                const read = yield* direct(position, wantedEnd, signal);
                position += read;
                if (position < wantedEnd) break;
                continue;
              }

              const availableEnd = Math.min(
                wantedEnd,
                blockStart + block.length
              );
              const wanted = availableEnd - position;
              if (wanted <= 0) break;
              let read = 0;
              let readError: unknown;
              try {
                const input = createReadStream(block.path, {
                  start: position - blockStart,
                  end: availableEnd - blockStart - 1,
                  signal,
                });
                for await (const chunk of input) {
                  const buffer = Buffer.from(chunk);
                  read += buffer.length;
                  if (block.cached) metrics.cacheBytes += buffer.length;
                  yield buffer;
                }
              } catch (error) {
                if (signal.aborted) throw signal.reason;
                readError = error;
              }

              if (read < wanted) {
                if (block.cached) metrics.misses++;
                warnCache(readError ?? new Error('truncated cached block'));
                await fs.rm(block.path, { force: true }).catch(() => undefined);
                read += yield* direct(position + read, availableEnd, signal);
              }
              position += read;
              if (read < wanted || block.eofAfter) break;
            }
          } finally {
            logger.debug({ ...metrics }, 'mux cache metrics');
          }
        })(),
        { objectMode: false }
      );
      return Object.assign(stream, { actualRange: { start, end } });
    },
  };
}
