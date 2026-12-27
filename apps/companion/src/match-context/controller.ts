import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  BroadcastManifestConversionError,
  toMatchDocumentV1,
  validateBroadcastManifest,
  type BroadcastManifest,
  type ContractDiagnostic,
} from '../rivalhub/contract/index.js';
import type { ContextEnvelope, MatchDocumentV1 } from '@mizar/core/match-context';
import { parseMatchDocumentV1 } from '@mizar/protocol/context';
import { localDocumentBindingManifest } from '../local-tournament/local-document-adapter.js';
import type { LocalTournamentStore } from '../local-tournament/local-tournament-store.js';
import type { LocalBo3BpRules } from '@mizar/protocol/bp';

import { SerialCommitQueue } from '../infrastructure/serial-commit.js';
import type { MatchSelection, MatchSelectionStore } from './selection-store.js';
import { isPlayedMap, sameManifestPlan } from './manifest-plan.js';
import { SourceLoadError, sourceErrorEvidence, type SourceFailureCode } from './source-error.js';
import {
  type ContextFreshness,
  type ContextOrigin,
  type MatchContextBinding,
  type MatchContextStoreIssue,
  type MatchManifestLkgSaveOptions,
  type MatchManifestLkgStore,
  type LocalAuthoringMode,
  isLocalBinding,
  isStandaloneLocalMatch,
} from './lkg-store.js';

export interface MatchContextSource {
  readonly kind: Exclude<ContextOrigin, 'cache'>;
  /** Expected network/source failures must reject with SourceLoadError. */
  readonly load: () => Promise<unknown>;
}

export type MatchContextControllerIssueCode =
  | 'source_load_failed'
  | 'source_invalid'
  | 'source_match_mismatch'
  | 'source_conversion_failed'
  | 'lkg_fallback'
  | 'memory_fallback'
  | 'lkg_unavailable'
  | 'lkg_persistence_failed'
  | 'rivalhub_candidate_pending'
  | 'local_identity_mismatch'
  | 'selection_stale';

export interface MatchContextControllerIssue {
  readonly code: MatchContextControllerIssueCode;
  readonly message: string;
  readonly diagnostics?: readonly ContractDiagnostic[];
  readonly stage?: 'manifest' | 'match_document';
  readonly storeIssue?: MatchContextStoreIssue;
  readonly sourceFailure?: SourceFailureCode;
  readonly sourceEvidence?: ReturnType<typeof sourceErrorEvidence>;
}

export interface MatchContextSelectionSuccess {
  readonly ok: true;
  readonly binding: MatchContextBinding;
  readonly diagnostics: readonly MatchContextControllerIssue[];
}

export interface MatchContextSelectionFailure {
  readonly ok: false;
  readonly requestedMatchId: string;
  readonly diagnostics: readonly MatchContextControllerIssue[];
}

export type MatchContextSelectionResult =
  MatchContextSelectionSuccess | MatchContextSelectionFailure;

export interface MatchContextControllerOptions {
  readonly lkgStore: MatchManifestLkgStore;
  readonly selectionStore?: MatchSelectionStore;
  readonly initialBinding?: MatchContextBinding;
}

export interface PendingOnlineMatchCandidate {
  readonly binding: MatchContextBinding;
  readonly revision: string;
}

function controllerIssue(
  code: MatchContextControllerIssueCode,
  message: string,
  details: Omit<MatchContextControllerIssue, 'code' | 'message'> = {},
): MatchContextControllerIssue {
  return { code, message, ...details };
}

function preservesLocalMatchIdentity(
  current: BroadcastManifest,
  candidate: BroadcastManifest,
): boolean {
  const stableMatch = (match: BroadcastManifest['match']) => ({
    ...match,
    competition: { ...match.competition, name: '', slug: '' },
    format: 'bo1',
    stage: '',
  });
  const stableEntrants = (manifest: BroadcastManifest) => ({
    a: { entryId: manifest.entrants.a.entryId, roster: manifest.entrants.a.roster },
    b: { entryId: manifest.entrants.b.entryId, roster: manifest.entrants.b.roster },
  });
  if (
    current.match.matchId !== candidate.match.matchId ||
    current.match.competition?.competitionId !== candidate.match.competition?.competitionId ||
    !isDeepStrictEqual(stableMatch(current.match), stableMatch(candidate.match)) ||
    !isDeepStrictEqual(stableEntrants(current), stableEntrants(candidate)) ||
    !isDeepStrictEqual(current.commentators, candidate.commentators)
  )
    return false;

  const candidateMaps = new Map(candidate.maps.map((map) => [map.mapOrder, map]));
  return current.maps
    .filter(isPlayedMap)
    .every((map) => isDeepStrictEqual(map, candidateMaps.get(map.mapOrder)));
}

function preservesBoundMatch(current: MatchContextBinding, candidate: BroadcastManifest): boolean {
  if (isStandaloneLocalMatch(current))
    return preservesLocalMatchIdentity(current.manifest, candidate);
  return (
    isDeepStrictEqual(current.manifest.match, candidate.match) &&
    isDeepStrictEqual(current.manifest.entrants, candidate.entrants) &&
    isDeepStrictEqual(current.manifest.commentators, candidate.commentators) &&
    current.manifest.maps.filter(isPlayedMap).every((map) =>
      isDeepStrictEqual(
        map,
        candidate.maps.find((candidateMap) => candidateMap.mapOrder === map.mapOrder),
      ),
    )
  );
}

