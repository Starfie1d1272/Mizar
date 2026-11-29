import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_OBJECTIVE_CLOCK_LEASE_MS,
  createMapPlayerStatsAccumulator,
  createObjectiveTimingState,
  createInitialRuntimeState,
  getProgramSourceFreshness,
  reduceRuntime,
  type LiveSessionBinding,
  type MapExecutionResetReason,
  type RuntimeContinuityPolicy,
  type RuntimeDisposition,
  type RuntimeReduceResult,
  type ProgramSourceFreshness,
  type RuntimeState,
  type RuntimeTime,
  type RuntimeTransition,
  type TrustedProgramRoundEvents,
} from '@mizar/core/runtime';
import type { MatchContext } from '@mizar/core/match-context';
import {
  createIdentityResolver,
  identityEvidenceFromObservation,
  hasObservedLineupDifference,
  type IdentityResolution,
} from '@mizar/core/identity';
import {
  addSeriesProgressIssue,
  createSeriesProgress,
  hasSeriesExecutionFacts,
  isSeriesProgressCheckpointCompatible,
  makeSeriesProgressCheckpoint,
  refreshSeriesProgressMetadata,
  reconcileSeriesProgressResults,
  seriesCheckpointIdentity,
  syncSeriesProgress as reduceSeriesProgress,
  type OperatorCommand,
  type SeriesMapObservation,
  type SeriesProgress,
  type SeriesProgressCheckpointStore,
  type SeriesProgressEvent,
  type SeriesSideProof,
} from '@mizar/core/series-progress';
import type { TelemetryObservation } from '@mizar/core/telemetry';
import type { ContextOrigin } from '../match-context/index.js';
import type { CstvSourceHealth } from '../telemetry/cstv-source-manager.js';

export const PROGRAM_RUNTIME_RECENT_TRANSITIONS_MAX = 32;
export const PRODUCTION_RUNTIME_CONTINUITY_POLICY: RuntimeContinuityPolicy = Object.freeze({
  staleAfterMs: 20_000,
  objectiveClockLeaseMs: DEFAULT_OBJECTIVE_CLOCK_LEASE_MS,
});

export interface ProgramRuntimeOptions {
  readonly producerInstanceId: string;
  readonly liveSession?: LiveSessionBinding;
  readonly continuityPolicy?: RuntimeContinuityPolicy;
  readonly seriesProgressCheckpointStore?: SeriesProgressCheckpointStore;
  readonly onSeriesProgressDiagnostic?: (diagnostic: { readonly code: string }) => void;
}

export interface ProgramRuntimeSnapshot {
  readonly producerInstanceId: string;
  readonly sourceGeneration: number;
  readonly continuityPolicy: RuntimeContinuityPolicy;
  readonly current: RuntimeState;
  readonly seriesProgress: SeriesProgress | null;
  readonly identity: IdentityResolution;
  readonly telemetryEligibleForMatch: boolean;
  readonly lastDisposition?: RuntimeDisposition;
  readonly recentTransitions: readonly RuntimeTransition[];
}

export type ProgramCommitResult = RuntimeReduceResult & {
  readonly snapshot: ProgramRuntimeSnapshot;
};

export interface SeriesOperatorCommandResult {
  readonly ok: boolean;
  readonly progress: SeriesProgress | null;
  readonly code: 'series_unbound' | 'operator_bind_applied' | 'operator_bind_rejected';
  readonly snapshot: ProgramRuntimeSnapshot;
}

/** The sole Companion composition owner for the mutable Core RuntimeState. */
export class ProgramRuntime {
  private readonly continuityPolicy: RuntimeContinuityPolicy;
  private state: RuntimeState;
  private lastDisposition: RuntimeDisposition | undefined;
  private readonly recentTransitions: RuntimeTransition[] = [];
  private readonly seriesProgressCheckpointStore: SeriesProgressCheckpointStore | undefined;
  private readonly onSeriesProgressDiagnostic:
    ((diagnostic: { readonly code: string }) => void) | undefined;
  private readonly identityResolver = createIdentityResolver();
  private identityContext: MatchContext | undefined;
  private identityOrigin: ContextOrigin | undefined;
  private lastIdentityEvidence: { sourceGeneration: number; receiveSequence: number } | undefined;
  private identity: IdentityResolution = this.identityResolver.getResolution();
  private seriesContext: MatchContext | undefined;
  private seriesOrigin: ContextOrigin | undefined;
  private fixtureSeriesProgressActive = false;
  private transientSession = false;
  private seriesProgress: SeriesProgress | undefined;
  private seriesSideProof: SeriesSideProof | null = null;
  private readonly pendingSeriesEvents: SeriesProgressEvent[] = [];
  private restorePending = false;
  private deliveryRestoreAwaitingTelemetry = false;
  private priorMatchExecution: {
    readonly sourceGeneration: number;
    readonly mapEpoch: number;
  } | null = null;
  private consumedExecution: {
    readonly sourceGeneration: number;
    readonly mapEpoch: number;
  } | null = null;
  private fixtureTelemetrySuppressed = false;

