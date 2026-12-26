import { RepeatedDiagnostic } from '../infrastructure/logging/repeated-diagnostic.js';
import { diagnosticValue } from '../infrastructure/logging/session-journal.js';
import { randomUUID } from 'node:crypto';
import { rm, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LiveSnapshotV1, ReliableEventV2 } from '@mizar/protocol/output';
import { RivalHubAuthorization, OFFICIAL_RIVALHUB_URL } from './rivalhub-authorization.js';
import { RivalHubReadClient, type StatsTarget } from './rivalhub-read-client.js';
import {
  requestFailureReason,
  requestFailureCode,
  readReliableBody,
} from './rivalhub-http-errors.js';
import type { ReliableDeliveryResult } from '../output/reliable-delivery.js';
import { SerialCommitQueue } from '../infrastructure/serial-commit.js';
import {
  RivalHubEventTransport,
  type RivalHubTransportSource,
} from './rivalhub-event-transport.js';

import { executionKey, type ExactSource, type SourceScope } from './rivalhub-source.js';

export { OFFICIAL_RIVALHUB_URL } from './rivalhub-authorization.js';
export { statsTarget, type StatsTarget } from './rivalhub-read-client.js';

type Source = RivalHubTransportSource;

/** Companion-owned scoped installation. Never exposed to the browser. */
export class RivalHubConnection {
  private onDiagnostic: (operation: string, error: unknown) => void = () => {};
  setDiagnosticHandler(handler: (operation: string, error: unknown) => void): void {
    this.onDiagnostic = (operation, error) => {
      try {
        handler(operation, error);
      } catch {
        // Diagnostic observers cannot turn retained website failures into uncaught errors.
      }
    };
  }
  private businessHandler: ((stage: string, evidence: unknown) => void) | undefined;
  private originalError(operation: string, error: unknown): void {
    try {
      this.businessHandler?.('original_error', {
        operation,
        error: diagnosticValue(error, '', new Set(), this.authorization.redactionValues()),
      });
    } catch {
      /* Diagnostic observers cannot change transport or authorization. */
    }
  }
  setBusinessEvidenceHandler(handler: (stage: string, evidence: unknown) => void): void {
    this.businessHandler = handler;
  }
  private readonly liveEvidence = new RepeatedDiagnostic((stage, evidence) => {
    try {
      this.businessHandler?.(stage, evidence);
    } catch {
      /* Diagnostics cannot affect delivery. */
    }
  });
  private business(
    stage: string,
    snapshot: {
      matchId: string;
      cursor?: LiveSnapshotV1['cursor'];
      session?: ReliableEventV2['session'];
      competitionId?: string;
      contextRevision?: string;
      observedAt?: string;
    },
    evidence: Record<string, unknown>,
  ) {
    try {
      const detail = {
        matchId: snapshot.matchId,
        competitionId: snapshot.competitionId,
        contextRevision: snapshot.contextRevision,
        originalObservedAt: snapshot.observedAt,
        authorityRevision: snapshot.session?.authorityRevision ?? this.source?.authorityRevision,
        liveSessionId: snapshot.cursor?.liveSessionId ?? snapshot.session?.liveSessionId,
        producerInstanceId:
          snapshot.cursor?.producerInstanceId ?? snapshot.session?.producerInstanceId,
        mapEpoch: snapshot.cursor?.mapEpoch,
        sourceGeneration: snapshot.cursor?.programSourceGeneration,
        ...evidence,
      };
      if (stage === 'business_live') {
        this.liveEvidence.record(
          stage,
          JSON.stringify([
            detail.matchId,
            detail.liveSessionId,
            detail.producerInstanceId,
            detail.sourceGeneration,
            detail.mapEpoch,
            detail.authorityRevision,
            evidence.liveOutcome,
            evidence.reason,
            evidence.causeCode,
          ]),
          detail,
        );
        return;
      }
      this.businessHandler?.(stage, detail);
    } catch {
      /* Diagnostics cannot affect authorization or delivery. */
    }
  }
  private source: Source | null = null;

  private readonly sourceCommands = new SerialCommitQueue();
  private automaticClaim: { target: string; nextAt: number } | undefined;
  private pendingClaim: { key: string; body: string } | undefined;
  private leaseTimer: ReturnType<typeof setTimeout> | undefined;
  private sourceCommandPending = false;
  private shuttingDown = false;