export class MatchContextController {
  private readonly lkgStore: MatchManifestLkgStore;
  private readonly bindingListeners = new Set<
    (binding: MatchContextBinding | undefined, previous: MatchContextBinding | undefined) => void
  >();
  private readonly commitQueue = new SerialCommitQueue();
  private activeBinding: MatchContextBinding | undefined;
  private rehearsalBinding: MatchContextBinding | undefined;
  private activeAcquiredAt = new Date().toISOString();
  private pendingOnlineCandidate: PendingOnlineMatchCandidate | undefined;
  private bindingRevision = 0;
  private readonly revisionEpoch = randomUUID();
  private selectionRequest = 0;
  private onlineCandidateAcquisition: symbol | undefined;

  private readonly selectionStore: MatchSelectionStore | undefined;
  private localStore: LocalTournamentStore | undefined;

  attachLocalStore(store: LocalTournamentStore): void {
    this.localStore = store;
  }

  private async persistSelection(selection: MatchSelection, canCommit?: () => boolean) {
    if (this.selectionStore && !(await this.selectionStore.write(selection, canCommit)))
      throw new Error('local_context_conflict');
  }

  constructor(options: MatchContextControllerOptions) {
    this.lkgStore = options.lkgStore;
    this.selectionStore = options.selectionStore;
    this.activeBinding = options.initialBinding;
    this.bindingRevision = options.initialBinding === undefined ? 0 : 1;
  }

  private temporary = false;
  private suspendedBinding: MatchContextBinding | undefined;

  isTemporary(): boolean {
    return this.temporary;
  }

  /** Quarantine invalidates in-flight selections and drains the existing commit owner. */
  async beginTemporary(input?: unknown): Promise<void> {
    this.temporary = true;
    this.selectionRequest++;
    await this.commitQueue.run(() => {
      this.suspendedBinding = this.activeBinding;
      this.clearActiveBinding();
      this.pendingOnlineCandidate = undefined;
      this.onlineCandidateAcquisition = undefined;
      if (input === undefined) return;
      const document = parseMatchDocumentV1(input);
      this.setActive({
        manifest: localDocumentBindingManifest(document),
        context: document,
        origin: 'local',
        freshness: 'fresh',
        localAuthoringMode: 'standalone',
        diagnostics: [],
      });
    });
  }

  /** Restore under the quarantine lock: background selectors stay excluded until marker removal. */
  async restoreTemporaryBinding(): Promise<MatchContextBinding | undefined> {
    if (!this.temporary) throw new Error('demo_test_not_active');
    return this.commitQueue.run(async () => {
      const previous = this.suspendedBinding ?? (await this.readSelectedBinding());
      this.clearActiveBinding();
      if (previous !== undefined) this.setActive(previous);
      return previous;
    });
  }

  endTemporary(): void {
    this.suspendedBinding = undefined;
    this.temporary = false;
  }

  private requireFormal(): void {
    if (this.temporary) throw new Error('demo_test_active');
  }

  getActiveBinding(): MatchContextBinding | undefined {
    return this.rehearsalBinding ?? this.activeBinding;
  }

  isFormalMatchBound(matchId: string): boolean {
    return this.activeBinding?.context.matchId === matchId;
  }

  getActiveDocumentEnvelope(): ContextEnvelope<MatchDocumentV1> | null {
    const binding = this.getActiveBinding();
    if (binding === undefined) return null;
    const document =
      'schemaVersion' in binding.context
        ? parseMatchDocumentV1(binding.context)
        : toMatchDocumentV1(binding.manifest);
    return {
      document,
      source: binding.origin === 'online' ? 'rivalhub' : binding.origin,
      ...(binding.origin === 'cache' && binding.cachedFrom !== undefined
        ? {
            cachedFrom:
              binding.cachedFrom === 'online' ? ('rivalhub' as const) : binding.cachedFrom,
          }
        : {}),
      revision: binding.manifest.revision,
      freshness: binding.freshness,
      acquiredAt: binding.storedAt ?? this.activeAcquiredAt,
      diagnostics: binding.diagnostics.map((diagnostic) => diagnostic.code),
    };
  }

  getActiveRevision(): string {
    return `${this.revisionEpoch}:${this.bindingRevision}`;
  }

  /** A Mizar-owned local document is persisted by LocalTournamentStore first. */
  activateLocalDocument(input: unknown): MatchContextBinding {
    this.requireFormal();
    const document: MatchDocumentV1 = parseMatchDocumentV1(input);
    const manifest = localDocumentBindingManifest(document);
    this.selectionRequest += 1;
    const binding: MatchContextBinding = {
      manifest,
      context: document,
      origin: 'local',
      freshness: 'fresh',
      localAuthoringMode: 'standalone',
      diagnostics: [],
    };
    this.setActive(binding);
    return binding;
  }

