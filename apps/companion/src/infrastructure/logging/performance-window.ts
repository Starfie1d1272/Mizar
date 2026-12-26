import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { SessionJournal } from './session-journal.js';
import { diagnosticEvidence, diagnosticValue } from './diagnostic-value.js';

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
  maxReasons: 32,
  maxQueuedWrites: 4,
};
const gzipAsync = promisify(gzip);
type Sample = { time: string; monotonicMs: number; sequence: number; evidence: unknown };
type Incident = {
  path: string;
  startedAt: string;
  endMs: number;
  hardEndMs: number;
  reasons: { reason: string; correlation: unknown; monotonicMs: number; time: string }[];
  omittedReasons: number;
  pre: Sample[];
  post: Sample[];
  postBytes: number;
};

export class PerformanceWindow {
  private readonly ring: { sample: Sample; bytes: number }[] = [];
  private bytes = 0;
  private lastSample = -Infinity;
  private closed = false;
  private incident: Incident | undefined;
  private writes: Promise<void> = Promise.resolve();
  private queuedWrites = 0;
  private droppedWrites = 0;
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
      if (value.monotonicMs >= incident.endMs) this.finishIncident(true);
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
    const incident = this.incident;
    if (incident) {
      if (incident.reasons.length < PERFORMANCE_WINDOW_LIMITS.maxReasons)
        incident.reasons.push(this.reasonEntry(reason, correlation, now));
      else incident.omittedReasons++;
      incident.endMs = Math.min(
        incident.hardEndMs,
        Math.max(incident.endMs, now + PERFORMANCE_WINDOW_LIMITS.postMs),
      );
      return;
    }
    this.prune(now);
    const entry = this.reasonEntry(reason, correlation, now);
    const created: Incident = {
      path: join(
        this.logsDirectory,
        'incidents',
        'incident-' +
          entry.time.replace(/[:.]/g, '-') +
          '-' +
          randomUUID().slice(0, 8) +
          '.json.gz',
      ),
      startedAt: entry.time,
      endMs: now + PERFORMANCE_WINDOW_LIMITS.postMs,
      hardEndMs: now + PERFORMANCE_WINDOW_LIMITS.maxIncidentMs,
      reasons: [entry],
      omittedReasons: 0,
      pre: this.ring.map(({ sample }) => sample),
      post: [],
      postBytes: 0,
    };
    this.incident = created;
    // Crash evidence: the pre-trigger context is durable immediately, then overwritten when complete.
    this.enqueue(created, true);
  }
  private reasonEntry(reason: string, correlation: unknown, monotonicMs: number) {
    return {
      reason,
      correlation: diagnosticValue(correlation),
      monotonicMs,
      time: new Date().toISOString(),
    };
  }
  private finishIncident(complete: boolean): void {
    const incident = this.incident;
    this.incident = undefined;
    if (incident) this.enqueue(incident, !complete);
  }
  /** Freeze the content now; compression and disk work run later in order. */
  private enqueue(incident: Incident, postIncomplete: boolean): void {
    if (this.queuedWrites >= PERFORMANCE_WINDOW_LIMITS.maxQueuedWrites) {
      this.droppedWrites++;
      return;
    }
    const samples = [...incident.pre, ...incident.post];
    const payload = {
      schema: 'mizar-performance-incident/1',
      startedAt: incident.startedAt,
      endedAt: new Date().toISOString(),
      postIncomplete,
      sampleInterval: {
        firstMonotonicMs: samples[0]?.monotonicMs ?? null,
        lastMonotonicMs: samples.at(-1)?.monotonicMs ?? null,
      },
      reasons: [...incident.reasons],
      omittedReasons: incident.omittedReasons,
      preSamples: incident.pre,
      postSamples: [...incident.post],
    };
    const path = incident.path;
    this.queuedWrites++;
    this.writes = this.writes
      .then(() => this.persist(path, payload))
      .catch((error: unknown) => {
        this.writeError = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.queuedWrites--;
      });
  }
  private async persist(path: string, payload: unknown): Promise<void> {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true });
    const data = await gzipAsync(JSON.stringify(diagnosticEvidence(payload)), { level: 6 });
    const files: { path: string; size: number; mtimeMs: number }[] = [];
    for (const name of await readdir(directory)) {
      const file = join(directory, name);
      if (!name.endsWith('.json.gz') || file === path) continue;
      const info = await stat(file).catch(() => undefined);
      if (info?.isFile()) files.push({ path: file, size: info.size, mtimeMs: info.mtimeMs });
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
    if (total > PERFORMANCE_WINDOW_LIMITS.incidentDirectoryBytes) {
      this.droppedWrites++;
      return;
    }
    const temporary = path + '.tmp';
    await writeFile(temporary, data, { mode: 0o600 });
    await rename(temporary, path);
  }
  tick(): void {
    const now = this.now();
    this.prune(now);
    if (this.incident && now >= this.incident.endMs) this.finishIncident(true);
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
      droppedWrites: this.droppedWrites,
      queuedWrites: this.queuedWrites,
      activeIncident: this.incident !== undefined,
      closed: this.closed,
    };
  }
  async flush(): Promise<void> {
    this.finishIncident(false);
    await this.writes;
  }
  async close(): Promise<void> {
    this.writeError = null;
    await this.flush();
    this.closed = true;
  }
}
