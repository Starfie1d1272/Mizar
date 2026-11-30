import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { SessionJournal } from './session-journal.js';
import { diagnosticValue } from './diagnostic-value.js';

/** A fixed technical selection; never copy auth, player names, chat or unknown payload fields. */
export function selectedGsiContext(payload: Record<string, unknown>) {
  const record = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const fields = (value: unknown, keys: string[]) => {
    const source = record(value);
    return Object.fromEntries(
      keys.flatMap<[string, string | number]>((key) => {
        const value = source[key];
        if (typeof value === 'number' && Number.isFinite(value)) return [[key, value]];
        if (typeof value === 'string') return [[key, value.slice(0, 128)]];
        return [];
      }),
    );
  };
  const players = Object.entries(record(payload.allplayers));
  return {
    map: fields(payload.map, ['name', 'phase', 'round']),
    round: fields(payload.round, ['phase', 'bomb']),
    countdown: fields(payload.phase_countdowns, ['phase', 'phase_ends_in']),
    bomb: fields(payload.bomb, ['state', 'position', 'countdown', 'player']),
    players: players.slice(0, 16).map(([id, value]) => ({
      id: id.slice(0, 128),
      ...fields(value, ['position', 'team', 'observer_slot']),
      state: fields(record(value).state, ['health', 'armor', 'flashed', 'smoked', 'burning']),
    })),
    omittedPlayers: Math.max(0, players.length - 16),
    stringLimit: 128,
  };
}

export const PERFORMANCE_WINDOW_LIMITS = {
  sampleMs: 250,
  preMs: 30000,
  ringBytes: 1024 * 1024,
  sampleBytes: 12 * 1024,
  postMs: 10000,
  maxIncidentMs: 30000,
  postBytes: 1024 * 1024,
  incidentDirectoryBytes: 16 * 1024 * 1024,
};
const gzipAsync = promisify(gzip);
type Incident = {
  startedAt: string;
  firstTriggerMs: number;
  endMs: number;
  hardEndMs: number;
  reasons: { reason: string; correlation: unknown; monotonicMs: number; time: string }[];
  pre: Sample[];
  post: Sample[];
  postBytes: number;
};
type Sample = { time: string; monotonicMs: number; sequence: number; evidence: unknown };

export class PerformanceWindow {
  private readonly ring: { sample: Sample; bytes: number }[] = [];
  private bytes = 0;
  private lastSample = -Infinity;
  private closed = false;
  private incident: Incident | undefined;
  private writes: Promise<void> = Promise.resolve();
  private writeError: string | null = null;
  constructor(
    private readonly journal: SessionJournal,
    private readonly now: () => number,
    private readonly logsDirectory?: string,
  ) {}
  shouldSample(monotonicMs: number): boolean {
    return !this.closed && monotonicMs - this.lastSample >= PERFORMANCE_WINDOW_LIMITS.sampleMs;
  }
  sample(value: Sample): void {
    if (!this.shouldSample(value.monotonicMs)) return;
    const sample = diagnosticValue(value) as Sample;
    const bytes = Buffer.byteLength(JSON.stringify(sample));
    if (bytes > PERFORMANCE_WINDOW_LIMITS.sampleBytes) return;
    this.lastSample = value.monotonicMs;
    this.ring.push({ sample, bytes });
    this.bytes += bytes;
    this.prune(value.monotonicMs);
    const incident = this.incident;
    if (incident) {
      if (incident.postBytes + bytes <= PERFORMANCE_WINDOW_LIMITS.postBytes) {
        incident.post.push(sample);
        incident.postBytes += bytes;
      }
      if (value.monotonicMs >= incident.endMs) this.finishIncident();
    }
  }
  private prune(now: number): void {
    while (
      this.ring.length &&
      (this.bytes > PERFORMANCE_WINDOW_LIMITS.ringBytes ||
        now - this.ring[0]!.sample.monotonicMs > PERFORMANCE_WINDOW_LIMITS.preMs)
    )
      this.bytes -= this.ring.shift()!.bytes;
  }
  trigger(reason: string, correlation: unknown = null): void {
    if (this.closed) return;
    this.journal.record('performance_anomaly', { reason, correlation });
    if (!this.logsDirectory) return;
    const now = this.now();
    const entry = {
      reason,
      correlation: diagnosticValue(correlation),
      monotonicMs: now,
      time: new Date().toISOString(),
    };
    const incident = this.incident;
    if (incident) {
      incident.reasons.push(entry);
      incident.endMs = Math.min(
        incident.hardEndMs,
        Math.max(incident.endMs, now + PERFORMANCE_WINDOW_LIMITS.postMs),
      );
      return;
    }
    this.prune(now);
    this.incident = {
      startedAt: entry.time,
      firstTriggerMs: now,
      endMs: now + PERFORMANCE_WINDOW_LIMITS.postMs,
      hardEndMs: now + PERFORMANCE_WINDOW_LIMITS.maxIncidentMs,
      reasons: [entry],
      pre: this.ring.map(({ sample }) => sample),
      post: [],
      postBytes: 0,
    };
  }
  private finishIncident(): void {
    const incident = this.incident;
    const directory = this.logsDirectory;
    this.incident = undefined;
    if (!incident || !directory) return;
    this.writes = this.writes.then(() =>
      this.persist(directory, incident).catch((error: unknown) => {
        this.writeError = error instanceof Error ? error.message : String(error);
      }),
    );
  }
  private async persist(logsDirectory: string, incident: Incident): Promise<void> {
    const directory = join(logsDirectory, 'incidents');
    await mkdir(directory, { recursive: true });
    const data = await gzipAsync(
      JSON.stringify({
        schema: 'mizar-performance-incident/1',
        startedAt: incident.startedAt,
        endedAt: new Date().toISOString(),
        reasons: incident.reasons,
        preSamples: incident.pre,
        postSamples: incident.post,
      }),
      { level: 6 },
    );
    const files: { path: string; size: number; mtimeMs: number }[] = [];
    for (const name of await readdir(directory)) {
      if (!name.endsWith('.json.gz')) continue;
      const path = join(directory, name);
      const info = await stat(path).catch(() => undefined);
      if (info?.isFile()) files.push({ path, size: info.size, mtimeMs: info.mtimeMs });
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = files.reduce((sum, file) => sum + file.size, 0) + data.length;
    for (const file of files) {
      if (total <= PERFORMANCE_WINDOW_LIMITS.incidentDirectoryBytes) break;
      try {
        await rm(file.path);
        total -= file.size;
      } catch {
        /* A locked old file is skipped; the remaining files are still pruned. */
      }
    }
    const stamp = incident.startedAt.replace(/[:.]/g, '-');
    await writeFile(
      join(directory, `incident-${stamp}-${randomUUID().slice(0, 8)}.json.gz`),
      data,
      { mode: 0o600, flag: 'wx' },
    );
  }
  tick(): void {
    const now = this.now();
    this.prune(now);
    if (this.incident && now >= this.incident.endMs) this.finishIncident();
  }
  snapshot() {
    this.tick();
    return this.ring.map(({ sample }) => sample);
  }
  health() {
    this.tick();
    return {
      samples: this.ring.length,
      bytes: this.bytes,
      pendingRecords: 0,
      writeError: this.writeError,
      activeIncident: this.incident !== undefined,
      closed: this.closed,
    };
  }
  async flush(): Promise<void> {
    this.finishIncident();
    await this.writes;
  }
  async close(): Promise<void> {
    this.writeError = null;
    await this.flush();
    this.closed = true;
  }
}
