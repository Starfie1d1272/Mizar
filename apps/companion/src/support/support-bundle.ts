import { randomUUID } from 'node:crypto';
import { cpus, release, totalmem } from 'node:os';
import { lstat, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { zip, strToU8, type AsyncZippable } from 'fflate';
import { collectObsNativeEvidence, redactObsNativeText } from '../obs/native-evidence.js';
import { diagnosticEvidence } from '../infrastructure/logging/diagnostic-value.js';

const MIB = 1024 * 1024;
const DEFAULT_MAX_ZIP_BYTES = 10 * MIB;
const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
const OBSERVER_REPORT_LIMIT = 20;
const OBSERVER_REPORT_BYTES = 128 * 1024;
const OBSERVER_BUDGET = 1 * MIB;
const FRAME_RATE_LIVE_BYTES = 16 * 1024;
let current: Promise<unknown> = Promise.resolve();

type SourceName = 'companion' | 'desktop' | 'incidents' | 'obs' | 'observer';
interface SourceStats {
  status: 'collected' | 'partial' | 'empty' | 'unavailable';
  files: number;
  bytes: number;
  truncated: boolean;
  skipped: number;
  readFailures: number;
  [key: string]: unknown;
}
interface TimeRange {
  firstAt: string;
  lastAt: string;
}
interface Entry {
  path: string;
  data: Uint8Array;
  mtimeMs: number;
  source: SourceName;
  rawBytes: number;
  stored?: boolean;
  coverage?: TimeRange;
  coverageBasis?: 'obs_session_file_bounds';
  journalRetention?: Record<string, number>;
}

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
  local?: boolean;
  /** Cloud upload ceiling. */
  maxZipBytes?: number;
  appVersion?: string;
  journalHealth?: () => unknown;
  collectObsEvidence?: typeof collectObsNativeEvidence;
}

export function createSupportBundle(
  options: SupportBundleOptions,
): Promise<{ exportId: string; path: string }> {
  const operation = current.then(() => buildBundle(options));
  current = operation.catch(() => undefined);
  return operation;
}

function compress(files: AsyncZippable): Promise<Uint8Array> {
  return new Promise((resolvePromise, reject) =>
    zip(files, { level: 3 }, (error, data) => (error ? reject(error) : resolvePromise(data))),
  );
}

async function readRange(path: string, start: number, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, start);
    return bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function emptyStats(): SourceStats {
  return { status: 'empty', files: 0, bytes: 0, truncated: false, skipped: 0, readFailures: 0 };
}

function finishStats(stats: SourceStats): SourceStats {
  if (stats.status !== 'unavailable')
    stats.status =
      stats.truncated || stats.skipped ? 'partial' : stats.files === 0 ? 'empty' : 'collected';
  return stats;
}

function timeRange(first: number, last: number): TimeRange | undefined {
  return Number.isFinite(first) && Number.isFinite(last)
    ? { firstAt: new Date(first).toISOString(), lastAt: new Date(last).toISOString() }
    : undefined;
}

function sanitizeLogText(text: string, cutoff: number) {
  let first = Infinity;
  let last = -Infinity;
  const lines = [];
  let journalRetention: Record<string, number> | undefined;
  for (const line of text.split('\n')) {
    try {
      const value = JSON.parse(line);
      const retention = value?.journalRetention;
      if (retention && typeof retention === 'object')
        journalRetention = Object.fromEntries(
          ['rotatedSegments', 'writeFailures', 'dropped'].flatMap((key) =>
            Number.isSafeInteger(retention[key]) && retention[key] >= 0
              ? [[key, retention[key]]]
              : [],
          ),
        );
      const stamp = value?.recordedAt ?? value?.time ?? value?.observedAt;
      const timestamp = typeof stamp === 'number' ? new Date(stamp).getTime() : Date.parse(stamp);
      if (Number.isFinite(timestamp)) {
        if (timestamp < cutoff) continue;
        first = Math.min(first, timestamp);
        last = Math.max(last, timestamp);
      }
      lines.push(JSON.stringify(diagnosticEvidence(value)));
    } catch {
      lines.push(String(diagnosticEvidence(line)));
    }
  }
  const coverage = timeRange(first, last);
  return {
    data: strToU8(lines.join('\n')),
    ...(coverage ? { coverage } : {}),
    ...(journalRetention ? { journalRetention } : {}),
  };
}