  /** Save a current local match, or create and select the first BP match, as one guarded operation. */
  async saveCurrentLocalMatch(
    store: LocalTournamentStore,
    input: unknown,
    expectedRevision: string,
    options: {
      create?: boolean;
      bo3Rules?: LocalBo3BpRules;
      canCommit?: () => boolean;
      canActivate?: () => boolean;
    } = {},
  ): Promise<MatchContextBinding> {
    this.requireFormal();
    if (expectedRevision !== this.getActiveRevision()) throw new Error('local_context_conflict');
    const document = parseMatchDocumentV1(input);
    localDocumentBindingManifest(document);
    const generation = this.selectionRequest;
    const isCurrent = () =>
      !this.temporary &&
      generation === this.selectionRequest &&
      expectedRevision === this.getActiveRevision();
    const canCommit = () => isCurrent() && (options.canCommit?.() ?? true);
    return this.commitQueue.run(async () => {
      if (!canCommit()) throw new Error('local_context_conflict');
      const current = this.activeBinding;
      if (
        options.create
          ? current !== undefined
          : current?.origin !== 'local' || current.localAuthoringMode !== 'standalone'
      )
        throw new Error('local_match_not_selected');
      if (current && current.context.matchId !== document.matchId)
        throw new Error('local_match_mismatch');
      let saved: MatchDocumentV1;
      try {
        saved = options.create
          ? await store.addMatch(document, options.bo3Rules, canCommit)
          : await store.saveMatch(document, canCommit);
      } catch (error) {
        if (!canCommit()) throw new Error('local_context_conflict', { cause: error });
        throw error;
      }
      if (!isCurrent() || !(options.canActivate?.() ?? true))
        throw new Error('local_context_conflict');
      const latest = store.getSnapshot().matches.find((match) => match.matchId === saved.matchId);
      if (!latest) throw new Error('local_match_not_found');
      await this.persistSelection({ origin: 'local', matchId: saved.matchId }, canCommit);
      return this.activateLocalDocument(latest);
    });
  }

  /** Explicit selection invalidates older in-flight saves before its first await. */
  async selectLocalTournamentMatch(store: LocalTournamentStore, matchId: string): Promise<void> {
    this.requireFormal();
    const generation = ++this.selectionRequest;
    const canCommit = () => !this.temporary && generation === this.selectionRequest;
    await this.commitQueue.run(async () => {
      if (!canCommit()) throw new Error('local_context_conflict');
      const document = store.readMatch(matchId);
      await this.persistSelection({ origin: 'local', matchId }, canCommit);
      this.activateLocalDocument(document);
    });
  }

  /** Creating a match is also an explicit selection. */
  async createLocalTournamentMatch(
    store: LocalTournamentStore,
    input: Parameters<LocalTournamentStore['createMatch']>[0],
    guard: () => boolean = () => true,
    canActivate: () => boolean = () => true,
  ): Promise<MatchDocumentV1> {
    this.requireFormal();
    const generation = ++this.selectionRequest;
    const isCurrent = () => !this.temporary && generation === this.selectionRequest;
    const canCommit = () => isCurrent() && guard();
    return this.commitQueue.run(async () => {
      if (!canCommit()) throw new Error('local_context_conflict');
      let document: MatchDocumentV1;
      try {
        document = await store.createMatch(input, canCommit);
      } catch (error) {
        if (!canCommit()) throw new Error('local_context_conflict', { cause: error });
        throw error;
      }
      if (!isCurrent() || !canActivate()) throw new Error('local_context_conflict');
      const latest = store
        .getSnapshot()
        .matches.find((match) => match.matchId === document.matchId);
      if (!latest) throw new Error('local_match_not_found');
      await this.persistSelection({ origin: 'local', matchId: latest.matchId }, canCommit);
      this.activateLocalDocument(latest);
      return latest;
    });
  }

  /** Event edits remain library operations; refresh the same active local match if still current. */
  async saveLocalEvent(
    store: LocalTournamentStore,
    input: Parameters<LocalTournamentStore['saveEvent']>[0],
  ): Promise<void> {
    this.requireFormal();
    await this.commitQueue.run(async () => {
      this.requireFormal();
      // A preceding selection may have changed which local match this event affects.
      const generation = this.selectionRequest;
      const revision = this.getActiveRevision();
      const active = this.activeBinding;
      const affected =
        active?.origin === 'local' &&
        active.localAuthoringMode === 'standalone' &&
        active.context.competition?.competitionId === input.eventId;
      const canCommit = () =>
        !this.temporary &&
        generation === this.selectionRequest &&
        revision === this.getActiveRevision();
      if (affected && !canCommit()) throw new Error('local_context_conflict');
      try {
        await store.saveEvent(input, affected ? canCommit : undefined);
      } catch (error) {
        if (affected && !canCommit()) throw new Error('local_context_conflict', { cause: error });
        throw error;
      }
      if (!affected) return;
      if (!canCommit()) throw new Error('local_context_conflict');
      const updated = store
        .getSnapshot()
        .matches.find((match) => match.matchId === active!.context.matchId);
      if (updated) this.activateLocalDocument(updated);
    });
  }

