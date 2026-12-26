import { constants } from 'node:fs';
import { open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { PROGRAM_SCENES } from '@mizar/protocol/program-scenes';
import { obsBrowserInputName } from './desired-state.js';
import {
  OBS_CAPTURE_LOG_NAMES,
  scanCapture,
  type ObsNativeLogEvent,
} from './native-capture-log.js';
import { readObsNativeProcesses, type ObsNativeProcess } from './native-process.js';
import { redactDiagnosticText } from '../infrastructure/logging/redact-diagnostic-text.js';

const limits = {
  scanBytes: 8 * 1024 * 1024,
  relatedLogBytes: 25 * 1024 * 1024,
  relatedTotalBytes: 64 * 1024 * 1024,
};
const relatedNames = [
  ...OBS_CAPTURE_LOG_NAMES,
  ...PROGRAM_SCENES.flatMap(({ id }) => [obsBrowserInputName(id), `Mizar · ${id} · Program`]),
];
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

/** Single-line summaries are capped at `limit`; whole-log export passes `Infinity`. */
export function redactObsNativeText(text: string, limit = 320): string {
  return redactDiagnosticText(
    text.replace(/^.*\bstream[_-]?key["']?\s*[:=].*$/gim, '[credential-bearing line redacted]'),
    Infinity,
  )
    .replace(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\[(?:game|window|monitor)-capture:.*?\]\s*/gi, '[capture] ')
    .replace(/(['"])[^'"\r\n]*\1/g, '[quoted value]')
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\r\n,;)]*/gi, '[path]')
    .replace(/\/(?:home|Users|tmp|var|etc)\/[^\s,;)]*/g, '[path]')
    .replace(
      /^((?:hook_direct:\s*)?could not open process:\s*)(.*?)(\s+\(-?\d+\))?$/i,
      (_match, prefix: string, executable: string, suffix: string | undefined) =>
        prefix +
        (/^(?:cs2|obs32|obs64)\.exe$/i.test(executable) ? executable : '[executable]') +
        (suffix ?? ''),
    )
    .replace(/^(cannot capture )(.+)( due to being blacklisted)$/i, '$1[executable]$3')
    .replace(/(?<![\p{L}\p{N}\p{M}_.-])[\p{L}\p{N}\p{M}_.-]+\.exe\b/giu, (executable) =>
      /^(?:cs2|obs32|obs64)\.exe$/i.test(executable) ? executable : '[executable]',
    )
    .slice(0, limit);
}
interface LogEvidence {
  sessionStartedAt: string;
  processAssociation: 'time_correlated' | 'unverified';
  processPid: number | null;
  timestampStatus: 'ordered' | 'uncertain';
  scan: { missingByteRange: [number, number] | null; reasons: string[] };
  latestCaptureEvent: ObsNativeLogEvent | null;
  latestCaptureFailure: ObsNativeLogEvent | null;
}

interface RelatedObsLogFile {
  name: string;
  status: string;
  sourceBytes: number;
  readBytes: number;
  sessionStartedAt: string;
  modifiedAt: string;
}

export interface ObsNativeEvidence {
  collectionStatus: 'available' | 'unsupported' | 'timeout' | 'failed';
  processStatus: 'available' | 'failed' | 'unavailable';
  processes: Omit<ObsNativeProcess, 'executablePath'>[];
  roots: { location: 'appdata_candidate' | 'portable_process'; logs: LogEvidence[] }[];
  errors: { phase: string; code: string | null }[];
  relatedLogFiles?: RelatedObsLogFile[];
}

interface ObsNativeOptions {
  readonly platform?: NodeJS.Platform;
  readonly appData?: string;
  readonly now?: () => number;
  readonly readProcesses?: () => Promise<readonly ObsNativeProcess[]>;
  readonly budgetMs?: number;
  readonly maxLogAgeMs?: number;
  readonly includeRelatedLogs?: boolean;
  readonly retainRelatedLog?: (source: {
    name: string;
    handle: FileHandle;
    bytes: number;
    secrets: readonly string[];
  }) => Promise<void>;
}

/** Resolve a fixed OBS entry once, without accepting redirected directories or files. */
async function fixedPath(path: string, base = dirname(path)): Promise<string> {
  if (!isAbsolute(base)) throw new Error('obs_native_relative_path');
  const resolvedBase = await realpath(base);
  const expected = join(resolvedBase, relative(base, path));
  const actual = await realpath(expected);
  const comparable = (value: string) =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  if (comparable(actual) !== comparable(expected)) throw new Error('obs_native_redirected_path');
  return actual;
}

async function openFile(path: string) {
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('obs_native_not_regular_file');
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readText(handle: FileHandle, size: number) {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return { text: buffer.toString('utf8', 0, offset), bytes: offset };
}

async function readConfig(root: string, ...parts: string[]) {
  try {
    const path = await fixedPath(join(root, ...parts), root);
    const { handle, stat } = await openFile(path);
    try {
      if (stat.size > 65536) throw new Error('obs_native_config_too_large');
      const { text, bytes } = await readText(handle, stat.size);
      if (bytes !== stat.size) throw new Error('obs_native_config_changed');
      return text.replace(/^\uFEFF/, '');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return '';
    throw error;
  }
}

const credential = /password|passwd|token|secret|credential|api[_-]?key|stream[_-]?key/i;
async function logCredentials(root: string) {
  const iniFiles = await Promise.all(
    ['global.ini', 'user.ini'].map((name) => readConfig(root, name)),
  );
  const profiles = new Map<string, string | undefined>();
  for (const ini of iniFiles)
    for (const section of ini.split(/^\s*\[/m)) {
      const name = /^(Basic(?:Window)?)\]/.exec(section)?.[1];
      if (name) profiles.set(name, /^\s*ProfileDir\s*=([^\r\n]*)/m.exec(section)?.[1]?.trim());
    }
  const profile = profiles.get('Basic') ?? profiles.get('BasicWindow');
  if (
    profile &&
    (!/^[^\\/:]{1,128}$/.test(profile) ||
      [...profile].some((char) => char.charCodeAt(0) < 32) ||
      profile === '.' ||
      profile === '..')
  )
    throw new Error('obs_native_invalid_profile');
  if (profile) iniFiles.push(await readConfig(root, 'basic', 'profiles', profile, 'basic.ini'));
  const secrets = new Set<string>();
  for (const ini of iniFiles) {
    for (const match of ini.matchAll(/^([^=\r\n]+)=([^\r\n]+)$/gm))
      if (credential.test(match[1]!)) secrets.add(match[2]!.trim());
  }
  const service = profile
    ? await readConfig(root, 'basic', 'profiles', profile, 'service.json')
    : '';
  const websocket = await readConfig(root, 'plugin_config', 'obs-websocket', 'config.json');
  const pending: unknown[] = [service, websocket].filter(Boolean).map((json) => JSON.parse(json));
  while (pending.length) {
    const record = pending.pop();
    if (!record || typeof record !== 'object') continue;
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string' && value && (credential.test(key) || key === 'key'))
        secrets.add(value);
      else if (value && typeof value === 'object') pending.push(value);
    }
  }
  return [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
}

async function logNames(root: string) {
  const directory = await opendir(await fixedPath(join(root, 'logs'), root));
  const names: string[] = [];
  try {
    for (let i = 0; i < 128; i++) {
      const entry = await directory.read();
      if (!entry) break;
      if (entry.isFile() && /^\d{4}-\d{2}-\d{2} \d{2}-\d{2}-\d{2}\.txt$/.test(entry.name))
        names.push(entry.name);
    }
  } finally {
    await directory.close();
  }
  return names.sort().reverse();
}

export async function collectObsNativeEvidence(
  options: ObsNativeOptions = {},
): Promise<ObsNativeEvidence> {
  const evidence: ObsNativeEvidence = {
    collectionStatus: 'available',
    processStatus: 'unavailable',
    processes: [],
    roots: [],
    errors: [],
  };
  if ((options.platform ?? process.platform) !== 'win32')
    return { ...evidence, collectionStatus: 'unsupported' };
  const now = (options.now ?? Date.now)();
  const budget = options.budgetMs ?? 7000;
  const deadline = performance.now() + budget;
  const expired = () => performance.now() >= deadline;
  const note = (phase: string, error: unknown) => {
    const code = errorCode(error);
    if (evidence.errors.length < 8)
      evidence.errors.push({ phase, code: code && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null });
  };
  async function collect() {
    const processes = await (options.readProcesses ?? readObsNativeProcesses)().catch((error) => {
      note('process_read', error);
      return null;
    });
    evidence.processStatus = processes ? 'available' : 'failed';
    const roots = new Map<
      string,
      { base: string; location: ObsNativeEvidence['roots'][number]['location'] }
    >();
    const appData = options.appData ?? process.env.APPDATA;
    if (appData)
      roots.set(join(appData, 'obs-studio'), { base: appData, location: 'appdata_candidate' });
    for (const p of processes?.slice(0, 8) ?? []) {
      const { executablePath, ...safeProcess } = p;
      evidence.processes.push(safeProcess);
      if (
        p.role !== 'obs' ||
        !executablePath ||
        !/^obs(?:64|32)\.exe$/i.test(basename(executablePath))
      )
        continue;
      const install = dirname(dirname(dirname(executablePath)));
      const markers = [
        'portable_mode',
        'obs_portable_mode',
        'portable_mode.txt',
        'obs_portable_mode.txt',
      ];
      const portable =
        p.portable === true ||
        (
          await Promise.all(
            markers.map((marker) => fixedPath(join(install, marker)).catch(() => null)),
          )
        ).some(Boolean);
      if (portable)
        roots.set(join(install, 'config', 'obs-studio'), {
          base: install,
          location: 'portable_process',
        });
    }
    let retainedBytes = 0;
    for (const [path, { base, location }] of [...roots].slice(0, 2)) {
      if (expired()) break;
      const result: ObsNativeEvidence['roots'][number] = { location, logs: [] };
      evidence.roots.push(result);
      try {
        const root = await fixedPath(path, base);
        const names = (await logNames(root)).slice(0, options.includeRelatedLogs ? 8 : 2);
        const secrets = options.includeRelatedLogs
          ? await logCredentials(root).catch((error) => {
              note('credential_context', error);
              return null;
            })
          : null;
        for (const [slot, name] of names.entries()) {
          if (expired()) break;
          const started = new Date(
            name.slice(0, 10) + 'T' + name.slice(11, 19).replaceAll('-', ':'),
          );
          if (!Number.isFinite(started.getTime())) continue;
          try {
            const { handle, stat } = await openFile(
              await fixedPath(join(root, 'logs', name), root),
            );
            let retained = false;
            try {
              if (
                stat.mtimeMs > now + 60000 ||
                now - stat.mtimeMs > (options.maxLogAgeMs ?? 86400000)
              )
                continue;
              const { text, bytes } = await readText(handle, Math.min(stat.size, limits.scanBytes));
              const matches = evidence.processes.filter(
                (p) =>
                  p.role === 'obs' &&
                  p.startedAt &&
                  Math.abs(Date.parse(p.startedAt) - started.getTime()) < 10000,
              );
              const { oversized, ...capture } = scanCapture(text, started, stat.mtimeMs);
              result.logs.push({
                ...capture,
                sessionStartedAt: started.toISOString(),
                processAssociation: matches.length === 1 ? 'time_correlated' : 'unverified',
                processPid: matches.length === 1 ? matches[0]!.pid : null,
                scan: {
                  missingByteRange: bytes < stat.size ? [bytes, stat.size] : null,
                  reasons: oversized ? ['oversized_lines'] : [],
                },
              });
              if (!options.includeRelatedLogs || expired()) continue;
              const id = `root-${evidence.roots.length - 1}-${slot}`;
              const file: RelatedObsLogFile = {
                name: `obs/${id}.log`,
                status: 'snapshot_export_unavailable',
                sourceBytes: stat.size,
                readBytes: 0,
                sessionStartedAt: started.toISOString(),
                modifiedAt: stat.mtime.toISOString(),
              };
              (evidence.relatedLogFiles ??= []).push(file);
              if (!secrets) file.status = 'credential_context_unreadable';
              else if (
                stat.size > limits.relatedLogBytes ||
                retainedBytes + stat.size > limits.relatedTotalBytes
              )
                file.status = 'source_exceeds_budget';
              else if (
                !relatedNames.some(
                  (source) => text.includes(`: '${source}']`) || text.includes(`: "${source}"]`),
                )
              )
                file.status = 'mizar_association_not_established';
              else if (options.retainRelatedLog) {
                await options.retainRelatedLog({ name: id, handle, bytes: stat.size, secrets });
                retained = true;
                retainedBytes += stat.size;
                file.readBytes = stat.size;
                file.status = 'snapshot_handle_retained';
              }
            } finally {
              if (!retained) await handle.close();
            }
          } catch (error) {
            note('log_read', error);
          }
        }
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') note('logs_read', error);
      }
    }
    return expired() ? { ...evidence, collectionStatus: 'timeout' as const } : evidence;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    collect().catch((error) => {
      note('collector', error);
      return { ...evidence, collectionStatus: 'failed' as const };
    }),
    new Promise<ObsNativeEvidence>((resolve) => {
      timer = setTimeout(
        () => resolve({ ...structuredClone(evidence), collectionStatus: 'timeout' }),
        budget,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
