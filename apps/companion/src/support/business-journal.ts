import type { RivalHubConnection } from '../match-context/rivalhub-connection.js';
import type { FastifyBaseLogger } from 'fastify';
import { SessionJournal } from '../infrastructure/logging/session-journal.js';
import { seriesWinnerSide } from '@mizar/core/projection';
import type { TelemetryObservation } from '@mizar/core/telemetry';
import type { MatchContextBinding } from '../match-context/index.js';
import type { ProjectionBundle } from '../projections/projection-coordinator.js';
import type { ReliableOutboxRecord } from '../output/reliable-outbox.js';

import {
  businessEvidence,
  businessVersion,
  steam64,
  object,
  version,
} from './business-evidence.js';
export { businessEvidence } from './business-evidence.js';

/** Diagnostics observe existing decisions; they never authorize or replay output. */
export class BusinessJournal {
  private failures = 0;
  private readonly standalone: SessionJournal | undefined;
  private readonly onEvidence: ((entry: unknown) => void) | undefined;
  private readonly onFailure: () => void;
  private readonly sourceVersion: string;
  private previousRuntime = '';
  private matchId: string | null = null;
  private runtimeExecution = '';
  private lineupMatched = false;
  private seriesEnded = false;
  private readonly delivery = new Map<string, string>();
  constructor(
    directory: string,
    onFailure: () => void,
    sourceVersion?: string,
    onEvidence?: (entry: unknown) => void,
  ) {
    this.sourceVersion = version(sourceVersion) ?? businessVersion();
    this.onFailure = onFailure;
    this.standalone = onEvidence
      ? undefined
      : new SessionJournal(directory, { appVersion: this.sourceVersion });
    this.onEvidence =
      onEvidence ?? ((entry) => this.standalone!.record('business_evidence', entry));
    this.write('business_session', {});
  }
  runtime(
    bundle: ProjectionBundle,
    binding: MatchContextBinding | undefined,
    observation?: TelemetryObservation,
  ): void {
    const { operator, program, identity } = bundle;
    const cursor = operator.cursor;
    const expected = binding
      ? Object.values(binding.context.entrants).flatMap((entry) =>
          entry.players.map((p) => ({
            steam64: p.steam64,
            entryId: entry.entryId,
            playerId: p.playerId,
            isStarter: p.isStarter,
          })),
        )
      : [];
    const resolvedObserved = [
      ...identity.players
        .filter((p) => p.evidence === 'current')
        .map((p) => ({
          steam64: p.steam64,
          entryId: p.entryId,
          playerId: p.canonicalPlayerId,
          side: p.side,
          slot: p.observerSlot,
        })),
      ...identity.unresolved.map((p) => ({
        steam64: p.sourcePlayerId,
        side: p.side,
        slot: p.observerSlot,
      })),
    ];
    const observed =
      observation?.telemetry.allPlayers?.map((p) => ({
        steam64: p.sourcePlayerId,
        side: p.side,
        slot: p.observerSlot,
        entryId: identity.players.find((i) => i.steam64 === p.sourcePlayerId)?.entryId,
      })) ?? resolvedObserved;
    const wanted = expected.filter((p) => p.isStarter && steam64(p.steam64)).map((p) => p.steam64!);
    const seen = observed.map((p) => p.steam64).filter((v): v is string => steam64(v) !== null);
    const evidence = businessEvidence({
      schema: 2,
      coverage: observation?.coverage,
      originalObservedAt: observation?.receive.receivedAt,
      mapPhase: program.map.phase,
      roundNumber: program.map.roundNumber,
      lineupState: operator.activeLineup.state,
      matchId: binding?.context.matchId,
      contextRevision: binding?.manifest.revision,
      competitionId: binding?.context.competition?.competitionId,
      liveSessionId: cursor.liveSessionId,
      producerInstanceId: cursor.producerInstanceId,
      mapName: operator.runtime.mapName,
      mapId: binding?.context.maps.find((m) => m.mapName === operator.runtime.mapName)?.mapId,
      scoreA: operator.seriesProgress?.score.a,
      scoreB: operator.seriesProgress?.score.b,
      scoreCT: program.map.score.ct,
      scoreT: program.map.score.t,
      mapEpoch: cursor.mapEpoch,
      sourceGeneration: cursor.programSourceGeneration,
      runtimeSeq: cursor.runtimeSeq,
      receiveSequence: cursor.programReceiveSequence,
      mapOrder: operator.seriesProgress?.currentMapOrder,
      context: operator.matchContext.freshness,
      identity: operator.identity.state,
      binding: program.series?.bindingState,
      telemetry: operator.runtime.telemetryFreshness,
      reason: operator.runtime.lastDisposition?.reason,
      expected,
      observed,
      rosterOmitted: Math.max(0, expected.length - 64) + Math.max(0, observed.length - 64),
      missing: wanted.filter((v) => !seen.includes(v)),
      extra: seen.filter((v) => !wanted.includes(v)),
      duplicates: [
        ...new Set(
          [...wanted, ...seen].filter(
            (v) =>
              wanted.filter((x) => x === v).length > 1 || seen.filter((x) => x === v).length > 1,
          ),
        ),
      ],
      issues: [...operator.identity.issues, ...(operator.seriesProgress?.issues ?? [])].map(
        (issue) => issue.code,
      ),
    });
    const selection = binding?.context.matchId ?? null;
    if (this.matchId !== selection) {
      this.matchId = selection;
      this.lineupMatched = false;
      this.seriesEnded = false;
      this.write('business_match_selection', { ...evidence, matchId: selection });
    }
    const execution = JSON.stringify([
      cursor.liveSessionId,
      cursor.producerInstanceId,
      cursor.programSourceGeneration,
      cursor.mapEpoch,
    ]);
    if (execution !== this.runtimeExecution) {
      this.runtimeExecution = execution;
      this.write('business_map_execution', evidence);
    }
    if (
      !this.lineupMatched &&
      selection &&
      operator.identity.state === 'matched' &&
      observed.filter((player) => player.side === 'CT').length === 5 &&
      observed.filter((player) => player.side === 'T').length === 5 &&
      new Set(seen).size === 10
    ) {
      this.lineupMatched = true;
      this.write('business_lineup_matched', evidence);
    }
    if (!this.seriesEnded && selection && program.series?.status === 'completed') {
      this.seriesEnded = true;
      this.write('business_series_result', {
        ...evidence,
        maps: program.series.maps.filter((map) => map.status === 'completed'),
        winner: seriesWinnerSide(program.series),
      });
    }
    const signature = JSON.stringify({
      ...evidence,
      runtimeSeq: null,
      receiveSequence: null,
      originalObservedAt: null,
    });
    if (signature === this.previousRuntime) return;
    this.previousRuntime = signature;
    this.write('business_runtime', evidence);
  }
  reliable(record: ReliableOutboxRecord, reason: string): void {
    const { event } = record;
    const payload = object(event.payload);
    const evidence = businessEvidence({
      schema: 3,
      matchId: event.matchId,
      competitionId: event.competitionId,
      idempotencyKey: event.idempotencyKey,
      eventKind: event.kind,
      mapId: event.mapId,
      mapName: event.mapName,
      entryAId: event.entryAId,
      entryBId: event.entryBId,
      liveSessionId: event.session.liveSessionId,
      producerInstanceId: event.session.producerInstanceId,
      authorityRevision: event.session.authorityRevision,
      originalObservedAt: event.observedAt,
      recordUpdatedAt: record.updatedAt,
      nextAttemptAt: record.nextAttemptAt,
      ...(reason === 'restored'
        ? { restoredAt: new Date().toISOString(), restoredVersion: this.sourceVersion }
        : {}),
      ...payload,
      status: record.status,
      lastError: record.lastError,
      attempts: record.attempts,
      reason,
    });
    const key = evidence.idempotencyKey ?? '';
    const signature = JSON.stringify(evidence);
    if (this.delivery.get(key) === signature) return;
    this.delivery.delete(key);
    this.delivery.set(key, signature);
    if (this.delivery.size > 192) this.delivery.delete(this.delivery.keys().next().value!);
    this.write('business_delivery', evidence);
  }
  write(stage: string, evidence: unknown): void {
    try {
      if (!this.onEvidence) throw new Error('canonical_journal_unavailable');
      this.onEvidence({
        stage,
        recordedAt: new Date().toISOString(),
        version: this.sourceVersion,
        evidence: businessEvidence({ ...object(evidence), schema: 2 }),
      });
    } catch {
      this.failures++;
      try {
        this.onFailure();
      } catch {
        /* Diagnostic failure reporting must never affect production. */
      }
    }
  }
  flush(): Promise<void> {
    return this.standalone?.flush() ?? Promise.resolve();
  }
  close(): Promise<void> {
    return this.standalone?.close() ?? Promise.resolve();
  }
  getHealth() {
    return {
      writer: 'session-journal',
      writeFailures: this.failures,
      droppedPendingEvents: 0,
      coalescedEvents: 0,
      committedWriteFailures: 0,
      uncommittedWriteFailures: this.failures,
      queuedEvents: 0,
      queuedBytes: 0,
      uncommittedEvents: 0,
      uncommittedAggregates: 0,
      uncommittedChanges: false,
      committedWrites: 0,
      coverage: 'See canonical journal watermark; derived business history is not a second writer',
    };
  }
  getStatus(): 'available' | 'write_failed' {
    return this.failures ? 'write_failed' : 'available';
  }
}