  private bindingGeneration = 0;
  private activeDeviceName: string | null = null;
  private activeDeviceMatchId: string | null = null;
  private claimRevision = 0;
  private stoppedMatchId: string | null = null;
  private readonly eventTransport = new RivalHubEventTransport({
    authorization: {
      request: (path, init) => this.authorization.request(path, init),
    },
    fetchImpl: (...args) => this.fetchImpl(...args),

    installation: () => this.installation,
    source: () => this.source,
    stoppedMatchId: () => this.stoppedMatchId,
    isLiveSuppressed: (snapshot) =>
      Boolean(this.activeDeviceName && this.activeDeviceMatchId === snapshot.matchId),
    monotonicNow: () => this.monotonicNow(),
    isCurrentInstallation: (scope) => this.isCurrentInstallation(scope),
    business: (stage, payload, fields) => this.business(stage, payload, fields),
    onDiagnostic: (operation, error) => this.onDiagnostic(operation, error),
    originalError: (operation, error) => this.originalError(operation, error),
    failureExecutionKey: (payload) => this.failureExecutionKey(payload),
  });
  private failureExecutionKey(snapshot: {
    matchId: string;
    cursor: LiveSnapshotV1['cursor'];
  }): string {
    return JSON.stringify([snapshot.matchId, executionKey(snapshot.cursor), this.claimRevision]);
  }
  private syncWatch: {
    key: string;
    matchId: string;
    since: number;
    incidentId: string | null;
  } | null = null;

  /** Operator-only projection. A claim or a reliable ACK is never LIVE acceptance. */
  syncHealth(
    snapshot: LiveSnapshotV1 | null,
    expected: boolean,
    matchId = snapshot?.matchId ?? null,
  ) {
    const result = (status: string, reason: string | null = null) => ({
      status,
      reason,
      incidentId: this.syncWatch?.incidentId ?? null,
      deviceName: this.activeDeviceName,
    });
    if (matchId && this.syncWatch?.matchId !== matchId) this.syncWatch = null;
    if (!this.installation) {
      this.syncWatch = null;
      return result('inactive');
    }
    // Hiding the workspace or entering preparation is not receiver recovery.
    // Preserve the incident acknowledgement until acceptance or a new execution.
    if (!expected) return result('inactive');
    if (matchId && this.stoppedMatchId === matchId) return result('stopped');
    if (this.activeDeviceName && this.activeDeviceMatchId === matchId)
      return result('other_device');
    const controlFailure = snapshot
      ? this.eventTransport.controlFailureFor(this.failureExecutionKey(snapshot))
      : null;
    // Only a current, bound formal execution can start a watch. Warmup and
    // unbound practice/demo inputs never establish an expected website stream.
    if (snapshot && snapshot.map.phase !== 'live') {
      this.syncWatch = null;
      return result('inactive', controlFailure);
    }
    if (
      snapshot?.map.phase === 'live' &&
      snapshot.map.mapId &&
      snapshot.cursor.liveSessionId &&
      snapshot.capability.canonicalTeams &&
      snapshot.capability.lineupComplete
    ) {
      const key = JSON.stringify([snapshot.matchId, executionKey(snapshot.cursor)]);
      if (this.syncWatch?.key !== key)
        this.syncWatch = {
          key,
          matchId: snapshot.matchId,
          since: this.monotonicNow(),
          incidentId: null,
        };
    }
    const watch = this.syncWatch;
    if (!watch) return result('inactive', controlFailure);
    const now = this.monotonicNow();
    const liveStatus = snapshot
      ? this.eventTransport.liveStatusForCursor(executionKey(snapshot.cursor), now)
      : null;
    const current = Boolean(
      snapshot &&
      this.source?.matchId === snapshot.matchId &&
      this.source.deliveryExecution === executionKey(snapshot.cursor) &&
      liveStatus?.matchesCursor,
    );
    if (current && liveStatus?.recentlyAccepted) {
      watch.since = now;
      watch.incidentId = null;
      return result('healthy');
    }
    const reason =
      controlFailure ??
      (!snapshot
        ? 'input_unavailable'
        : !this.source
          ? 'source_unavailable'
          : current
            ? (liveStatus?.reason ?? 'reception_unconfirmed')
            : 'live_waiting');
    if (now - watch.since < 15_000 && !watch.incidentId) return result('waiting', reason);
    watch.incidentId ??= randomUUID();
    return result('attention', reason);
  }

