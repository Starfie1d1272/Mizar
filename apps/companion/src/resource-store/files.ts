import { randomUUID } from 'node:crypto';
import { constants, type ReadStream } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path';
import { ResourceStoreError } from './contract.js';

export const limits = {
  files: 4096,
  totalBytes: 512 * 1024 * 1024,
  fileBytes: 128 * 1024 * 1024,
  pointerBytes: 16 * 1024,
};

const types: Record<string, string> = {
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  mp4: 'video/mp4',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
};

export function contentType(path: string): string {
  const type = types[path.split('.').at(-1)?.toLowerCase() ?? ''];
  if (!type) throw new ResourceStoreError('resource_type_forbidden');
  return type;
}

export function checkPath(path: string): void {
  if (
    typeof path !== 'string' ||
    path.length > 512 ||
    !path.length ||
    path.includes('\\') ||
    path.includes(':')
  )
    throw new ResourceStoreError('resource_path_invalid');
  for (const part of path.split('/')) {
    if (
      !/^[a-zA-Z0-9_][a-zA-Z0-9_. -]*$/.test(part) ||
      /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    )
      throw new ResourceStoreError('resource_path_invalid');
  }
}

export async function safePath(root: string, relative = ''): Promise<string> {
  if (relative) checkPath(relative);
  const base = resolve(root);
  const target = resolve(base, relative);
  const within = relativePath(base, target);
  if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within))
    throw new ResourceStoreError('resource_path_unsafe');
  const realBase = await realpath(base).catch(() => base);
  try {
    const realTarget = await realpath(target);
    const realWithin = relativePath(realBase, realTarget);
    if (realWithin === '..' || realWithin.startsWith('..' + sep) || isAbsolute(realWithin))
      throw new ResourceStoreError('resource_path_unsafe');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return target;
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(path, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new ResourceStoreError('resource_path_unsafe');
}

export async function readJson(root: string, relative: string): Promise<unknown> {
  const path = await safePath(root, relative);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limits.pointerBytes || stat.nlink !== 1)
      throw new ResourceStoreError('resource_pointer_invalid');
    const buffer = Buffer.alloc(limits.pointerBytes + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limits.pointerBytes) throw new ResourceStoreError('resource_pointer_invalid');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')) as unknown;
  } finally {
    await handle.close();
  }
}

export async function atomicJson(
  path: string,
  value: unknown,
  maxBytes = limits.pointerBytes,
): Promise<void> {
  const body = JSON.stringify(value);
  if (!body || Buffer.byteLength(body) > maxBytes)
    throw new ResourceStoreError('resource_pointer_invalid');
  await safePath(dirname(path));
  const temporary = join(dirname(path), `tmp-${randomUUID()}.json`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(body);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

export interface RangeStreamResult {
  stream: ReadStream;
  contentLength: number;
  contentType: string;
  partial: boolean;
  start: number;
  end: number;
  totalBytes: number;
}

async function openVerifiedFile(filePath: string, relativePathName: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const type = contentType(relativePathName);
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new ResourceStoreError('resource_file_unknown');
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limits.fileBytes)
      throw new ResourceStoreError('resource_file_unknown');
    return { handle, stat, type };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function assertRangeFile(
  filePath: string,
  relativePathName: string,
  signal?: AbortSignal,
): Promise<void> {
  const { handle } = await openVerifiedFile(filePath, relativePathName, signal);
  await handle.close();
}

export async function readRangeFile(
  filePath: string,
  relativePathName: string,
  rangeHeader?: string,
  signal?: AbortSignal,
): Promise<RangeStreamResult> {
  const { handle, stat, type } = await openVerifiedFile(filePath, relativePathName, signal);
  let stream: ReadStream | undefined;
  try {
    const totalBytes = stat.size;
    let start = 0;
    let end = totalBytes - 1;
    let partial = false;
    if (rangeHeader !== undefined) {
      if (!totalBytes) throw new ResourceStoreError('resource_range_invalid', 0);
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match || (!match[1] && !match[2]))
        throw new ResourceStoreError('resource_range_invalid', totalBytes);
      if (!match[1]) {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix < 1)
          throw new ResourceStoreError('resource_range_invalid', totalBytes);
        start = Math.max(0, totalBytes - suffix);
      } else {
        start = Number(match[1]);
        end = match[2] ? Math.min(Number(match[2]), totalBytes - 1) : totalBytes - 1;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start > end ||
          start >= totalBytes
        )
          throw new ResourceStoreError('resource_range_invalid', totalBytes);
      }
      partial = true;
    }
    signal?.throwIfAborted();
    const contentLength = totalBytes === 0 ? 0 : end - start + 1;
    stream =
      totalBytes === 0
        ? handle.createReadStream({ start: 0, autoClose: true })
        : handle.createReadStream({ start, end, autoClose: true });
    if (signal) {
      const onAbort = () => {
        stream?.destroy();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      stream.once('close', () => {
        signal.removeEventListener('abort', onAbort);
      });
      if (signal.aborted) {
        onAbort();
        signal.throwIfAborted();
      }
    }
    return {
      stream,
      contentLength,
      contentType: type,
      partial,
      start: totalBytes === 0 ? 0 : start,
      end: totalBytes === 0 ? 0 : end,
      totalBytes,
    };
  } catch (error) {
    if (stream) stream.destroy();
    await handle.close().catch(() => {});
    throw error;
  }
}
