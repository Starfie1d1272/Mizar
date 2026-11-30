import { randomUUID } from 'node:crypto';
import { cpus, release, totalmem } from 'node:os';
import { lstat, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { collectObsNativeEvidence, redactObsNativeText } from '../obs/native-evidence.js';
import { diagnosticEvidence } from './diagnostic-value.js';

const MAX_ZIP_BYTES = 10 * 1024 * 1024;
const LOG_BUDGET = 7 * 1024 * 1024;
const SIX_HOURS = 6 * 60 * 60 * 1000;
let current: Promise<unknown> = Promise.resolve();

async function directoryBytes(path: string): Promise<number> {
  let total = 0;
  try {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) total += await directoryBytes(child);
      else if (entry.isFile()) total += (await stat(child)).size;
    }
  } catch {
    /* An unavailable directory contributes no observed bytes. */
  }
  return total;
}

export interface SupportBundleOptions {
  logsDirectory: string;
  snapshot?: () => unknown | Promise<unknown>;
  flush?: () => Promise<void>;
}

export function createSupportBundle(
  options: SupportBundleOptions,
): Promise<{ exportId: string; path: string }> {
  const operation = current.then(() => buildBundle(options));
  current = operation.catch(() => undefined);
  return operation;
}

async function buildBundle(
  options: SupportBundleOptions,
): Promise<{ exportId: string; path: string }> {
  await options.flush?.();
  const stateRoot = dirname(resolve(options.logsDirectory));
  const directory = join(stateRoot, 'support-export');
  await mkdir(directory, { recursive: true });
  for (const name of await readdir(directory))
    await rm(join(directory, name), { recursive: true, force: true });
  const exportId = randomUUID();
  const files: Record<string, Uint8Array> = {};
  let remaining = LOG_BUDGET;
  const cutoff = Date.now() - SIX_HOURS;
  const candidates = await Promise.all(
    (await readdir(options.logsDirectory).catch(() => []))
      .filter(
        (name) =>
          /^(?:session-|desktop-|document-).*\.ndjson$/.test(name) ||
          ['supervisor.ndjson', 'companion.log', 'companion.stderr.log'].includes(name),
      )
      .map(async (name) => ({ name, info: await lstat(join(options.logsDirectory, name)) })),
  );
  candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  for (const { name, info } of candidates) {
    if (!info.isFile() || info.mtimeMs < cutoff || remaining <= 0) continue;
    const handle = await open(join(options.logsDirectory, name), 'r');
    try {
      const length = Math.min(info.size, remaining);
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await handle.read(bytes, 0, length, Math.max(0, info.size - length));
      let text = bytes.subarray(0, bytesRead).toString('utf8');
      if (length < info.size) text = text.slice(text.indexOf('\n') + 1);
      text = text
        .split('\n')
        .filter((line) => {
          try {
            const value = JSON.parse(line) as {
              time?: string;
              recordedAt?: string;
              observedAt?: string;
            };
            const timestamp = Date.parse(value.recordedAt ?? value.time ?? value.observedAt ?? '');
            return !Number.isFinite(timestamp) || timestamp >= cutoff;
          } catch {
            return true;
          }
        })
        .map((line) => {
          try {
            return JSON.stringify(diagnosticEvidence(JSON.parse(line)));
          } catch {
            return String(diagnosticEvidence(line));
          }
        })
        .join('\n');
      const sanitized = strToU8(text);
      if (sanitized.length <= remaining) {
        files[`logs/${name}`] = sanitized;
        remaining -= sanitized.length;
      }
    } finally {
      await handle.close();
    }
  }
  const nativeObs = await collectObsNativeEvidence({
    includeRelatedLogs: true,
    maxLogAgeMs: SIX_HOURS,
    retainRelatedLog: async ({ name, handle, bytes, secrets }) => {
      try {
        const length = Math.min(bytes, remaining, 512 * 1024);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, bytes - length);
        const redacted = String(
          diagnosticEvidence(
            redactObsNativeText(buffer.subarray(0, bytesRead).toString('utf8')),
            secrets,
          ),
        );
        const data = strToU8(redacted);
        if (data.length <= remaining) {
          files[`obs/${name}.log`] = data;
          remaining -= data.length;
        }
      } finally {
        await handle.close();
      }
    },
  }).catch(() => ({ collectionStatus: 'failed' }));
  const snapshot = diagnosticEvidence({
    generatedAt: new Date().toISOString(),
    platform: {
      os: process.platform,
      release: release(),
      architecture: process.arch,
      cpus: cpus().map(({ model, speed }) => ({ model, speed })),
      totalMemory: totalmem(),
    },
    memory: process.memoryUsage(),
    obsNative: nativeObs,
    runtime: await options.snapshot?.(),
  });
  files['snapshot.json'] = strToU8(JSON.stringify(snapshot, null, 2));
  const directories: [string, string][] = [
    ['Application', process.env.MIZAR_BUNDLE_ROOT ?? dirname(process.execPath)],
    ['Resources', join(stateRoot, 'assets')],
    ['Logs', options.logsDirectory],
    ['Cache', join(stateRoot, 'cache')],
    ['Capture', process.env.CAPTURE_DIR ?? join(stateRoot, 'data', 'capture')],
    ['Temporary', join(stateRoot, 'tmp')],
    ['User Data', join(stateRoot, 'data')],
  ];
  const sizes = await Promise.all(
    directories.map(
      async ([label, path]) =>
        `${label}: ${((await directoryBytes(path)) / 1048576).toFixed(2)} MiB`,
    ),
  );
  files['storage-summary.txt'] = strToU8(sizes.join('\n') + '\n');
  const zip = zipSync(files, { level: 3 });
  if (zip.length > MAX_ZIP_BYTES) throw new Error('support_bundle_too_large');
  const path = join(directory, `${exportId}.zip`);
  const temporary = `${path}.tmp`;
  await writeFile(temporary, zip, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
  return { exportId, path };
}