  retryLive(): void {
    this.eventTransport.resetLiveBackoff();
  }

  hasCurrentStart(snapshot: LiveSnapshotV1): boolean {
    return (
      this.source?.matchId === snapshot.matchId &&
      this.source.deliveryExecution === executionKey(snapshot.cursor)
    );
  }

  stopSync(matchId: string | null): void {
    ++this.bindingGeneration;
    this.stoppedMatchId = matchId;
    this.syncWatch = null;
    if (this.source && (!matchId || this.source.matchId === matchId)) this.source.draining = true;
  }

  /** Local delivery identity only; never includes installation credentials. */
  reliableAuthorityScope(): string | null {
    return this.source === null
      ? null
      : JSON.stringify([
          this.source.baseUrl,
          this.source.competitionId,
          this.source.installationId,
          this.source.matchId,
          this.source.authorityRevision,
          this.source.producerInstanceId,
          this.source.liveSessionId,
          this.claimRevision,
        ]);
  }

  reliableExactSource(terminal = false): ExactSource | undefined {
    const source = this.source;
    return source &&
      !source.draining &&
      (terminal || !source.leaseLost) &&
      this.isCurrentInstallation(source)
      ? this.sourceIdentity(source)
      : undefined;
  }

  private readonly authorization: RivalHubAuthorization;
  private readonly readClient: RivalHubReadClient;

  private get installation() {
    return this.authorization.installation;
  }

  constructor(
    path: string,
    private readonly fetchImpl: typeof fetch = fetch,
    baseUrl = OFFICIAL_RIVALHUB_URL,
    private readonly monotonicNow = () => performance.now(),
  ) {
    this.legacySourcePath = join(dirname(path), 'rivalhub-source-state.json');
    this.authorization = new RivalHubAuthorization(
      path,
      fetchImpl,
      baseUrl,
      (operation) => this.sourceCommands.run(operation),
      async () => {
        this.pendingClaim = undefined;
        await this.releaseCurrent();
      },
      () => {
        this.source = null;
        this.readClient.invalidate();
      },
      (operation, error) => this.onDiagnostic(operation, error),
      (operation, error) => this.originalError(operation, error),
    );
    this.readClient = new RivalHubReadClient(
      path,
      fetchImpl,
      () => this.installation,
      (operation, init) => this.authorization.request(operation, init),
      (response) => this.authorization.readJson(response),
      monotonicNow,
      (installation, viewer) => this.authorization.rememberViewer(installation, viewer),
      (operation, evidence) => this.onDiagnostic(operation, evidence),
    );
  }

  startPairing() {
    return this.authorization.startPairing();
  }
  pollPairing() {
    return this.authorization.pollPairing();
  }

  getSchedule() {
    return this.readClient.getSchedule();
  }
  schedule(from: string, to: string) {
    return this.readClient.schedule(from, to);
  }
  automaticManifestDeferred(matchId: string) {
    return this.readClient.automaticManifestDeferred(matchId);
  }
  library(fresh = false) {
    return this.readClient.library(fresh);
  }
  libraryDetail(matchId: string, fresh = true) {
    return this.readClient.libraryDetail(matchId, fresh);
  }
  matchSource(matchId: string, fresh = true) {
    return this.readClient.matchSource(matchId, fresh);
  }
  stats(target: StatsTarget | null, refresh = false) {
    return this.readClient.stats(target, refresh);
  }
  clearStats() {
    this.readClient.clearStats();
  }
  statsFetchedAt(target: StatsTarget | null) {
    return this.readClient.statsFetchedAt(target);
  }
  getStatsSnapshot(target: StatsTarget | null) {
    return this.readClient.getStatsSnapshot(target);
  }
  getStats(target: StatsTarget | null) {
    return this.readClient.getStats(target);
  }

  private readonly legacySourcePath: string;

