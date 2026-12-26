import type { RuntimeReduceResult } from '@mizar/core/runtime';
import type { LiveSnapshotV1 } from '@mizar/protocol/output';
import type { MatchContextBinding } from '../match-context/index.js';
import type { ExactSource } from '../match-context/rivalhub-source.js';
import type { ProgramCommitResult } from '../runtime/program-runtime.js';
import type { ProjectionBundle } from '../projections/projection-coordinator.js';
import { createLatestWinsConsumer, type LatestWinsConsumer } from '../runtime/latest-wins.js';
import {
  buildReliableEventV2,
  extractMapRosterSnapshot,
  liveSnapshotBlockedReason,
  plannedMapForStart,
  projectLiveSnapshotV1,
  type LiveSnapshotBlockedReason,
  type MapRosterSnapshot,
} from './projector.js';
import type { ReliableEventSink } from './reliable-delivery.js';
import type { ReliableOutbox, ReliableOutboxRecord } from './reliable-outbox.js';

export interface LiveSnapshotStatus {
  readonly snapshot: LiveSnapshotV1 | null;
  readonly blockedReason:
    | LiveSnapshotBlockedReason
    | 'projection_unavailable'
    | 'output_unavailable'
    | 'output_quarantined'
    | 'snapshot_projection_failed'
    | null;
}

export interface LiveSnapshotConsumer {
  send(snapshot: LiveSnapshotV1): Promise<void>;
  getSendDelayMs?(snapshot: LiveSnapshotV1): number;
}

export interface OutputServiceOptions {
  readonly outbox?: ReliableOutbox;
  readonly sink?: ReliableEventSink;
  readonly liveSink?: LiveSnapshotConsumer;
  readonly now?: () => Date;
  readonly exactSource?: (terminal?: boolean) => ExactSource | undefined;
  readonly isActiveOnlineBinding?: (binding: MatchContextBinding) => boolean;
  readonly onDiagnostic?: (code: string) => void;
  readonly onOutboxLoadError?: (error: unknown) => void;
}

const FLUSH_INTERVAL_MS = 2_000;

export class OutputService {
  private readonly consumers = new Map<LatestWinsConsumer<LiveSnapshotV1>, boolean>();
  private readonly mapRosterCache = new Map<string, MapRosterSnapshot>();
  private readonly outbox: ReliableOutbox | undefined;
  private readonly sink: ReliableEventSink | undefined;
  private readonly now: () => Date;
  private bundle: ProjectionBundle | undefined;
  private binding: MatchContextBinding | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private trialQuarantined = false;
  private outboxLoadFailed = false;
  private lastMatchStartedScope: string | undefined;
  private lastMapStartedScope: string | undefined;

  constructor(private readonly options: OutputServiceOptions = {}) {
    this.outbox = options.outbox;
    this.sink = options.sink;
    this.now = options.now ?? (() => new Date());
    if (options.liveSink) this.subscribe(options.liveSink, true);
  }

  async start(): Promise<void> {
    if (this.closed) return;
    if (this.outbox) {
      try {
        await this.outbox.load();
      } catch (error) {
        this.outboxLoadFailed = true;
        this.options.onOutboxLoadError?.(error);
      }
    }
    if (this.outbox?.isReady() && this.sink && !this.timer) {
      this.timer = setInterval(() => {
        void this.flushOutbox();
      }, FLUSH_INTERVAL_MS);
      this.timer.unref();
      void this.flushOutbox();
    }
  }

  private async flushOutbox(): Promise<void> {
    if (this.closed || !this.outbox?.isReady() || !this.sink) return;
    try {
      await this.outbox.flush(this.sink, this.now());
    } catch {
      // Retry on next interval; never block local projection.
    }
  }

  async setQuarantined(value: boolean): Promise<void> {
    this.trialQuarantined = value;
    if (value) for (const consumer of this.consumers.keys()) consumer.discardPending();
  }

  setBinding(binding: MatchContextBinding | undefined): void {
    this.binding = binding;
    this.offerLive();
    if (this.bundle) {
      this.updateMapRosterCache(this.bundle, this.binding);
      this.enqueueConfirmedMapEnded(this.bundle, this.binding, this.now().toISOString());
    }
  }

  setCurrent(bundle: ProjectionBundle | undefined, binding?: MatchContextBinding): void {
    this.bundle = bundle;
    if (binding !== undefined) this.binding = binding;
    this.offerLive();
    if (bundle) {
      this.updateMapRosterCache(bundle, this.binding);
      this.enqueueConfirmedMapEnded(bundle, this.binding, this.now().toISOString());
    }
  }