  /** Development rehearsal uses the production conversion path without persisting a fake authority. */
  activateFixture(input: unknown): MatchContextBinding {
    this.requireFormal();
    const validated = validateBroadcastManifest(input);
    if (!validated.ok) throw new Error('Rivals 示例比赛资料无效。');
    const context = toMatchDocumentV1(validated.value);
    this.selectionRequest += 1;
    const binding: MatchContextBinding = {
      manifest: validated.value,
      context,
      origin: 'fixture',
      freshness: 'fresh',
      diagnostics: validated.diagnostics,
    };
    const previous = this.getActiveBinding();
    this.rehearsalBinding = binding;
    this.activeAcquiredAt = new Date().toISOString();
    this.bindingRevision++;
    this.notifyBinding(previous);
    return binding;
  }

  stopFixture(): void {
    const previous = this.rehearsalBinding;
    if (!previous) return;
    this.rehearsalBinding = undefined;
    this.bindingRevision++;
    this.notifyBinding(previous);
  }

  isOnlineCandidateLoading(): boolean {
    return this.onlineCandidateAcquisition !== undefined;
  }

  getPendingOnlineCandidate(): PendingOnlineMatchCandidate | undefined {
    const candidate = this.pendingOnlineCandidate;
    return candidate === undefined
      ? undefined
      : { binding: candidate.binding, revision: candidate.revision };
  }

  async clearActive(): Promise<void> {
    this.requireFormal();
    this.selectionRequest += 1;
    this.onlineCandidateAcquisition = undefined;
    this.pendingOnlineCandidate = undefined;
    await this.commitQueue.run(async () => {
      await this.persistSelection(null);
      this.clearActiveBinding();
    });
  }

  subscribeBinding(
    listener: (
      binding: MatchContextBinding | undefined,
      previous: MatchContextBinding | undefined,
    ) => void,
  ): () => void {
    this.bindingListeners.add(listener);
    return () => {
      this.bindingListeners.delete(listener);
    };
  }

  private notifyBinding(previous: MatchContextBinding | undefined): void {
    const binding = this.getActiveBinding();
    for (const listener of this.bindingListeners) listener(binding, previous);
  }

  private clearActiveBinding(): void {
    if (this.getActiveBinding() === undefined) return;
    if (isLocalBinding(this.activeBinding)) {
      this.onlineCandidateAcquisition = undefined;
      this.pendingOnlineCandidate = undefined;
    }
    const previous = this.getActiveBinding();
    this.rehearsalBinding = undefined;
    this.activeBinding = undefined;
    this.bindingRevision += 1;
    this.notifyBinding(previous);
  }

  private setActive(binding: MatchContextBinding): void {
    if (isLocalBinding(this.activeBinding) && !isLocalBinding(binding)) {
      this.onlineCandidateAcquisition = undefined;
      this.pendingOnlineCandidate = undefined;
    }
    const previous = this.getActiveBinding();
    this.rehearsalBinding = undefined;
    this.activeBinding = binding;
    this.activeAcquiredAt = new Date().toISOString();
    this.bindingRevision += 1;
    this.notifyBinding(previous);
  }

  async selectMatch(
    requestedMatchId: string,
    source: MatchContextSource,
  ): Promise<MatchContextSelectionResult> {
    if (this.temporary) return this.staleSelectionResult('');
    if (source.kind === 'online' && this.hasLocalOverride()) {
      const candidateRequest = Symbol();
      this.onlineCandidateAcquisition = candidateRequest;
      const isLatestCandidate = () => candidateRequest === this.onlineCandidateAcquisition;
      try {
        return await this.stageOnlineCandidate(requestedMatchId, source, isLatestCandidate);
      } finally {
        if (this.onlineCandidateAcquisition === candidateRequest)
          this.onlineCandidateAcquisition = undefined;
      }
    }
    const generation = ++this.selectionRequest;
    const isCurrent = () => generation === this.selectionRequest;
    await this.commitQueue.run(() => {
      if (isCurrent() && this.activeBinding?.context.matchId !== requestedMatchId)
        this.clearActiveBinding();
    });
    if (!isCurrent()) return this.staleSelectionResult(requestedMatchId);

    let candidate: unknown;
    try {
      candidate = await source.load();
    } catch (error: unknown) {
      if (!(error instanceof SourceLoadError)) throw error;
      return this.useFallback(generation, requestedMatchId, [
        controllerIssue('source_load_failed', 'Manifest source 加载失败。', {
          sourceFailure: error.code,
          sourceEvidence: sourceErrorEvidence(error),
        }),
      ]);
    }

    const validated = validateBroadcastManifest(candidate);
    if (!validated.ok) {
      return this.useFallback(generation, requestedMatchId, [
        controllerIssue('source_invalid', 'Manifest source 未通过 validation。', {
          diagnostics: validated.diagnostics,
          sourceFailure: 'invalid_manifest',
        }),
      ]);
    }
    if (validated.value.match.matchId !== requestedMatchId) {
      return this.useFallback(generation, requestedMatchId, [
        controllerIssue('source_match_mismatch', 'Manifest source matchId 与请求不一致。', {
          sourceFailure: 'match_mismatch',
        }),
      ]);
    }

    let context;
    try {
      context = toMatchDocumentV1(validated.value);
    } catch (error: unknown) {
      if (!(error instanceof BroadcastManifestConversionError)) throw error;
      return {
        ok: false,
        requestedMatchId,
        diagnostics: [
          controllerIssue(
            'source_conversion_failed',
            'Manifest candidate 无法转换为 MatchContext。',
            { diagnostics: error.diagnostics, stage: error.stage },
          ),
        ],
      };
    }

    return this.commitQueue.run(async () => {
      if (!isCurrent()) return this.staleSelectionResult(requestedMatchId);

      const saveOptions: MatchManifestLkgSaveOptions = { canCommit: isCurrent };
      const saved =
        source.kind === 'online'
          ? await this.lkgStore.save(validated.value, saveOptions)
          : undefined;
      if (!isCurrent() || (saved?.ok === false && saved.issue.code === 'lkg_commit_stale')) {
        return this.staleSelectionResult(requestedMatchId);
      }

      const diagnostics: MatchContextControllerIssue[] = [];
      if (saved?.ok === false) {
        diagnostics.push(
          controllerIssue(
            'lkg_persistence_failed',
            '当前 candidate 有效，但未能更新 Manifest LKG。',
            {
              storeIssue: saved.issue,
            },
          ),
        );
      }
      const binding: MatchContextBinding = {
        manifest: validated.value,
        context,
        origin: source.kind,
        freshness: 'fresh',
        localAuthoringMode: 'bound-overlay',
        diagnostics: validated.diagnostics,
      };
      if (source.kind === 'online')
        await this.persistSelection({ origin: 'online', matchId: requestedMatchId }, isCurrent);
      this.setActive(binding);
      return { ok: true, binding, diagnostics };
    });
  }