  async load(): Promise<void> {
    await this.authorization.load((installation) => this.readClient.invalidate(installation));
    for (const suffix of ['', '.owner.sqlite', '.owner.sqlite-wal', '.owner.sqlite-shm']) {
      try {
        await unlink(this.legacySourcePath + suffix);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          this.onDiagnostic('source_cleanup', error);
      }
    }
    await rm(`${this.legacySourcePath}.revoked`, { recursive: true, force: true }).catch((error) =>
      this.onDiagnostic('source_cleanup', error),
    );
  }

  view() {
    return {
      paired: this.installation !== null,
      competitionId: this.installation?.competitionId ?? null,
      displayName: this.installation?.displayName ?? null,
      authorizedUser: this.installation?.authorizedUser ?? null,
      scheduleWarning: this.readClient.scheduleWarning,
      activeSourceMatchId:
        this.source?.leaseLost || this.source?.draining ? null : (this.source?.matchId ?? null),
      activeDeviceName: this.activeDeviceName,
      activeDeviceMatchId: this.activeDeviceMatchId,
      pairing: this.authorization.pairing,
      stoppedMatchId: this.stoppedMatchId,
      sourceCommandPending: this.sourceCommandPending,
      liveDelivery:
        this.source === null
          ? { status: 'idle', cursor: null, reason: null, consecutiveUnaccepted: 0, durationMs: 0 }
          : this.eventTransport.liveDeliveryView(this.monotonicNow()),
    };
  }

  bindingChanged(matchId: string | null): void {
    ++this.bindingGeneration;
    this.pendingClaim = undefined;
    this.automaticClaim = undefined;
    this.syncWatch = null;
    if (this.activeDeviceMatchId !== matchId) {
      this.activeDeviceName = null;
      this.activeDeviceMatchId = null;
    }
    if (this.stoppedMatchId !== matchId) this.stoppedMatchId = null;
    if (this.source && this.source.matchId !== matchId) void this.release(this.source.matchId);
  }

  maintain(task: () => void): () => void {
    const timer = setInterval(task, 10_000);
    timer.unref();
    return () => clearInterval(timer);
  }

  flushDiagnostics(): void {
    this.liveEvidence.clear();
  }

  async shutdownSource(signal?: AbortSignal): Promise<void> {
    this.shuttingDown = true;
    await this.release(undefined, signal);
  }

  private isCurrentInstallation(
    scope: Pick<SourceScope, 'baseUrl' | 'competitionId' | 'installationId'>,
  ): boolean {
    const current = this.installation;
    return (
      current?.baseUrl === scope.baseUrl &&
      current.competitionId === scope.competitionId &&
      current.installationId === scope.installationId
    );
  }

  private sourceIdentity(source: Source): ExactSource {
    return {
      baseUrl: source.baseUrl,
      competitionId: source.competitionId,
      installationId: source.installationId,
      matchId: source.matchId,
      producerInstanceId: source.producerInstanceId,
      liveSessionId: source.liveSessionId,
      authorityRevision: source.authorityRevision,
    };
  }

