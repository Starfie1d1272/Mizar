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
};
type Sample = { time: string; monotonicMs: number; sequence: number; evidence: unknown };

export class PerformanceWindow {
  private readonly ring: { sample: Sample; bytes: number }[] = [];
  private bytes = 0;
  private lastSample = -Infinity;
  private closed = false;
  constructor(
    private readonly journal: SessionJournal,
    private readonly now: () => number,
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
    if (!this.closed) this.journal.record('performance_anomaly', { reason, correlation });
  }
  tick(): void {
    this.prune(this.now());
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
      writeError: null,
      closed: this.closed,
    };
  }
  async flush(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
}