  async selectLocalMatch(
    candidate: unknown,
    expectedBindingRevision: string,
  ): Promise<MatchContextSelectionResult> {
    if (this.temporary) return this.staleSelectionResult('');
    const generation = ++this.selectionRequest;
    const isCurrent = () => generation === this.selectionRequest;
    const validated = validateBroadcastManifest(candidate);
    if (!validated.ok) {
      return {
        ok: false,
        requestedMatchId: '',
        diagnostics: [
          controllerIssue('source_invalid', '本地 BP 未通过 Manifest validation。', {
            diagnostics: validated.diagnostics,
          }),
        ],
      };
    }
    let context;
    try {
      context = toMatchDocumentV1(validated.value);
    } catch (error: unknown) {
      if (!(error instanceof BroadcastManifestConversionError)) throw error;
      return {
        ok: false,
        requestedMatchId: validated.value.match.matchId,
        diagnostics: [
          controllerIssue('source_conversion_failed', '本地 BP 无法转换为比赛上下文。', {
            diagnostics: error.diagnostics,
            stage: error.stage,
          }),
        ],
      };
    }

    return this.commitQueue.run(async () => {
      if (!isCurrent() || expectedBindingRevision !== this.getActiveRevision())
        return this.staleSelectionResult(validated.value.match.matchId);
      const current = this.activeBinding;
      if (current !== undefined && !preservesBoundMatch(current, validated.value))
        return {
          ok: false,
          requestedMatchId: validated.value.match.matchId,
          diagnostics: [
            controllerIssue(
              'local_identity_mismatch',
              '本地 BP 只能更新当前比赛的 BP，不能替换已绑定的比赛或参赛身份。',
            ),
          ],
        };
      const authoringMode: LocalAuthoringMode =
        current === undefined || isStandaloneLocalMatch(current) ? 'standalone' : 'bound-overlay';
      const canCommit = () => isCurrent() && expectedBindingRevision === this.getActiveRevision();
      try {
        if (this.localStore && authoringMode === 'bound-overlay')
          await this.localStore.saveBoundBp(context, canCommit);
        if (!canCommit()) return this.staleSelectionResult(validated.value.match.matchId);
        if (this.localStore && authoringMode === 'bound-overlay')
          await this.persistSelection({ origin: 'local-bp', matchId: context.matchId }, canCommit);
      } catch {
        if (!canCommit()) return this.staleSelectionResult(validated.value.match.matchId);
        return {
          ok: false,
          requestedMatchId: context.matchId,
          diagnostics: [
            controllerIssue('lkg_persistence_failed', '本地 BP 未能安全保存，当前比赛保持不变。'),
          ],
        };
      }
      const binding: MatchContextBinding = {
        manifest: validated.value,
        context,
        origin: 'local',
        freshness: 'fresh',
        localAuthoringMode: authoringMode,
        diagnostics: validated.diagnostics,
      };
      this.setActive(binding);
      return { ok: true, binding, diagnostics: [] };
    });
  }

  async restoreLatest(): Promise<MatchContextBinding | undefined> {
    return this.commitQueue.run(async () => {
      if (this.temporary || this.activeBinding) return this.activeBinding;
      const selected = await this.readSelectedBinding();
      if (selected) this.setActive(selected);
      return selected;
    });
  }