  constructor(options: ProgramRuntimeOptions | string) {
    const normalizedOptions: ProgramRuntimeOptions =
      typeof options === 'string' ? { producerInstanceId: options } : options;
    this.continuityPolicy =
      normalizedOptions.continuityPolicy ?? PRODUCTION_RUNTIME_CONTINUITY_POLICY;
    this.seriesProgressCheckpointStore = normalizedOptions.seriesProgressCheckpointStore;
    this.onSeriesProgressDiagnostic = normalizedOptions.onSeriesProgressDiagnostic;
    this.state = createInitialRuntimeState(
      normalizedOptions.producerInstanceId,
      normalizedOptions.liveSession,
    );
  }

  bindContext(context: MatchContext | undefined, origin?: ContextOrigin): ProgramRuntimeSnapshot {
    if (this.identityContext !== context) {
      this.identityContext = context;
      this.lastIdentityEvidence = undefined;
      if (context) this.identityResolver.bind(context);
      else this.identityResolver.unbind();
    }
    this.identityOrigin = origin;
    this.commitFacts();
    return this.getSnapshot();
  }

  private commitFacts(): void {
    const context = this.identityContext;
    const cursor = this.state.programSource.lastAccepted;
    const generation = this.state.programSource.generation;
    const observation = this.state.programTelemetry;
    if (!context) this.identity = this.identityResolver.unbind();
    else if (!observation || !cursor || cursor.generation !== generation) {
      this.identityResolver.bind(context);
      this.identity = this.identityResolver.getResolution();
    } else {
      const isNew =
        !this.lastIdentityEvidence ||
        this.lastIdentityEvidence.sourceGeneration !== generation ||
        this.lastIdentityEvidence.receiveSequence !== cursor.sequence;
      const current = this.identityResolver.getResolution();
      if (
        (current.sourceGeneration !== generation || current.mapEpoch !== this.state.map.epoch) &&
        !isNew
      ) {
        this.identityResolver.bind(context);
        this.identity = this.identityResolver.getResolution();
      } else {
        this.identity = this.identityResolver.resolve(
          identityEvidenceFromObservation(observation, generation, this.state.map.epoch),
        );
        this.lastIdentityEvidence = {
          sourceGeneration: generation,
          receiveSequence: cursor.sequence,
        };
      }
    }
    const i = this.identity;
    const valid =
      (i.capabilities.identityDependentResult || hasObservedLineupDifference(i)) &&
      i.sourceGeneration === generation &&
      i.mapEpoch === this.state.map.epoch &&
      i.sideMapping.a !== 'unknown' &&
      i.sideMapping.b !== 'unknown' &&
      i.sideMapping.a !== i.sideMapping.b;
    const proof: SeriesSideProof | null = valid
      ? {
          sourceGeneration: generation,
          mapEpoch: this.state.map.epoch,
          ...(hasObservedLineupDifference(i) ? { displayOnly: true } : {}),
          a: i.sideMapping.a as 'CT' | 'T',
          b: i.sideMapping.b as 'CT' | 'T',
        }
      : null;
    this.synchronizeSeriesProgress(context, proof, this.identityOrigin);
  }

  /** Switch the sole runtime to a fresh isolated session; no telemetry survives. */
  resetSession(transient: boolean): ProgramRuntimeSnapshot {
    const previous = this.state;
    this.transientSession = transient;
    this.state = {
      ...createInitialRuntimeState(previous.producerInstanceId, {
        kind: 'bound',
        liveSessionId: randomUUID(),
      }),
      runtimeSeq: previous.runtimeSeq + 1,
      programSource: { kind: 'cs2-gsi', generation: previous.programSource.generation + 1 },
      objectiveTiming: createObjectiveTimingState(previous.programSource.generation + 1, 0),
    };
    this.lastDisposition = undefined;
    this.recentTransitions.length = 0;
    this.clearFixtureSeriesProgress();
    this.deliveryRestoreAwaitingTelemetry = false;
    this.priorMatchExecution = null;
    this.consumedExecution = null;
    this.restorePending = false;
    this.lastIdentityEvidence = undefined;
    this.commitFacts();
    return this.getSnapshot();
  }