  afterRuntimeMutation(
    result: RuntimeReduceResult | ProgramCommitResult,
    bundle: ProjectionBundle,
    binding?: MatchContextBinding,
  ): void {
    this.bundle = bundle;
    if (binding !== undefined) this.binding = binding;
    this.offerLive();

    const activeBinding = this.binding;
    this.updateMapRosterCache(bundle, activeBinding);
    const observedAt =
      result.state.programTelemetry?.receive.receivedAt ??
      result.transitions[0]?.at.utc ??
      this.now().toISOString();
    this.enqueueConfirmedMapEnded(bundle, activeBinding, observedAt);

    if (this.closed || this.trialQuarantined || !this.outbox?.isReady()) return;
    if (!this.isEligibleForStartEnqueue(bundle, activeBinding)) return;

    const source = this.captureSource(bundle, activeBinding);
    if (!source) return;
    const cursor = bundle.program.cursor;
    const matchScope = JSON.stringify([
      source.matchId,
      source.producerInstanceId,
      source.liveSessionId,
      source.authorityRevision,
    ]);
    const enqueueKind = (kind: 'match_started' | 'map_started') => {
      try {
        const event = buildReliableEventV2({
          kind,
          bundle,
          binding: activeBinding,
          observedAt,
          authorityRevision: source.authorityRevision,
        });
        if (!event) return false;
        this.outbox!.enqueue(event, this.now());
        // Both insert and an existing SQLite key confirm that the event is queued.
        return true;
      } catch {
        this.options.onDiagnostic?.('event_projection_failed');
        return false;
      }
    };

    const { program } = bundle;
    const plannedMap = plannedMapForStart(program, activeBinding);
    if (!plannedMap) return;
    const liveEligible = liveSnapshotBlockedReason(bundle, activeBinding) === null;
    const matchedWarmup = program.map.phase === 'warmup' && program.status.identity === 'matched';
    if (
      program.series?.status === 'live' &&
      (liveEligible || matchedWarmup) &&
      this.lastMatchStartedScope !== matchScope &&
      enqueueKind('match_started')
    ) {
      this.lastMatchStartedScope = matchScope;
    }

    const scope = JSON.stringify([
      matchScope,
      cursor.mapEpoch,
      plannedMap.mapId,
      plannedMap.mapName,
    ]);
    if (
      program.map.phase === 'live' &&
      liveEligible &&
      this.lastMapStartedScope !== scope &&
      enqueueKind('map_started')
    ) {
      this.lastMapStartedScope = scope;
    }

    void this.flushOutbox();
  }

  private mapCacheKey(bundle: ProjectionBundle, matchId: string): string | undefined {
    if (!bundle.program.map.name) return undefined;
    return `${matchId}:${bundle.program.cursor.liveSessionId ?? ''}:${bundle.program.cursor.mapEpoch}:${bundle.program.map.name}`;
  }

  private updateMapRosterCache(
    bundle: ProjectionBundle,
    binding: MatchContextBinding | undefined,
  ): void {
    if (
      !binding ||
      binding.origin !== 'online' ||
      binding.context.competition === null ||
      bundle.program.match?.matchId !== binding.context.matchId ||
      bundle.program.status.identity === 'mismatch' ||
      !bundle.telemetryEligibleForMatch ||
      bundle.program.status.telemetry !== 'fresh' ||
      (bundle.program.map.phase !== 'live' && bundle.program.map.phase !== 'gameover')
    )
      return;
    const key = this.mapCacheKey(bundle, binding.context.matchId);
    if (!key) return;
    const roster = extractMapRosterSnapshot(bundle);
    if (!roster.lineupSteam64.length && !roster.players.length) return;
    const existing = this.mapRosterCache.get(key);
    if (roster.lineupSteam64.length === 10 || !existing || existing.lineupSteam64.length < 10) {
      this.mapRosterCache.delete(key);
      this.mapRosterCache.set(key, {
        lineupSteam64: roster.lineupSteam64.length
          ? roster.lineupSteam64
          : (existing?.lineupSteam64 ?? []),
        players: roster.players.length ? roster.players : (existing?.players ?? []),
        ...(roster.scoreCT !== undefined && roster.scoreT !== undefined
          ? { scoreCT: roster.scoreCT, scoreT: roster.scoreT }
          : existing?.scoreCT !== undefined && existing?.scoreT !== undefined
            ? { scoreCT: existing.scoreCT, scoreT: existing.scoreT }
            : {}),
      });
      if (this.mapRosterCache.size > 32) {
        const oldest = this.mapRosterCache.keys().next().value;
        if (oldest !== undefined) this.mapRosterCache.delete(oldest);
      }
    }
  }

  private enqueueConfirmedMapEnded(
    bundle: ProjectionBundle,
    binding: MatchContextBinding | undefined,
    observedAt: string,
  ): void {
    if (this.closed || this.trialQuarantined || !this.outbox?.isReady()) return;
    if (
      !binding ||
      binding.origin !== 'online' ||
      binding.context.competition === null ||
      bundle.program.match?.matchId !== binding.context.matchId ||
      bundle.program.status.identity === 'mismatch' ||
      !bundle.telemetryEligibleForMatch ||
      bundle.program.cursor.liveSessionId === null
    )
      return;
    if (this.options.isActiveOnlineBinding && !this.options.isActiveOnlineBinding(binding)) return;

    const key = this.mapCacheKey(bundle, binding.context.matchId);
    const cached = key ? this.mapRosterCache.get(key) : undefined;
    const currentRoster = bundle.program.map.name ? extractMapRosterSnapshot(bundle) : undefined;
    const roster =
      currentRoster && (currentRoster.lineupSteam64.length === 10 || !cached)
        ? currentRoster
        : (cached ?? currentRoster);
    const source = this.captureSource(bundle, binding, true);
    if (!source) return;
    try {
      const event = buildReliableEventV2({
        kind: 'map_ended',
        bundle,
        binding,
        observedAt,
        authorityRevision: source.authorityRevision,
        ...(roster ? { roster } : {}),
      });
      if (event && this.outbox.enqueue(event, this.now())) void this.flushOutbox();
    } catch {
      this.options.onDiagnostic?.('event_projection_failed');
    }
  }