async function collectLogGroup(
  directory: string,
  source: SourceName,
  accept: (name: string) => boolean,
  budget: number,
  cutoff: number,
  warnings: string[],
): Promise<{ entries: Entry[]; stats: SourceStats }> {
  const stats = emptyStats();
  const entries: Entry[] = [];
  let names: string[];
  try {
    names = (await readdir(directory)).filter(accept);
  } catch (error) {
    warnings.push(source + ':directory_unavailable:' + errorCode(error));
    stats.status = 'unavailable';
    return { entries, stats };
  }
  const candidates: { name: string; size: number; mtimeMs: number }[] = [];
  for (const name of names) {
    try {
      const info = await lstat(join(directory, name));
      if (info.isFile() && info.mtimeMs >= cutoff)
        candidates.push({ name, size: info.size, mtimeMs: info.mtimeMs });
    } catch (error) {
      stats.skipped++;
      stats.readFailures++;
      warnings.push(source + ':' + name + ':stat_failed:' + errorCode(error));
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let remaining = budget;
  for (const { name, size, mtimeMs } of candidates) {
    if (remaining <= 0) {
      stats.skipped++;
      stats.truncated = true;
      continue;
    }
    try {
      const length = Math.min(size, remaining);
      const raw = await readRange(join(directory, name), Math.max(0, size - length), length);
      let text = raw.toString('utf8');
      if (raw.length !== length) throw new Error('log_snapshot_changed');
      if (length < size) {
        const firstNewline = text.indexOf('\n');
        text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
        stats.truncated = true;
      }
      entries.push({
        path: 'logs/' + name,
        ...sanitizeLogText(text, cutoff),
        mtimeMs,
        source,
        rawBytes: raw.length,
      });
      remaining -= raw.length;
      stats.files++;
      stats.bytes += raw.length;
    } catch (error) {
      stats.skipped++;
      stats.readFailures++;
      warnings.push(source + ':' + name + ':read_failed:' + errorCode(error));
    }
  }
  return { entries, stats: finishStats(stats) };
}

async function collectIncidents(
  logsDirectory: string,
  budget: number,
  cutoff: number,
  warnings: string[],
): Promise<{ entries: Entry[]; stats: SourceStats }> {
  const stats = emptyStats();
  const entries: Entry[] = [];
  const directory = join(logsDirectory, 'incidents');
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => /^incident-[\w.-]+\.json\.gz$/.test(name));
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      warnings.push('incidents:directory_unavailable:' + errorCode(error));
      stats.status = 'unavailable';
    }
    return { entries, stats };
  }
  const candidates: { name: string; size: number; mtimeMs: number }[] = [];
  for (const name of names) {
    try {
      const info = await lstat(join(directory, name));
      if (info.isFile() && info.mtimeMs >= cutoff)
        candidates.push({ name, size: info.size, mtimeMs: info.mtimeMs });
    } catch (error) {
      stats.skipped++;
      stats.readFailures++;
      warnings.push('incidents:' + name + ':stat_failed:' + errorCode(error));
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let remaining = budget;
  for (const { name, size, mtimeMs } of candidates) {
    if (size > remaining) {
      stats.skipped++;
      stats.truncated = true;
      continue;
    }
    try {
      const data = await readRange(join(directory, name), 0, size);
      if (data.length !== size) throw new Error('incident_snapshot_changed');
      const incident = JSON.parse(gunzipSync(data, { maxOutputLength: 4 * MIB }).toString('utf8'));
      const coverage = timeRange(
        Date.parse(incident.preSamples?.[0]?.time ?? incident.startedAt),
        Date.parse(incident.postSamples?.at(-1)?.time ?? incident.endedAt),
      );
      entries.push({
        ...(coverage ? { coverage } : {}),
        path: 'incidents/' + name,
        data,
        mtimeMs,
        source: 'incidents',
        rawBytes: data.length,
        stored: true,
      });
      remaining -= data.length;
      stats.files++;
      stats.bytes += data.length;
    } catch (error) {
      stats.skipped++;
      stats.readFailures++;
      warnings.push('incidents:' + name + ':read_failed:' + errorCode(error));
    }
  }
  return { entries, stats: finishStats(stats) };
}

async function collectObserverReports(
  stateRoot: string,
  cutoff: number,
  warnings: string[],
): Promise<{ entries: Entry[]; stats: SourceStats }> {
  const stats = emptyStats();
  const entries: Entry[] = [];
  const root = join(stateRoot, 'data', 'observer');
  let names: string[];
  try {
    names = (await readdir(root)).filter((name) => /^[A-Za-z0-9-]{1,64}$/.test(name));
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      warnings.push('observer:directory_unavailable:' + errorCode(error));
      stats.status = 'unavailable';
    }
    return { entries, stats };
  }
  const reports: { name: string; text: string; mtimeMs: number; failed: boolean }[] = [];
  for (const name of names) {
    try {
      const directory = join(root, name);
      const directoryInfo = await lstat(directory);
      if (!directoryInfo.isDirectory() || directoryInfo.mtimeMs < cutoff) continue;
      const path = join(directory, 'report.json');
      const info = await lstat(path);
      if (!info.isFile() || info.size > OBSERVER_REPORT_BYTES) {
        stats.skipped++;
        continue;
      }
      const text = (await readRange(path, 0, info.size)).toString('utf8');
      const parsed = JSON.parse(text) as { outcome?: unknown };
      reports.push({ name, text, mtimeMs: info.mtimeMs, failed: parsed.outcome === 'failed' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      stats.skipped++;
      warnings.push('observer:' + name + ':read_failed:' + errorCode(error));
    }
  }
  reports.sort((a, b) => Number(b.failed) - Number(a.failed) || b.mtimeMs - a.mtimeMs);
  let remaining = OBSERVER_BUDGET;
  for (const report of reports) {
    if (entries.length >= OBSERVER_REPORT_LIMIT || report.text.length > remaining) {
      stats.skipped++;
      stats.truncated = true;
      continue;
    }
    const data = strToU8(JSON.stringify(diagnosticEvidence(JSON.parse(report.text)), null, 2));
    entries.push({
      path: 'observer/' + report.name + '/report.json',
      data,
      mtimeMs: report.mtimeMs,
      source: 'observer',
      rawBytes: report.text.length,
    });
    remaining -= report.text.length;
    stats.files++;
    stats.bytes += report.text.length;
  }
  stats.failedReports = reports.filter((report) => report.failed).length;
  return { entries, stats: finishStats(stats) };
}

/** 64-bit identifiers such as `created` exceed Number precision; keep their source digits. */
function preserveLargeIntegers(
  key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  return key === 'created' && typeof value === 'number' && /^-?\d+$/.test(context?.source ?? '')
    ? context!.source
    : value;
}

async function readFrameRateLive(stateRoot: string): Promise<unknown> {
  const path = join(stateRoot, 'data', 'frame-rate-live.json');
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > FRAME_RATE_LIVE_BYTES) return { status: 'unavailable' };
    return {
      status: 'available',
      value: diagnosticEvidence(
        JSON.parse((await readRange(path, 0, info.size)).toString('utf8'), preserveLargeIntegers),
      ),
    };
  } catch (error) {
    return {
      status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not_present' : 'unavailable',
    };
  }
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

async function buildBundle(
  options: SupportBundleOptions,
): Promise<{ exportId: string; path: string }> {
  const warnings: string[] = [];
  try {
    await options.flush?.();
  } catch (error) {
    warnings.push(
      'flush_failed:' + (error instanceof Error ? error.message : String(error)).slice(0, 200),
    );
  }
  const local = options.local === true;
  const maxZipBytes = local ? Infinity : (options.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES);
  const budgets = local
    ? { companion: Infinity, desktop: Infinity, incidents: Infinity, obs: Infinity }
    : { companion: 4 * MIB, desktop: 3 * MIB, incidents: 2 * MIB, obs: 1.5 * MIB };
  const stateRoot = dirname(resolve(options.logsDirectory));
  const directory = join(stateRoot, 'support-export');
  await mkdir(directory, { recursive: true });
  for (const name of await readdir(directory))
    await rm(join(directory, name), { recursive: true, force: true });
  const exportId = randomUUID();
  const cutoff = Date.now() - THREE_DAYS;
  const entries: Entry[] = [];
  const sources = {} as Record<SourceName, SourceStats>;
  const take = (name: SourceName, result: { entries: Entry[]; stats: SourceStats }) => {
    entries.push(...result.entries);
    sources[name] = result.stats;
  };

  take(
    'companion',
    await collectLogGroup(
      options.logsDirectory,
      'companion',
      (name) =>
        /^session-.*\.ndjson(?:\.1)?$/.test(name) ||
        ['companion.log', 'companion.stderr.log'].some(
          (base) => name === base || name === base + '.1',
        ),
      budgets.companion,
      cutoff,
      warnings,
    ),
  );
  take(
    'desktop',
    await collectLogGroup(
      options.logsDirectory,
      'desktop',
      (name) =>
        /^(?:desktop|document)-.*\.ndjson(?:\.1)?$/.test(name) ||
        name === 'supervisor.ndjson' ||
        name === 'supervisor.ndjson.1',
      budgets.desktop,
      cutoff,
      warnings,
    ),
  );
  take(
    'incidents',
    await collectIncidents(options.logsDirectory, budgets.incidents, cutoff, warnings),
  );

  const obsStats = emptyStats();
  let obsRemaining = budgets.obs;
  const nativeObs = await (options.collectObsEvidence ?? collectObsNativeEvidence)({
    includeRelatedLogs: true,
    maxLogAgeMs: THREE_DAYS,
    retainRelatedLog: async ({ name, handle, bytes, secrets }) => {
      try {
        if (bytes > obsRemaining) {
          obsStats.skipped++;
          obsStats.truncated = true;
          return;
        }
        const raw = Buffer.alloc(bytes);
        let offset = 0;
        while (offset < bytes) {
          const { bytesRead } = await handle.read(raw, offset, bytes - offset, offset);
          if (!bytesRead) throw new Error('obs_log_snapshot_changed');
          offset += bytesRead;
        }
        const mtimeMs = await handle.stat().then(
          (info) => info.mtimeMs,
          () => 0,
        );
        const redacted = String(diagnosticEvidence(raw.toString('utf8'), secrets))
          .split(/\r?\n/)
          .map((line) => redactObsNativeText(line, Infinity))
          .join('\n');
        const base = name.startsWith('obs/') ? name : 'obs/' + name;
        entries.push({
          path: base.endsWith('.log') ? base : base + '.log',
          data: strToU8(redacted),
          mtimeMs,
          source: 'obs',
          rawBytes: raw.length,
        });
        obsRemaining -= raw.length;
        obsStats.files++;
        obsStats.bytes += raw.length;
      } catch (error) {
        obsStats.skipped++;
        obsStats.readFailures++;
        warnings.push('obs:' + name + ':read_failed:' + errorCode(error));
      } finally {
        await handle.close().catch(() => undefined);
      }
    },
  }).catch(() => ({ collectionStatus: 'failed' as const }));
  if ('relatedLogFiles' in nativeObs) {
    for (const file of nativeObs.relatedLogFiles ?? []) {
      const entry = entries.find(({ path }) => path === file.name);
      const coverage = timeRange(Date.parse(file.sessionStartedAt), Date.parse(file.modifiedAt));
      if (entry && coverage) {
        entry.coverage = coverage;
        entry.coverageBasis = 'obs_session_file_bounds';
      }
    }
  }
  sources.obs = finishStats(obsStats);
  sources.obs.collectionStatus = nativeObs.collectionStatus;
  if (nativeObs.collectionStatus === 'failed' && sources.obs.files === 0)
    sources.obs.status = 'unavailable';
  take('observer', await collectObserverReports(stateRoot, cutoff, warnings));

  let runtime: unknown;

  try {
    runtime = await options.snapshot?.();
  } catch (error) {
    runtime = { collectionStatus: 'failed' };

    warnings.push(
      'snapshot_failed:' + (error instanceof Error ? error.message : String(error)).slice(0, 200),
    );
  }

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
    frameRateLive: await readFrameRateLive(stateRoot),
    runtime,
  });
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
        label + ': ' + ((await directoryBytes(path)) / MIB).toFixed(2) + ' MiB',
    ),
  );
  const journalHealth = (() => {
    try {
      return diagnosticEvidence(options.journalHealth?.() ?? null);
    } catch {
      return null;
    }
  })();
  const generatedAt = new Date().toISOString();
  const pack = (): Promise<Uint8Array> => {
    for (const [source, stats] of Object.entries(sources)) {
      const logs = entries.filter((entry) => entry.source === source);
      const ranges = logs.flatMap((entry) => (entry.coverage ? [entry.coverage] : []));
      stats.coverage = ranges.length
        ? timeRange(
            Math.min(...ranges.map((range) => Date.parse(range.firstAt))),
            Math.max(...ranges.map((range) => Date.parse(range.lastAt))),
          )
        : null;
      stats.filesCoverage = logs.map(({ path, coverage, coverageBasis, journalRetention }) => ({
        path,
        coverage: coverage ?? null,
        ...(coverageBasis ? { coverageBasis } : {}),
        ...(journalRetention ? { journalRetention } : {}),
      }));
    }
    const files: AsyncZippable = {
      'snapshot.json': strToU8(JSON.stringify(snapshot, null, 2)),
      'storage-summary.txt': strToU8(sizes.join('\n') + '\n'),
      'manifest.json': strToU8(
        JSON.stringify(
          diagnosticEvidence({
            schema: 'mizar-support-bundle/4',
            generatedAt,
            appVersion: options.appVersion ?? process.env.MIZAR_APP_VERSION ?? null,
            windowDays: 3,
            sources,
            journalHealth,
            warnings,
          }),
          null,
          2,
        ),
      ),
    };
    for (const entry of entries)
      files[entry.path] = entry.stored ? [entry.data, { level: 0 }] : entry.data;
    return compress(files);
  };
  let archive = await pack();
  if (archive.length > maxZipBytes) {
    // Drop the oldest logs/ and obs/ files proportionally to the overshoot, then retry once.
    const trimmable = entries
      .filter((entry) => entry.path.startsWith('logs/') || entry.path.startsWith('obs/'))
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    let kept = trimmable.reduce((sum, entry) => sum + entry.data.length, 0);
    const target = (kept * maxZipBytes * 0.9) / archive.length;
    for (const entry of trimmable) {
      if (kept <= target) break;
      kept -= entry.data.length;
      entries.splice(entries.indexOf(entry), 1);
      const stats = sources[entry.source];
      stats.files--;
      stats.bytes -= entry.rawBytes;
      stats.truncated = true;
      finishStats(stats);
    }
    warnings.push('trimmed_for_size');
    archive = await pack();
    if (archive.length > maxZipBytes) throw new Error('support_bundle_too_large');
  }
  const path = join(directory, exportId + '.zip');
  const temporary = path + '.tmp';
  await writeFile(temporary, archive, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
  return { exportId, path };
}