export function createBusinessJournal(
  log: FastifyBaseLogger,
  directory: string | undefined,
  appVersion: string | undefined,
  sessionJournal: SessionJournal | undefined,
): BusinessJournal | undefined {
  if (directory === undefined) return undefined;
  return new BusinessJournal(
    directory,
    () =>
      log.warn(
        { event: 'business', stage: 'business_log_write_failed', result: 'failure' },
        '业务诊断日志写入失败',
      ),
    appVersion,
    (entry) => sessionJournal?.record('business_evidence', entry),
  );
}

export function connectWebsiteBusinessEvidence(
  connection: Pick<RivalHubConnection, 'setBusinessEvidenceHandler'> | undefined,
  businessJournal: BusinessJournal | undefined,
  sessionJournal: SessionJournal | undefined,
): void {
  connection?.setBusinessEvidenceHandler?.((stage, evidence) => {
    // Pre-network guards contain only canonical business fields. Do not write
    // the same observation under a second event ID; response evidence stays raw.
    const reason =
      evidence && typeof evidence === 'object' && 'reason' in evidence ? evidence.reason : null;
    const guard =
      stage === 'business_live' &&
      (reason === 'source_unavailable' || reason === 'map_start_pending');
    if ((stage === 'business_live' && (!guard || !businessJournal)) || stage === 'original_error')
      sessionJournal?.record(
        stage === 'business_live' ? 'website_live_evidence' : 'website_original_error',
        evidence,
      );
    businessJournal?.write(stage, evidence);
  });
}