  /** Restore identities only before the first observation; never restore telemetry or clocks. */
  restoreDeliveryContinuity(input: {
    readonly liveSessionId: string | null;
    readonly programSourceGeneration: number;
    readonly mapEpoch: number;
    readonly mapName: string | null;
  }): ProgramRuntimeSnapshot {
    if (this.state.runtimeSeq !== 0) throw new Error('runtime_already_started');
    this.deliveryRestoreAwaitingTelemetry = true;
    this.state = {
      ...this.state,
      liveSession:
        input.liveSessionId === null
          ? { kind: 'unbound' }
          : { kind: 'bound', liveSessionId: input.liveSessionId },
      programSource: { kind: 'cs2-gsi', generation: input.programSourceGeneration },
      map: { epoch: input.mapEpoch, ...(input.mapName === null ? {} : { name: input.mapName }) },
      playerStats: createMapPlayerStatsAccumulator(input.mapEpoch),
      objectiveTiming: createObjectiveTimingState(input.programSourceGeneration, input.mapEpoch),
    };
    this.commitFacts();
    return this.getSnapshot();
  }

  acceptObservation(observation: TelemetryObservation): ProgramCommitResult {
    this.fixtureTelemetrySuppressed = false;
    return this.apply({
      kind: 'program-telemetry',
      sourceGeneration: this.state.programSource.generation,
      observation,
    });
  }

  /** Accept only covered program events bound to the current GSI execution. */
  acceptTrustedRoundEvents(
    input: {
      readonly programSourceGeneration: number;
      readonly mapName: string;
      readonly events: TrustedProgramRoundEvents;
    },
    source: CstvSourceHealth<'program'>,
  ): ProgramCommitResult | undefined {
    if (
      this.state.programSource.lastAccepted?.generation !== this.state.programSource.generation ||
      this.state.programSource.generation !== input.programSourceGeneration ||
      this.state.map.epoch !== input.events.mapEpoch ||
      this.state.map.name !== input.mapName ||
      source.role !== 'program' ||
      source.generation !== input.events.source.generation ||
      source.mapName !== input.mapName
    )
      return undefined;
    const result = this.apply({ kind: 'program-round-events', events: input.events });
    return result.disposition.kind === 'accepted' ? result : undefined;
  }

  advanceProgramSourceGeneration(at: RuntimeTime): ProgramCommitResult {
    return this.apply({
      kind: 'advance-program-source-generation',
      nextGeneration: this.state.programSource.generation + 1,
      at,
    });
  }

  resetMapExecution(reason: MapExecutionResetReason, at: RuntimeTime): ProgramCommitResult {
    return this.apply({
      kind: 'reset-map-execution',
      reason,
      at,
    });
  }

  getCurrentState(): RuntimeState {
    return this.state;
  }