  private async readSelectedBinding(): Promise<MatchContextBinding | undefined> {
    const stored = await this.selectionStore?.read();
    const available = this.localStore?.getAvailability().available;
    const legacyMatchId = available ? this.localStore?.legacySelectedMatchId() : null;
    const selection =
      stored === undefined && legacyMatchId
        ? { origin: 'local' as const, matchId: legacyMatchId }
        : stored;
    if (selection === null) return undefined;
    if (selection?.origin === 'local' || selection?.origin === 'local-bp') {
      if (!available) return undefined;
      const standalone = selection.origin === 'local';
      const state = this.localStore!.getSnapshot();
      const match = standalone
        ? state.matches.find((item) => item.matchId === selection.matchId && !item.archived)
        : state.boundBp;
      if (match?.matchId !== selection.matchId) return undefined;
      const document = parseMatchDocumentV1(match);
      if (stored === undefined) await this.persistSelection(selection);
      return {
        manifest: localDocumentBindingManifest(document),
        context: document,
        origin: 'local',
        freshness: 'fresh',
        localAuthoringMode: standalone ? 'standalone' : 'bound-overlay',
        diagnostics: [],
      };
    }
    const cached = selection
      ? await this.lkgStore.read(selection.matchId)
      : await this.lkgStore.readLatest();
    if (!cached.ok || cached.value.cachedFrom !== 'online') return undefined;
    if (stored === undefined)
      await this.persistSelection({ origin: 'online', matchId: cached.value.context.matchId });
    return cached.value;
  }

  async activatePendingOnlineMatch(
    expectedBindingRevision: string,
    expectedPendingRevision: string,
    canActivate: () => boolean = () => true,
  ): Promise<MatchContextSelectionResult> {
    if (this.temporary) return this.staleSelectionResult('');
    const pending = this.pendingOnlineCandidate;
    if (
      pending === undefined ||
      !canActivate() ||
      pending.revision !== expectedPendingRevision ||
      this.onlineCandidateAcquisition !== undefined ||
      expectedBindingRevision !== this.getActiveRevision()
    )
      return this.staleSelectionResult(pending?.binding.context.matchId ?? '');
    const generation = ++this.selectionRequest;
    const isCurrent = () =>
      canActivate() &&
      generation === this.selectionRequest &&
      this.onlineCandidateAcquisition === undefined &&
      expectedBindingRevision === this.getActiveRevision() &&
      this.pendingOnlineCandidate?.revision === expectedPendingRevision;
    return this.commitQueue.run(async () => {
      if (!isCurrent()) return this.staleSelectionResult(pending.binding.context.matchId);
      const saved = await this.lkgStore.save(pending.binding.manifest, {
        canCommit: isCurrent,
      });
      if (!isCurrent() || (saved?.ok === false && saved.issue.code === 'lkg_commit_stale'))
        return this.staleSelectionResult(pending.binding.context.matchId);
      if (!saved.ok) {
        return {
          ok: false,
          requestedMatchId: pending.binding.context.matchId,
          diagnostics: [
            controllerIssue(
              'lkg_persistence_failed',
              '无法安全切回 RivalHub BP，本地比赛保持不变。',
              {
                storeIssue: saved.issue,
              },
            ),
          ],
        };
      }
      await this.persistSelection(
        { origin: 'online', matchId: pending.binding.context.matchId },
        isCurrent,
      );
      this.pendingOnlineCandidate = undefined;
      this.setActive(pending.binding);
      return { ok: true, binding: pending.binding, diagnostics: [] };
    });
  }

  private hasLocalOverride(): boolean {
    return isLocalBinding(this.activeBinding);
  }

  /** Refresh the selected match without silently replacing a locally authored map plan. */
  async refreshOnlineMatch(
    source: MatchContextSource,
    allowPlanUpdate: () => boolean = () => false,
  ) {
    if (this.temporary || this.rehearsalBinding) return this.staleSelectionResult('');
    const active = this.activeBinding;
    const revision = this.getActiveRevision();
    if (!active || isStandaloneLocalMatch(active)) return this.staleSelectionResult('');
    // Background work must not supersede an explicit selection, including its
    // network phase before a candidate exists.
    if (
      this.onlineCandidateAcquisition !== undefined ||
      (this.pendingOnlineCandidate &&
        this.pendingOnlineCandidate.binding.context.matchId !== active.context.matchId)
    )
      return this.staleSelectionResult(active.context.matchId);
    const result = await this.stageOnlineMatch(active.context.matchId, source);
    if (
      !result.ok ||
      revision !== this.getActiveRevision() ||
      this.onlineCandidateAcquisition !== undefined
    )
      return result;
    const pending = this.pendingOnlineCandidate;
    if (!pending) return result;
    const next = pending.binding.manifest;
    const current = active.manifest;
    if (
      next.match.competition?.competitionId !== current.match.competition?.competitionId ||
      next.match.format !== current.match.format ||
      next.entrants.a.entryId !== current.entrants.a.entryId ||
      next.entrants.b.entryId !== current.entrants.b.entryId
    )
      return result;
    // Results are mutable website evidence, not changes to the execution plan.
    const samePlan = sameManifestPlan(current, next);
    const canActivate = () => samePlan || (!isLocalBinding(active) && allowPlanUpdate());
    if (canActivate())
      return this.activatePendingOnlineMatch(revision, pending.revision, canActivate);
    // Refresh roster/commentators even while a local BP conflict awaits confirmation.
    if (!isLocalBinding(active)) return result;
    return this.commitQueue.run(async () => {
      const canCommit = () =>
        this.onlineCandidateAcquisition === undefined &&
        revision === this.getActiveRevision() &&
        this.pendingOnlineCandidate?.revision === pending.revision;
      if (!canCommit()) return this.staleSelectionResult(current.match.matchId);
      const manifest = { ...next, maps: current.maps, veto: current.veto };
      const validated = validateBroadcastManifest(manifest);
      if (!validated.ok)
        return {
          ok: false as const,
          requestedMatchId: current.match.matchId,
          diagnostics: [
            controllerIssue('source_invalid', '网站资料与本地 BP 不兼容，请核对并确认网站候选。', {
              diagnostics: validated.diagnostics,
            }),
          ],
        };
      if (isDeepStrictEqual(active.manifest, validated.value)) {
        if (active.freshness !== 'fresh' || active.sourceFailure != null)
          this.setActive({ ...active, freshness: 'fresh', sourceFailure: null });
        return { ...result, binding: this.activeBinding! };
      }
      const context = toMatchDocumentV1(validated.value);
      if (!canCommit()) return this.staleSelectionResult(current.match.matchId);
      if (!isDeepStrictEqual(active.manifest, validated.value))
        this.setActive({
          ...active,
          manifest: validated.value,
          context,
          freshness: 'fresh',
          sourceFailure: null,
          diagnostics: validated.diagnostics,
        });
      return { ok: true as const, binding: this.activeBinding!, diagnostics: result.diagnostics };
    });
  }