  private sourceRequest(operation: 'release' | 'renew', source: ExactSource, signal?: AbortSignal) {
    const { matchId, producerInstanceId, liveSessionId, authorityRevision } = source;
    return this.authorization.request(operation, {
      method: 'POST',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(4000)])
        : AbortSignal.timeout(4000),
      headers: {
        'content-type': 'application/json',
        'x-rivalhub-authority': String(authorityRevision),
      },
      body: JSON.stringify({ matchId, producerInstanceId, liveSessionId }),
    });
  }

  private scheduleRenewal(source: Source): void {
    clearTimeout(this.leaseTimer);
    if (this.shuttingDown || this.source !== source || source.draining || source.leaseLost) return;
    this.leaseTimer = setTimeout(() => {
      void this.renew(source);
    }, 15_000);
    this.leaseTimer.unref();
  }

  private async renew(source: Source): Promise<void> {
    if (this.source !== source || source.draining || !this.isCurrentInstallation(source)) return;
    this.scheduleRenewal(source);
    try {
      const wasRejected = source.liveAuthorityRejected;
      const response = await this.sourceRequest('renew', source);
      const lost = response.status === 401 || response.status === 403;
      await response.body?.cancel();
      if (lost && this.source === source) {
        // Retain the capture identity for late terminal events from this run.
        clearTimeout(this.leaseTimer);
        source.leaseLost = true;
        this.stoppedMatchId = source.matchId;
      } else if (response.ok && wasRejected && this.source === source && !source.draining) {
        source.liveAuthorityRejected = false;
        this.eventTransport.resetLiveBackoff();
      }
    } catch (error) {
      this.onDiagnostic('source_renew', error);
    }
  }

  private async releaseCurrent(matchId?: string, signal?: AbortSignal): Promise<void> {
    const source = this.source;
    if (!source || (matchId && source.matchId !== matchId)) return;
    this.source = null;
    clearTimeout(this.leaseTimer);
    await this.releaseExact(source, signal);
  }

  private async releaseExact(source: ExactSource, signal?: AbortSignal): Promise<void> {
    if (!this.isCurrentInstallation(source)) return;
    try {
      const response = await this.sourceRequest('release', source, signal);
      await response.body?.cancel();
    } catch (error) {
      this.onDiagnostic('source_release', error);
    }
  }

  async release(matchId?: string, signal?: AbortSignal): Promise<void> {
    ++this.bindingGeneration;
    this.pendingClaim = undefined;
    if (this.source && (!matchId || this.source.matchId === matchId)) this.source.draining = true;
    return this.sourceCommands.run(() => this.releaseCurrent(matchId, signal));
  }

  async disconnect(): Promise<void> {
    ++this.bindingGeneration;
    this.pendingClaim = undefined;
    await this.sourceCommands.run(async () => {
      await this.releaseCurrent();
      if (this.installation) {
        const response = await this.authorization.request('disconnect', { method: 'POST' });
        const result = response.ok ? await readReliableBody(response) : null;
        if (
          !result ||
          typeof result !== 'object' ||
          !('revoked' in result) ||
          result.revoked !== true
        )
          throw new Error('断开连接失败，请稍后重试。');
      }
      await this.authorization.forget(() => {
        this.readClient.invalidate();
        this.activeDeviceName = null;
        this.activeDeviceMatchId = null;
      });
    });
  }

  async claim(
    snapshot: LiveSnapshotV1,
    contextRevision: string,
    takeover: boolean,
    isCurrent: () => boolean = () => true,
  ) {
    if (this.shuttingDown || this.sourceCommandPending)
      throw new Error('数据源操作正在进行，请稍候。');
    const generation = this.bindingGeneration;
    this.sourceCommandPending = true;
    try {
      return await this.sourceCommands.run(() =>
        this.claimLocked(snapshot, contextRevision, takeover, generation, isCurrent),
      );
    } finally {
      this.sourceCommandPending = false;
    }
  }

  async claimAutomatically(
    snapshot: LiveSnapshotV1,
    contextRevision: string,
    isCurrent: () => boolean,
  ): Promise<void> {
    if (
      this.shuttingDown ||
      this.sourceCommandPending ||
      this.source ||
      !this.installation ||
      this.stoppedMatchId === snapshot.matchId ||
      this.activeDeviceMatchId === snapshot.matchId ||
      !isCurrent()
    )
      return;
    const target = JSON.stringify([
      snapshot.matchId,
      executionKey(snapshot.cursor),
      contextRevision,
    ]);
    if (this.automaticClaim?.target === target && this.automaticClaim.nextAt > this.monotonicNow())
      return;
    this.automaticClaim = { target, nextAt: this.monotonicNow() + 15_000 };
    await this.claim(snapshot, contextRevision, false, isCurrent);
  }

  resumeSync(snapshot: LiveSnapshotV1, contextRevision: string, isCurrent: () => boolean) {
    return this.claim(snapshot, contextRevision, false, isCurrent);
  }

  private async claimLocked(
    snapshot: LiveSnapshotV1,
    contextRevision: string,
    takeover: boolean,
    generation: number,
    isCurrent: () => boolean,
  ) {
    const installation = this.installation;
    const { producerInstanceId, liveSessionId, programSourceGeneration, mapEpoch } =
      snapshot.cursor;
    const current = () =>
      !this.shuttingDown &&
      generation === this.bindingGeneration &&
      this.installation === installation &&
      isCurrent();
    if (
      !installation ||
      installation.competitionId !== snapshot.competitionId ||
      !liveSessionId ||
      !current()
    )
      throw new Error('当前比赛尚未准备好连接。');
    const { matchId } = snapshot;
    if (
      this.source &&
      (this.source.matchId !== matchId ||
        this.source.producerInstanceId !== producerInstanceId ||
        this.source.liveSessionId !== liveSessionId)
    )
      await this.releaseCurrent();
    if (!current()) throw new Error('比赛已变化，请重新认领数据源。');

    const lineupSteam64 = snapshot.players
      .filter(
        (player) => player.lineupEvidence === 'current' && /^\d{17}$/.test(player.sourcePlayerId),
      )
      .map((player) => player.sourcePlayerId);
    const body = {
      matchId,
      producerInstanceId,
      liveSessionId,
      programSourceGeneration,
      mapEpoch,
      contextRevision,
      lease: true,
      takeover,
      lineupSteam64: lineupSteam64.length === 10 ? lineupSteam64 : [],
      allowLineupMismatch: snapshot.capability.lineupMismatchOnly === true,
    };
    const key = JSON.stringify([installation.installationId, body]);
    if (this.pendingClaim?.key !== key)
      this.pendingClaim = {
        key,
        body: JSON.stringify({ ...body, claimRequestId: randomUUID() }),
      };
    const claimBody = this.pendingClaim.body;
    this.business('business_claim', snapshot, { contextRevision, reason: 'claim_attempt' });
    try {
      const response = await this.authorization.request('claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: claimBody,
      });
      if (!response.ok) {
        // On definitive failure the next explicit or automatic attempt can use a new UUID.
        if (response.status < 500 && response.status !== 408 && response.status !== 429)
          this.pendingClaim = undefined;
        await response.body?.cancel();
        this.eventTransport.setControlFailure(
          this.failureExecutionKey(snapshot),
          response.status === 403
            ? 'permission_denied'
            : response.status === 409
              ? 'context_conflict'
              : `http_${response.status}`,
        );
        throw new Error('当前比赛无法成为数据源，请检查同步状态后重试。');
      }
      const result = (await this.authorization.readJson(response)) as {
        claimed?: boolean;
        authorityRevision?: number;
        activeDeviceName?: string;
      } | null;
      if (
        result?.claimed === true &&
        Number.isSafeInteger(result.authorityRevision) &&
        result.authorityRevision! > 0
      ) {
        const source: ExactSource = {
          baseUrl: installation.baseUrl,
          competitionId: installation.competitionId,
          installationId: installation.installationId,
          matchId,
          producerInstanceId,
          liveSessionId,
          authorityRevision: result.authorityRevision!,
        };
        this.pendingClaim = undefined;
        if (!current()) {
          if (
            this.source?.authorityRevision === source.authorityRevision &&
            this.source.matchId === source.matchId
          )
            await this.releaseCurrent();
          else await this.releaseExact(source);
          throw new Error('比赛已变化，请重新认领数据源。');
        }
        this.stoppedMatchId = null;
        this.eventTransport.resetForNewClaim();
        this.claimRevision++;
        this.source = source;
        this.activeDeviceName = this.activeDeviceMatchId = null;
        this.scheduleRenewal(source);
      } else if (result?.claimed === false) {
        this.pendingClaim = undefined;
        if (current()) {
          this.activeDeviceName = result.activeDeviceName ?? '另一台制播设备';
          this.activeDeviceMatchId = matchId;
        }
      } else {
        throw new Error('数据源认领响应无效，等待核对。');
      }
      this.business('business_claim', snapshot, {
        contextRevision,
        reason: result.claimed ? 'claim_accepted' : 'claim_rejected',
      });
      return this.view();
    } catch (error) {
      const reason = requestFailureReason(error);
      if (reason !== 'unknown')
        this.eventTransport.setControlFailure(this.failureExecutionKey(snapshot), reason);
      this.business('business_claim', snapshot, {
        contextRevision,
        reason,
        causeCode: requestFailureCode(error),
      });
      throw error;
    }
  }

  sendLive(snapshot: LiveSnapshotV1): Promise<void> {
    return this.eventTransport.sendLive(snapshot);
  }

  liveSendDelayMs(): number {
    return this.eventTransport.liveSendDelayMs();
  }

  sendReliableV2(event: ReliableEventV2, signal?: AbortSignal): Promise<ReliableDeliveryResult> {
    return this.eventTransport.sendReliableV2(event, signal);
  }
}