  /**
   * Advances SeriesProgress using the context and side proof resolved by this
   * runtime's fact commit.
   */
  private synchronizeSeriesProgress(
    context: MatchContext | undefined,
    sideProof: SeriesSideProof | null,
    origin?: ContextOrigin,
  ): SeriesProgress | null {
    const effectiveOrigin =
      origin ?? (this.fixtureSeriesProgressActive ? 'fixture' : this.seriesOrigin);
    const currentExecution = {
      sourceGeneration: this.state.programSource.generation,
      mapEpoch: this.state.map.epoch,
    };
    const previousConsumedCurrent =
      (this.consumedExecution !== null &&
        this.consumedExecution.sourceGeneration === currentExecution.sourceGeneration &&
        this.consumedExecution.mapEpoch === currentExecution.mapEpoch) ||
      (this.seriesProgress?.maps.some(
        (map) => map.executionMapEpoch === currentExecution.mapEpoch,
      ) ??
        false);

    if (context === undefined) {
      if (this.seriesContext !== undefined) {
        this.priorMatchExecution = previousConsumedCurrent ? currentExecution : null;
      }
      this.consumedExecution = null;
      if (this.fixtureSeriesProgressActive || this.seriesOrigin === 'fixture') {
        this.fixtureTelemetrySuppressed = false;
      }
      this.fixtureSeriesProgressActive = false;
      this.seriesOrigin = undefined;
      this.seriesContext = undefined;
      this.seriesProgress = undefined;
      this.seriesSideProof = null;
      this.pendingSeriesEvents.length = 0;
      this.restorePending = false;
      return null;
    }

    const matchChanged =
      this.seriesContext !== undefined &&
      (this.seriesContext.matchId !== context.matchId || this.seriesOrigin !== effectiveOrigin);
    if (matchChanged) {
      this.pendingSeriesEvents.length = 0;
      this.priorMatchExecution = previousConsumedCurrent ? currentExecution : null;
      this.consumedExecution = null;
      if (
        (this.fixtureSeriesProgressActive || this.seriesOrigin === 'fixture') &&
        effectiveOrigin !== 'fixture'
      ) {
        this.fixtureTelemetrySuppressed = false;
        this.fixtureSeriesProgressActive = false;
      }
    }

    this.seriesContext = context;
    this.seriesOrigin = effectiveOrigin;
    if (effectiveOrigin === 'fixture') {
      this.fixtureSeriesProgressActive = true;
    }

    let shouldPersist = false;
    if (this.seriesProgress === undefined || matchChanged) {
      let initial = createSeriesProgress(context);
      let checkpoint;
      if (!this.transientSession && effectiveOrigin !== 'fixture') {
        try {
          checkpoint = this.seriesProgressCheckpointStore?.load(seriesCheckpointIdentity(context));
        } catch {
          this.reportSeriesDiagnostic('checkpoint_read_failed');
        }
      }
      if (checkpoint !== undefined) {
        if (isSeriesProgressCheckpointCompatible(checkpoint, context)) {
          initial = checkpoint.progress;
          this.restorePending = true;
        } else {
          initial = addSeriesProgressIssue(initial, {
            code: 'checkpoint_incompatible',
            severity: 'warning',
            message:
              'Series Progress checkpoint 与当前 match identity 或 map plan 不兼容，已忽略。',
            mapOrder: null,
            mapEpoch: this.state.map.epoch,
          });
          shouldPersist = true;
          this.restorePending = false;
        }
      } else {
        if (!this.transientSession && effectiveOrigin !== 'fixture') {
          shouldPersist = true;
        }
        this.restorePending = false;
      }
      this.seriesProgress = initial;
    } else {
      const currentIdentity = makeSeriesProgressCheckpoint(this.seriesProgress).identity;
      const contextIdentity = seriesCheckpointIdentity(context);
      if (
        currentIdentity.matchId !== contextIdentity.matchId ||
        currentIdentity.format !== contextIdentity.format ||
        currentIdentity.entryAId !== contextIdentity.entryAId ||
        currentIdentity.entryBId !== contextIdentity.entryBId ||
        currentIdentity.mapPlanFingerprint !== contextIdentity.mapPlanFingerprint
      ) {
        const pristine = this.canUpdateSeriesPlan();
        if (pristine) {
          this.seriesProgress = createSeriesProgress(context);
        } else
          this.seriesProgress = addSeriesProgressIssue(this.seriesProgress, {
            code: 'context_result_conflict',
            severity: 'warning',
            message: 'MatchContext 刷新与本地已冻结 SeriesProgress 冲突，保留本地事实。',
            mapOrder: null,
            mapEpoch: this.state.map.epoch,
          });
        shouldPersist = true;
      }
    }

    const refreshed = refreshSeriesProgressMetadata(this.seriesProgress, context);
    if (refreshed !== this.seriesProgress) {
      this.seriesProgress = refreshed;
      shouldPersist = true;
    }
    if (effectiveOrigin === 'online' || effectiveOrigin === 'cache') {
      const reconciled = reconcileSeriesProgressResults(this.seriesProgress, context);
      if (reconciled !== this.seriesProgress) {
        this.seriesProgress = reconciled;
        shouldPersist = true;
      }
    }
    this.seriesSideProof = sideProof;
    if (this.fixtureTelemetrySuppressed) {
      if (shouldPersist && !this.transientSession && effectiveOrigin !== 'fixture')
        this.persistSeriesProgress();
      return this.seriesProgress;
    }
    const before = this.seriesProgress;
    const events = this.pendingSeriesEvents.splice(0, this.pendingSeriesEvents.length);
    if (!this.isTelemetryEligibleForMatch()) {
      if (shouldPersist && !this.transientSession && effectiveOrigin !== 'fixture')
        this.persistSeriesProgress();
      return this.seriesProgress;
    }
    if (
      this.state.programSource.lastAccepted?.generation === currentExecution.sourceGeneration &&
      currentExecution.mapEpoch > 0 &&
      this.state.programTelemetry?.telemetry.map?.name
    ) {
      this.consumedExecution = currentExecution;
    }
    const observation = this.seriesObservation();
    const restoring = this.restorePending && observation.mapName !== null;
    const reduced = reduceSeriesProgress(before, {
      allowMapCreation: context.status !== 'finished' && context.status !== 'cancelled',
      events,
      observation,
      sideProof,
      restore: restoring,
    });
    this.seriesProgress = reduced.progress;
    if (restoring) this.restorePending = false;
    if (reduced.changed && !this.transientSession && effectiveOrigin !== 'fixture')
      shouldPersist = true;
    if (shouldPersist && !this.transientSession && effectiveOrigin !== 'fixture')
      this.persistSeriesProgress();
    return this.seriesProgress;
  }