  /** One explicit library action stages fresh data and commits that same selection. */
  async loadOnlineMatch(requestedMatchId: string, source: MatchContextSource) {
    const contextRevision = this.getActiveRevision();
    const result = await this.stageOnlineMatch(requestedMatchId, source);
    if (!result.ok) return result;
    if (
      contextRevision !== this.getActiveRevision() ||
      this.onlineCandidateAcquisition !== undefined
    )
      return this.staleSelectionResult(requestedMatchId);
    const pending = this.pendingOnlineCandidate;
    if (pending === undefined) {
      const binding = this.activeBinding;
      return binding?.origin === 'online' && binding.context.matchId === requestedMatchId
        ? { ok: true as const, binding, diagnostics: [] }
        : this.staleSelectionResult(requestedMatchId);
    }
    if (pending.binding.context.matchId !== requestedMatchId)
      return this.staleSelectionResult(requestedMatchId);
    return this.activatePendingOnlineMatch(contextRevision, pending.revision);
  }

  /** Network refresh only stages a candidate; explicit operator confirmation owns activation. */
  async stageOnlineMatch(requestedMatchId: string, source: MatchContextSource) {
    if (this.temporary) return this.staleSelectionResult(requestedMatchId);
    const acquisition = Symbol();
    this.onlineCandidateAcquisition = acquisition;
    try {
      const result = await this.stageOnlineCandidate(
        requestedMatchId,
        source,
        () => acquisition === this.onlineCandidateAcquisition,
        true,
      );
      if (
        !result.ok &&
        result.diagnostics.some((item) => item.sourceFailure !== undefined) &&
        acquisition === this.onlineCandidateAcquisition &&
        this.activeBinding !== undefined &&
        !isStandaloneLocalMatch(this.activeBinding) &&
        this.activeBinding.context.matchId === requestedMatchId
      ) {
        await this.commitQueue.run(() => {
          if (
            acquisition === this.onlineCandidateAcquisition &&
            this.activeBinding !== undefined &&
            !isStandaloneLocalMatch(this.activeBinding) &&
            this.activeBinding.context.matchId === requestedMatchId &&
            (this.activeBinding.freshness !== 'stale' ||
              this.activeBinding.sourceFailure !==
                (result.diagnostics.find((item) => item.sourceFailure)?.sourceFailure ??
                  'unavailable'))
          )
            this.setActive({
              ...this.activeBinding,
              freshness: 'stale',
              sourceFailure:
                result.diagnostics.find((item) => item.sourceFailure)?.sourceFailure ??
                'unavailable',
            });
        });
      }
      return result;
    } finally {
      if (this.onlineCandidateAcquisition === acquisition)
        this.onlineCandidateAcquisition = undefined;
    }
  }