  private captureSource(
    bundle: ProjectionBundle,
    binding: MatchContextBinding | undefined,
    terminal = false,
  ): ExactSource | undefined {
    const source = this.options.exactSource?.(terminal);
    const cursor = bundle.program.cursor;
    return source &&
      source.matchId === binding?.context.matchId &&
      source.competitionId === binding.context.competition?.competitionId &&
      source.producerInstanceId === cursor.producerInstanceId &&
      source.liveSessionId === cursor.liveSessionId
      ? source
      : undefined;
  }

  private isEligibleForStartEnqueue(
    bundle: ProjectionBundle,
    binding: MatchContextBinding | undefined,
  ): boolean {
    if (!binding || binding.origin !== 'online' || binding.context.competition === null)
      return false;
    if (binding.freshness !== 'fresh' || bundle.program.status.context !== 'fresh') return false;
    if (bundle.program.match?.matchId !== binding.context.matchId) return false;
    if (bundle.program.status.telemetry !== 'fresh') return false;
    if (bundle.program.status.identity === 'mismatch') return false;
    if (!bundle.telemetryEligibleForMatch) return false;
    if (this.options.isActiveOnlineBinding && !this.options.isActiveOnlineBinding(binding))
      return false;
    return true;
  }

  currentStatus(includeRadar = false): LiveSnapshotStatus {
    return this.projectCurrent(includeRadar, this.now().toISOString());
  }

  private projectCurrent(includeRadar: boolean, producedAt: string): LiveSnapshotStatus {
    if (this.closed) return { snapshot: null, blockedReason: 'output_unavailable' };
    if (this.trialQuarantined) return { snapshot: null, blockedReason: 'output_quarantined' };
    if (!this.bundle) return { snapshot: null, blockedReason: 'projection_unavailable' };
    const blocked = liveSnapshotBlockedReason(this.bundle, this.binding);
    if (blocked) return { snapshot: null, blockedReason: blocked };
    try {
      const snapshot = projectLiveSnapshotV1({
        bundle: this.bundle,
        binding: this.binding,
        producedAt,
        includeRadar,
      });
      return snapshot
        ? { snapshot, blockedReason: null }
        : { snapshot: null, blockedReason: 'projection_unavailable' };
    } catch {
      return { snapshot: null, blockedReason: 'snapshot_projection_failed' };
    }
  }

  current(includeRadar = false): LiveSnapshotV1 | null {
    return this.currentStatus(includeRadar).snapshot;
  }

  subscribe(consumer: LiveSnapshotConsumer, includeRadar = false): () => void {
    const wrapped = createLatestWinsConsumer<LiveSnapshotV1>({
      id: 'live-snapshot',
      send: (snapshot) => consumer.send(snapshot),
      getSendDelayMs: (snapshot) => consumer.getSendDelayMs?.(snapshot) ?? 0,
    });
    this.consumers.set(wrapped, includeRadar);
    const snapshot = this.current(includeRadar);
    if (snapshot) wrapped.offer(snapshot);
    return () => {
      this.consumers.delete(wrapped);
      void wrapped.close();
    };
  }

  private offerLive(): void {
    if (this.closed || this.trialQuarantined || !this.consumers.size) return;
    const producedAt = this.now().toISOString();
    const snapshots = new Map<boolean, LiveSnapshotV1 | null>();
    for (const [consumer, includeRadar] of this.consumers) {
      if (!snapshots.has(includeRadar)) {
        snapshots.set(includeRadar, this.projectCurrent(includeRadar, producedAt).snapshot);
      }
      const snapshot = snapshots.get(includeRadar);
      if (snapshot) consumer.offer(snapshot);
      else consumer.discardPending();
    }
  }

  async retry(): Promise<void> {
    await this.flushOutbox();
  }

  isReliableAvailable(): boolean {
    return !this.closed && !this.outboxLoadFailed && (this.outbox?.isReady() ?? false);
  }

  isPersistenceConfirmed(): boolean {
    return this.isReliableAvailable();
  }

  getReliableRecords(): readonly ReliableOutboxRecord[] {
    return this.outbox?.records() ?? [];
  }

  stopDelivery(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const consumer of this.consumers.keys()) void consumer.close();
    this.consumers.clear();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopDelivery();
    await this.outbox?.close();
  }
}