  canUpdateSeriesPlan(): boolean {
    return !this.seriesProgress || !hasSeriesExecutionFacts(this.seriesProgress);
  }

  async flushSeriesProgressCheckpoint(strict = false): Promise<void> {
    if (this.seriesProgressCheckpointStore === undefined) return;
    try {
      await this.seriesProgressCheckpointStore.flush();
    } catch (error) {
      this.reportSeriesDiagnostic('checkpoint_write_failed');
      if (strict) throw error;
    }
  }

  executeOperatorCommand(command: OperatorCommand): SeriesOperatorCommandResult {
    const result = this.applyOperatorCommand(command);
    return { ...result, snapshot: this.getSnapshot() };
  }

  private applyOperatorCommand(
    command: OperatorCommand,
  ): Omit<SeriesOperatorCommandResult, 'snapshot'> {
    this.commitFacts();
    if (this.seriesContext === undefined || this.seriesProgress === undefined) {
      return { ok: false, progress: null, code: 'series_unbound' };
    }

    if (command.reason.trim().length === 0) {
      return {
        ok: false,
        progress: this.seriesProgress,
        code: 'operator_bind_rejected',
      };
    }

    const event: SeriesProgressEvent = {
      kind: 'operator-map-bind',
      sourceGeneration: this.state.programSource.generation,
      mapEpoch: this.state.map.epoch,
      mapOrder: command.mapOrder,
      mapName: this.state.map.name ?? this.state.programTelemetry?.telemetry.map?.name ?? null,
      reason: command.reason,
    };
    const reduced = reduceSeriesProgress(this.seriesProgress, {
      events: [event],
      observation: this.seriesObservation(),
      sideProof: this.seriesSideProof,
    });
    this.seriesProgress = reduced.progress;
    const target = this.seriesProgress.maps.find((map) => map.mapOrder === command.mapOrder);
    const ok =
      target?.status === 'current' &&
      target.executionMapEpoch === this.state.map.epoch &&
      this.seriesProgress.currentMapOrder === command.mapOrder &&
      this.seriesProgress.bindingState === 'bound';
    if (ok) {
      this.priorMatchExecution = null;
      this.consumedExecution = {
        sourceGeneration: this.state.programSource.generation,
        mapEpoch: this.state.map.epoch,
      };
    }
    if (reduced.changed && !this.fixtureSeriesProgressActive && this.seriesOrigin !== 'fixture') {
      this.persistSeriesProgress();
    }
    return {
      ok,
      progress: this.seriesProgress,
      code: ok ? 'operator_bind_applied' : 'operator_bind_rejected',
    };
  }

  /**
   * Dedicated fixture-only Series driver for development / qualification sample playback (e.g. RivalsRehearsal).
   * Explicitly sets the SeriesProgress for the current fixture stage from stage MatchContext.
   * Also enters a "telemetry suppressed" state until the next stage observation is received,
   * preventing previous stage's sample observation (e.g. Ancient) from polluting result or intermap stages.
   *
   * Fixture-only series progress never reads or writes production checkpoint stores.
   */
  activateFixtureSeriesProgress(context: MatchContext): SeriesProgress {
    this.seriesContext = context;
    this.seriesOrigin = 'fixture';
    this.fixtureSeriesProgressActive = true;
    this.seriesProgress = createSeriesProgress(context);
    this.fixtureTelemetrySuppressed = true;
    this.pendingSeriesEvents.length = 0;
    return this.seriesProgress;
  }