  private async stageOnlineCandidate(
    requestedMatchId: string,
    source: MatchContextSource,
    isCurrent: () => boolean,
    allowWithoutLocal = false,
  ): Promise<MatchContextSelectionResult> {
    if (this.temporary) return this.staleSelectionResult('');
    let candidate: unknown;
    try {
      candidate = await source.load();
    } catch (error: unknown) {
      if (!(error instanceof SourceLoadError)) throw error;
      if (!isCurrent()) return this.staleSelectionResult(requestedMatchId);
      return {
        ok: false,
        requestedMatchId,
        diagnostics: [
          controllerIssue('source_load_failed', 'RivalHub 比赛资料当前不可用，已加载资料仍保持。', {
            sourceFailure: error.code,
            sourceEvidence: sourceErrorEvidence(error),
          }),
        ],
      };
    }
    if (!isCurrent()) return this.staleSelectionResult(requestedMatchId);
    const validated = validateBroadcastManifest(candidate);
    if (!validated.ok || validated.value.match.matchId !== requestedMatchId) {
      return {
        ok: false,
        requestedMatchId,
        diagnostics: [
          controllerIssue(
            validated.ok ? 'source_match_mismatch' : 'source_invalid',
            'RivalHub BP 暂不可用，本地比赛仍保持。',
            validated.ok
              ? { sourceFailure: 'match_mismatch' }
              : { diagnostics: validated.diagnostics, sourceFailure: 'invalid_manifest' },
          ),
        ],
      };
    }
    let context;
    try {
      context = toMatchDocumentV1(validated.value);
    } catch (error: unknown) {
      if (!(error instanceof BroadcastManifestConversionError)) throw error;
      return {
        ok: false,
        requestedMatchId,
        diagnostics: [
          controllerIssue('source_conversion_failed', 'RivalHub BP 无法转换，本地比赛仍保持。', {
            diagnostics: error.diagnostics,
            stage: error.stage,
            sourceFailure: 'invalid_manifest',
          }),
        ],
      };
    }
    return this.commitQueue.run(() => {
      if (
        !isCurrent() ||
        (!allowWithoutLocal && (!this.hasLocalOverride() || this.activeBinding === undefined))
      )
        return this.staleSelectionResult(requestedMatchId);
      const binding: MatchContextBinding = {
        manifest: validated.value,
        context,
        origin: 'online',
        freshness: 'fresh',
        localAuthoringMode: 'bound-overlay',
        diagnostics: validated.diagnostics,
      };
      if (
        allowWithoutLocal &&
        this.activeBinding?.origin === 'online' &&
        isDeepStrictEqual(this.activeBinding.manifest, binding.manifest)
      ) {
        this.pendingOnlineCandidate = undefined;
        if (this.activeBinding.freshness !== 'fresh' || this.activeBinding.sourceFailure != null)
          this.setActive({ ...this.activeBinding, freshness: 'fresh', sourceFailure: null });
        return { ok: true, binding: this.activeBinding, diagnostics: [] };
      }
      if (!isDeepStrictEqual(this.pendingOnlineCandidate?.binding.manifest, binding.manifest))
        this.pendingOnlineCandidate = { binding, revision: randomUUID() };
      return {
        ok: true,
        binding: this.activeBinding ?? binding,
        diagnostics: [
          controllerIssue(
            'rivalhub_candidate_pending',
            'RivalHub BP 已恢复，等待制作人员确认切回。',
          ),
        ],
      };
    });
  }

  private async useFallback(
    generation: number,
    requestedMatchId: string,
    diagnostics: MatchContextControllerIssue[],
  ): Promise<MatchContextSelectionResult> {
    return this.commitQueue.run(async () => {
      if (generation !== this.selectionRequest) return this.staleSelectionResult(requestedMatchId);

      const current = this.activeBinding;
      if (current?.context.matchId === requestedMatchId) {
        const sourceFailure =
          diagnostics.find((item) => item.sourceFailure)?.sourceFailure ?? 'unavailable';
        const staleBinding: MatchContextBinding = { ...current, freshness: 'stale', sourceFailure };
        diagnostics.push(
          controllerIssue(
            'memory_fallback',
            'Manifest source 失败，继续使用当前同 matchId 的内存 binding，并标记为 stale。',
          ),
        );
        this.setActive(staleBinding);
        return { ok: true, binding: staleBinding, diagnostics };
      }

      const fallback = await this.lkgStore.read(requestedMatchId);
      if (generation !== this.selectionRequest) return this.staleSelectionResult(requestedMatchId);
      if (fallback.ok && fallback.value.cachedFrom === 'online') {
        await this.persistSelection(
          { origin: 'online', matchId: requestedMatchId },
          () => generation === this.selectionRequest,
        );
        diagnostics.push(
          controllerIssue('lkg_fallback', '已使用同一 matchId 的 stale Manifest LKG。'),
        );
        const binding = {
          ...fallback.value,
          sourceFailure:
            diagnostics.find((item) => item.sourceFailure)?.sourceFailure ??
            ('unavailable' as const),
        };
        this.setActive(binding);
        return { ok: true, binding, diagnostics };
      }
      diagnostics.push(
        controllerIssue('lkg_unavailable', '没有可用于该 matchId 的 Manifest LKG。', {
          ...(fallback.ok ? {} : { storeIssue: fallback.issue }),
        }),
      );
      return { ok: false, requestedMatchId, diagnostics };
    });
  }

  private staleSelectionResult(requestedMatchId: string): MatchContextSelectionFailure {
    return {
      ok: false,
      requestedMatchId,
      diagnostics: [
        controllerIssue(
          'selection_stale',
          'MatchContext selection 已被更新的 selection supersede。',
        ),
      ],
    };
  }
}

export function createMatchContextController(
  options: MatchContextControllerOptions,
): MatchContextController {
  return new MatchContextController(options);
}

export type { ContextFreshness, ContextOrigin };
export type { BroadcastManifest };