  /**
   * Resets any fixture-only Series driver state when leaving rehearsal/fixture mode.
   */
  clearFixtureSeriesProgress(): void {
    this.fixtureSeriesProgressActive = false;
    this.seriesOrigin = undefined;
    this.fixtureTelemetrySuppressed = false;
    this.seriesProgress = undefined;
    this.seriesContext = undefined;
    this.seriesSideProof = null;
    this.pendingSeriesEvents.length = 0;
  }

  async close(): Promise<void> {
    await this.flushSeriesProgressCheckpoint(true);
  }

  getSourceFreshness(nowMonotonicMs: number): ProgramSourceFreshness {
    return getProgramSourceFreshness(this.state, nowMonotonicMs, this.continuityPolicy);
  }

  private isTelemetryEligibleForMatch(): boolean {
    if (
      this.priorMatchExecution !== null &&
      this.priorMatchExecution.sourceGeneration === this.state.programSource.generation &&
      this.priorMatchExecution.mapEpoch === this.state.map.epoch
    ) {
      return false;
    }
    if (this.identity.state === 'mismatch') return false;
    const context = this.identityContext;
    if (
      context !== undefined &&
      (context.entrants.a.players.length > 0 || context.entrants.b.players.length > 0) &&
      this.identity.state === 'degraded' &&
      this.identity.players.length === 0 &&
      this.identity.unresolved.length > 0
    ) {
      return false;
    }
    return true;
  }

  getSnapshot(): ProgramRuntimeSnapshot {
    return {
      producerInstanceId: this.state.producerInstanceId,
      sourceGeneration: this.state.programSource.generation,
      continuityPolicy: this.continuityPolicy,
      current: this.state,
      seriesProgress: this.seriesProgress ?? null,
      identity: this.identity,
      telemetryEligibleForMatch: this.isTelemetryEligibleForMatch(),
      ...(this.lastDisposition === undefined ? {} : { lastDisposition: this.lastDisposition }),
      recentTransitions: this.recentTransitions.slice(),
    };
  }

  private apply(input: Parameters<typeof reduceRuntime>[1]): ProgramCommitResult {
    const result = reduceRuntime(this.state, input, this.continuityPolicy);
    this.state = result.state;
    if (
      this.priorMatchExecution !== null &&
      (this.state.programSource.generation !== this.priorMatchExecution.sourceGeneration ||
        this.state.map.epoch !== this.priorMatchExecution.mapEpoch)
    ) {
      this.priorMatchExecution = null;
    }
    if (input.kind === 'program-telemetry' && result.disposition.kind === 'accepted') {
      this.deliveryRestoreAwaitingTelemetry = false;
    }
    this.lastDisposition = result.disposition;
    this.queueSeriesEvents(result.transitions);
    if (result.transitions.length > 0) {
      this.recentTransitions.push(...result.transitions);
      const overflow = this.recentTransitions.length - PROGRAM_RUNTIME_RECENT_TRANSITIONS_MAX;
      if (overflow > 0) this.recentTransitions.splice(0, overflow);
    }
    if (result.disposition.kind === 'accepted') this.commitFacts();
    return {
      ...result,
      snapshot: this.getSnapshot(),
    };
  }

  private queueSeriesEvents(transitions: readonly RuntimeTransition[]): void {
    for (const transition of transitions) {
      const sourceGeneration =
        'sourceGeneration' in transition
          ? transition.sourceGeneration
          : this.state.programSource.generation;
      let event: SeriesProgressEvent | undefined;
      switch (transition.kind) {
        case 'round_started':
          break;
        case 'round_ended':
          event = {
            kind: 'round-ended',
            sourceGeneration,
            mapEpoch: transition.mapEpoch,
            roundNumber: transition.roundNumber ?? null,
            winnerSide: transition.winnerSide ?? 'unknown',
            winCondition: 'unknown',
          };
          break;
        case 'map_ended':
          event = {
            kind: 'map-ended',
            sourceGeneration,
            mapEpoch: transition.mapEpoch,
            finalScore: {
              ct: this.state.programTelemetry?.telemetry.map?.sides?.ct?.score ?? null,
              t: this.state.programTelemetry?.telemetry.map?.sides?.t?.score ?? null,
            },
          };
          break;
        case 'map_execution_changed':
          event = {
            kind: 'map-execution-changed',
            sourceGeneration,
            mapEpoch: transition.mapEpoch,
            previousMapEpoch: transition.previousMapEpoch,
            previousMapName: transition.previousMapName ?? null,
            mapName: transition.mapName ?? null,
            resetReason:
              transition.reason === 'explicit-reset'
                ? transition.resetReason
                : transition.reason === 'observed-same-map-restart'
                  ? 'same-map-restart'
                  : null,
          };
          break;
      }
      if (event !== undefined) this.pendingSeriesEvents.push(event);
    }
    const overflow = this.pendingSeriesEvents.length - 64;
    if (overflow > 0) this.pendingSeriesEvents.splice(0, overflow);
  }

  private seriesObservation(): SeriesMapObservation {
    if (this.fixtureTelemetrySuppressed) {
      return {
        sourceGeneration: this.state.programSource.generation,
        mapEpoch: this.state.map.epoch,
        mapName: null,
        mapEnded: false,
        roundNumber: null,
        score: { ct: null, t: null },
        roundWins: [],
      };
    }
    const map = this.state.programTelemetry?.telemetry.map;
    return {
      sourceGeneration: this.state.programSource.generation,
      mapEpoch: this.state.map.epoch,
      mapName: this.deliveryRestoreAwaitingTelemetry
        ? null
        : (map?.name ?? this.state.map.name ?? null),
      competitiveObserved: this.state.map.competitiveObserved === true,
      mapEnded: map?.phase === 'gameover',
      roundNumber: map?.roundNumber ?? null,
      score: {
        ct: map?.sides?.ct?.score ?? null,
        t: map?.sides?.t?.score ?? null,
      },
      roundWins: map?.roundWins ?? [],
    };
  }

  private persistSeriesProgress(): void {
    if (
      this.seriesProgress === undefined ||
      this.seriesProgressCheckpointStore === undefined ||
      this.transientSession ||
      this.fixtureSeriesProgressActive ||
      this.seriesOrigin === 'fixture'
    ) {
      return;
    }
    try {
      const result = this.seriesProgressCheckpointStore.save(
        makeSeriesProgressCheckpoint(this.seriesProgress),
      );
      if (result instanceof Promise) {
        void result.catch(() => this.reportSeriesDiagnostic('checkpoint_write_failed'));
      }
    } catch {
      this.reportSeriesDiagnostic('checkpoint_write_failed');
    }
  }

  private reportSeriesDiagnostic(code: string): void {
    try {
      this.onSeriesProgressDiagnostic?.({ code });
    } catch {
      // Series diagnostics must not interrupt the Runtime mutation path.
    }
  }
}

export function createProgramRuntime(
  producerInstanceId: string,
  options: Omit<ProgramRuntimeOptions, 'producerInstanceId'> = {},
): ProgramRuntime {
  return new ProgramRuntime({ producerInstanceId, ...options });
}

export function createCompanionProgramRuntime(options: {
  runtime: ProgramRuntime | undefined;
  producerInstanceId: string | undefined;
  seriesProgressCheckpointStore: SeriesProgressCheckpointStore | undefined;
  onSeriesProgressDiagnostic: ((diagnostic: { readonly code: string }) => void) | undefined;
  recoveringTrial: boolean;
}): ProgramRuntime {
  const programRuntime =
    options.runtime ??
    createProgramRuntime(options.producerInstanceId ?? randomUUID(), {
      liveSession: { kind: 'bound', liveSessionId: randomUUID() },
      ...(options.seriesProgressCheckpointStore === undefined
        ? {}
        : { seriesProgressCheckpointStore: options.seriesProgressCheckpointStore }),
      ...(options.onSeriesProgressDiagnostic === undefined
        ? {}
        : { onSeriesProgressDiagnostic: options.onSeriesProgressDiagnostic }),
    });
  if (options.recoveringTrial) programRuntime.resetSession(true);
  return programRuntime;
}

export function runtimeProjectionClock(runtime: Pick<ProgramRuntime, 'getSnapshot'>): () => number {
  return () => {
    const lastReceived =
      runtime.getSnapshot().current.programSource.lastAccepted?.receivedMonotonicMs ?? 0;
    return Math.max(performance.now(), lastReceived);
  };
}
