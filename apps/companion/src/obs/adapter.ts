import { RepeatedDiagnostic } from '../infrastructure/logging/repeated-diagnostic.js';

import type { ObsConnection, ObsConnectionState } from './connection.js';
import { gameBackgroundReady } from './game-background.js';
import { ObsCaptureWarmup, ObsCaptureWarmupError } from './capture-warmup.js';
import { readCaptureInitialization, type CaptureInitialization } from './capture-initialization.js';
import type { ObsCaptureDiagnostic, ObsConnectionFacts } from '@mizar/protocol/obs';
import {
  assertNoVideoOutput,
  ObsPreparationWriteBlocked,
  ObsVideoError,
  ObsVideoTransaction,
} from './video-transaction.js';
import { ObsAudioCoordinator } from './audio-coordinator.js';
import {
  guardedObs,
  obsAudioModeFailureEvidence,
  obsErrorEvidence,
  obsFailureKind,
  obsFindingReadiness,
} from './prepare-readiness.js';
export { obsAudioModeFailureEvidence, obsErrorEvidence, obsFailureKind };
import { requireSupportedObs } from './version-support.js';
import { ObsActionError } from './action-error.js';
import { readLocalObsConnection } from './local-connection.js';
import { BpOverlayOwner } from './bp-overlay.js';

import { spawn } from 'node:child_process';
import { dirname } from 'node:path';
import { OBSWebSocket } from 'obs-websocket-js';
import type { ProgramSceneId } from '@mizar/protocol/program-scenes';
import type { ObsOutputCommand, ObsOutputPhase, ObsOutputsStatus } from '@mizar/protocol/obs';
import type { ObsAudioRouting } from './audio-routing.js';
import { OBS_COLLECTION, obsDesiredScenes, obsSceneName } from './desired-state.js';

import { ObsOutputController, ObsOutputError } from './outputs.js';
import { readObsProgramEvidence, type ObsProgramEvidence } from './program-evidence.js';
import {
  ObsConfigStore,
  discoverObsExecutable,
  isObsProcessRunning,
  type ObsConfig,
} from './config.js';
import {
  checkObsAudio,
  syncManagedMicrophoneAcrossScenes,
  type ObsInventorySnapshot,
} from './audio.js';
import {
  ObsExitSafetyError,
  checkObsConfiguration,
  repairObsConfiguration,
  alignPreparationScene,
  guardedPreparationWrites,
  prepareCaptureWindow,
  refreshObsBrowserSources,
  switchObsScene,
  type ObsFinding,
  type ObsRpc,
  type ObsSceneSwitchOptions,
} from './reconcile.js';

export interface ObsStatus {
  readonly connection: 'connected' | 'unavailable' | 'password_required' | 'invalid_password';
  readonly configured?: boolean;
  readonly microphone?: ReturnType<ObsAudioCoordinator['microphoneSnapshot']>;
  readonly rpcState?: ObsConnectionState;
  readonly collectionState?: ObsCollectionState;
  readonly connectionFailure?: ReturnType<typeof obsFailureKind>;
  readonly facts?: ObsConnectionFacts;
  readonly currentScene: string | null;
  readonly port: number;
  readonly streaming: boolean | null;
  /** Absent on older observations; consumers must treat absence as unknown. */
  readonly streamPhase?: ObsOutputPhase;
  readonly recording: boolean | null;
  /** Absent on older observations; consumers must treat absence as unknown. */
  readonly recordPhase?: ObsOutputPhase;
  /** True while a stream or recording command is in flight. */
  readonly outputPending?: boolean;
  readonly passwordConfigured: boolean;
  readonly video: null | { readonly canvas: string; readonly output: string; readonly fps: number };
  readonly findings: readonly ObsFinding[];
  readonly programEvidence?: ObsProgramEvidence | null;
}

const TIMEOUT_MS = 4000;
const PROGRAM_EVIDENCE_MS = 750;

export type ObsCollectionState = 'disconnected' | 'switching' | 'managed' | 'external';
export type ObsProgramObservation = 'disconnected' | 'suspended' | 'manual' | 'reconnected';
type PrepareMusic = (valid: () => boolean, guard: (obs: ObsRpc) => ObsRpc) => Promise<void>;
type ProgramObservationListener = (
  kind: ObsProgramObservation,
  scene?: ProgramSceneId | null,
) => void;

export class ObsAdapter {
  private readonly outputs: ObsOutputController;
  private readonly connection: ObsConnection;
  readonly audio: ObsAudioCoordinator;
  private readonly bpOwner: BpOverlayOwner;
  private programChanged: ProgramObservationListener = () => undefined;
  private configurationChanged: () => void = () => undefined;
  private expectedScene: string | undefined;
  private expectedCollection: string | undefined;
  private collection: ObsCollectionState = 'disconnected';

  get collectionState(): ObsCollectionState {
    return this.collection;
  }
  private programContext = new AbortController();
  private automaticContext = new AbortController();

  onProgramChanged(callback: ProgramObservationListener): void {
    this.programChanged = callback;
  }
  onConfigurationChanged(callback: () => void): void {
    this.configurationChanged = callback;
  }
  onBpDisconnect(callback: () => void): void {
    this.bpOwner.onDisconnect(callback);
  }
  private configurationPending = false;
  private preparationController: AbortController | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private findings: ObsFinding[] = [
    { code: 'configuration_unchecked', message: '请检查 OBS 场景配置。' },
  ];

  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryDelay = 5000;
  private recoveryClosed = false;
  private recoveryPaused = false;
  private recoveryAllowed: (() => boolean) | undefined;
  private recoveryTask: Promise<void> | undefined;
  private recoveryRequested = false;
  private recoveryConfiguration: number | undefined;
  private recoveryTargets:
    { activeScene: () => ProgramSceneId; prepareMusic?: PrepareMusic } | undefined;
  private readonly submittedBrowserRefreshes = new Set<string>();
  private micSyncPending: { sceneName: string; sceneItemId: number; enabled: boolean } | undefined;
  private readonly confidenceFailures = new RepeatedDiagnostic((stage, evidence) =>
    this.diagnostic(stage, evidence),
  );
  private readonly recoveryFailures = new RepeatedDiagnostic((stage, evidence) =>
    this.diagnostic(stage, evidence),
  );
  private readonly connectFailures = new RepeatedDiagnostic((stage, evidence) =>
    this.diagnostic(stage, evidence),
  );

  constructor(
    private readonly configStore: ObsConfigStore,
    private readonly browserBaseUrl: string,
    private readonly diagnostic: (stage: string, error: unknown) => void = () => undefined,
    private readonly audioRouting?: ObsAudioRouting,
    private readonly videoTransaction?: ObsVideoTransaction,
    private readonly captureWarmup?: ObsCaptureWarmup,
    private readonly buildId = process.env.MIZAR_APP_VERSION ?? 'development',
  ) {
    this.connection = configStore.connection;
    this.bpOwner = new BpOverlayOwner(this.connection);
    this.audio = new ObsAudioCoordinator({
      configStore: this.configStore,
      audioRouting: this.audioRouting,
      browserBaseUrl: this.browserBaseUrl,
      diagnostic: (stage, error) => this.diagnostic(stage, error),
      observe: (read) => this.observe(read),
      serial: (operation) => this.serial(operation),
      configurationMutation: (operation) => this.configurationMutation(operation),
      withObs: (operation, options) => this.withObs(operation, options),
      withReadObs: (operation, timeoutMs) =>
        this.withReadObs(operation, timeoutMs === undefined ? undefined : { timeoutMs }),
      observationValidity: () => this.observationValidity(),
      requestRecovery: () => this.runRecovery(),
    });
    this.outputs = new ObsOutputController(
      configStore,
      (error, password) => diagnostic('obs_output', obsErrorEvidence(error, password)),
      (kind, name, sceneName) => {
        if (kind === 'initialized') return this.observeCollection(name);
        if (kind === 'outputs-idle') {
          this.runRecovery();
          return;
        }
        if (
          kind === 'disconnected' ||
          kind === 'collection-changing' ||
          kind === 'collection-changed'
        ) {
          const expected =
            this.expectedCollection !== undefined &&
            (kind === 'collection-changing' || name === this.expectedCollection);
          const previous = this.collection;
          this.collection =
            kind === 'disconnected'
              ? 'disconnected'
              : kind === 'collection-changed' && name !== OBS_COLLECTION
                ? 'external'
                : 'switching';
          if (
            kind === 'disconnected' ||
            (kind === 'collection-changed' && (!expected || name !== OBS_COLLECTION))
          )
            this.expectedCollection = undefined;
          this.expectedScene = undefined;
          this.audio.clearMicrophoneObservation();
          this.micSyncPending = undefined;
          clearTimeout(this.recoveryTimer);
          this.recoveryTimer = undefined;
          if (!expected) this.resetProgramContext();
          if (kind === 'disconnected') this.programChanged('disconnected');
          else if (!expected && previous !== 'switching') this.programChanged('suspended');
          return;
        }
        if (this.collection !== 'managed' || this.expectedCollection) return;
        if (name === this.expectedScene) {
          this.expectedScene = undefined;
          return;
        }
        this.resetProgramContext();
        this.programChanged('manual', this.programSceneId(sceneName));
      },
      (event) => {
        if (this.recoveryClosed || this.collection !== 'managed') return;
        if (!obsDesiredScenes(this.browserBaseUrl).some((s) => s.sceneName === event.sceneName))
          return;
        if (this.recoveryTask || this.configurationPending) return;
        this.micSyncPending = {
          sceneName: event.sceneName,
          sceneItemId: event.sceneItemId,
          enabled: event.sceneItemEnabled,
        };
        this.runRecovery();
      },
      () => this.configurationChanged(),
      (sceneUuid) =>
        this.expectedCollection !== undefined ||
        (this.expectedScene !== undefined && this.expectedScene === sceneUuid),
    );
  }

  private programSceneId(name: string | undefined): ProgramSceneId | null {
    return (
      obsDesiredScenes(this.browserBaseUrl).find((scene) => scene.sceneName === name)?.id ?? null
    );
  }

  private async observeCollection(name: string | undefined): Promise<boolean> {
    if (!name) return false;
    const expected = this.expectedCollection === name;
    if (name !== OBS_COLLECTION) {
      const wasManaged = this.collection === 'managed';
      this.collection = 'external';
      if (!expected && wasManaged) this.programChanged('suspended');
      return true;
    }
    const collection = this.connection.observationContext().collectionGeneration;
    const epoch = this.connection.epoch;
    const current = () =>
      epoch === this.connection.epoch &&
      collection === this.connection.observationContext().collectionGeneration;
    const observed = await this.withObs(
      async (obs) => {
        // Recheck the managed inventory before handing control back to the director.
        if (!(await obs.observeManagedResources?.())) return null;
        return obs.call('GetCurrentProgramScene');
      },
      { readOnly: true, reportFailure: current },
    ).catch(() => null);
    if (!observed || !current()) return false;
    this.collection = 'managed';
    if (expected) this.expectedCollection = undefined;
    else
      this.programChanged(
        'reconnected',
        this.programSceneId(
          typeof observed.currentProgramSceneName === 'string'
            ? observed.currentProgramSceneName
            : undefined,
        ),
      );
    this.runRecovery();
    return true;
  }

  private resetProgramContext() {
    this.programContext.abort();
    this.programContext = new AbortController();
  }

  /** Guard an explicit capture warmup against output, ownership and exit changes. */
  async captureWarmupGuard(): Promise<() => boolean> {
    const status = await this.outputs.read();
    const idle = (value: ObsOutputsStatus) =>
      [value.stream, value.record].every(
        (output) => output.active === false && output.phase === 'idle' && output.pending === null,
      );
    const outputEpoch = this.outputs.outputEpoch;
    const epoch = this.connection.epoch;
    const collection = this.connection.observationContext().collectionGeneration;
    if (!this.outputs.hasConfirmedIdleOutputs() || !idle(status))
      throw new ObsVideoError(
        'capture_output_unavailable',
        this.outputs.captureWarmupBlockReason() ?? 'OBS 输出状态正在变化，请等待稳定后重试。',
      );
    const automatic = this.automaticContext.signal;
    return () =>
      this.outputs.outputEpoch === outputEpoch &&
      this.connection.epoch === epoch &&
      this.connection.observationContext().collectionGeneration === collection &&
      this.outputs.hasConfirmedIdleOutputs() &&
      !automatic.aborted &&
      idle(this.outputs.snapshot());
  }

  private async preparationStatus(): Promise<NonNullable<ObsOutputsStatus['preparation']> | null> {
    if (this.collection === 'external' && !this.configurationPending) return null;
    const capture =
      this.captureWarmup && this.connection.connected
        ? await this.withObs((obs) =>
            this.captureWarmup!.status(
              obs,
              !this.recoveryPaused && this.outputs.hasConfirmedIdleOutputs(),
            ),
          ).catch(() => 'cleanup_pending' as const)
        : null;
    return capture ?? (this.configurationPending ? 'checking' : null);
  }

  waitForAutomaticAudioConnection(): boolean {
    return this.outputs.waitForAutomaticAudioConnection();
  }

  setOnOutputActivity(handler: (busy: boolean) => void): void {
    this.outputs.setOnOutputActivity(handler);
  }

  hasActiveStreamOrRecord(): boolean {
    const { stream, record } = this.outputs.snapshot();
    return (
      stream.phase === 'active' ||
      stream.phase === 'reconnecting' ||
      record.phase === 'active' ||
      record.phase === 'paused'
    );
  }

  outputIdleBlockReason(): string | null {
    return this.outputs.captureWarmupBlockReason();
  }

  clearOutputOwnership(): void {
    this.outputs.clearSessionOwnership();
  }

  async outputStatus(includePreparation = true): Promise<ObsOutputsStatus> {
    const outputs = await this.outputs.read().catch(() => this.outputs.snapshot());
    return includePreparation
      ? { ...outputs, preparation: await this.preparationStatus() }
      : outputs;
  }

  outputCommand(
    command: ObsOutputCommand,
    valid: () => boolean = () => true,
  ): Promise<ObsOutputsStatus> {
    const run = async () => {
      try {
        if (!valid())
          throw new ObsOutputError('obs_output_stale', '输出请求已取消，未发送到 OBS。');
        let current = valid;
        if (command.action === 'start') {
          this.outputs.notifyOutputActivity(true);
          if (this.configurationPending)
            throw new ObsOutputError('obs_output_busy', 'OBS 正在准备配置，请等待状态确认。');
          if (!this.connection.connected) await this.outputs.read();
          let preparation = await this.preparationStatus();
          if (preparation === 'cleanup_pending' && command.output === 'stream') {
            const stream = (await this.outputs.read()).stream;
            if (command.expectedRevision !== stream.revision)
              throw new ObsOutputError('obs_output_stale', 'OBS 状态已变化，请核对后重新操作。');
            const program = this.programContext.signal;
            current = () => valid() && !program.aborted;
            try {
              await this.recoverCaptureWarmup(current, false);
            } catch (error) {
              if (error instanceof ObsCaptureWarmupError || error instanceof ObsVideoError)
                throw new ObsOutputError('obs_output_busy', error.message, { cause: error });
              throw error;
            }
            preparation = await this.preparationStatus();
          }
          if (preparation)
            throw new ObsOutputError(
              'obs_output_busy',
              preparation === 'checking'
                ? '正在检查 OBS 游戏画面，请等待准备完成后开始输出。'
                : 'OBS 游戏画面检查未完成，请重新检查后开始输出。',
            );
        }
        await this.outputs.command(command, current);
      } catch (error) {
        if (command.action === 'start' && !this.outputs.hasActiveStreamOrRecord()) {
          this.outputs.notifyOutputActivity(false);
        }
        const config = await this.configStore.read();
        this.diagnostic('obs_output_command', obsErrorEvidence(error, config.password));
        throw error;
      }
      return {
        ...this.outputs.snapshot(),
        preparation:
          command.action === 'stop'
            ? this.configurationPending
              ? 'checking'
              : null
            : await this.preparationStatus(),
      };
    };
    return command.action === 'stop' ? run() : this.serial(run);
  }

  private configurationMutation<T>(run: () => Promise<T>, serialize = true): Promise<T> {
    if (this.configurationPending || this.outputs.busy)
      return Promise.reject(
        new ObsOutputError('obs_output_busy', 'OBS 正在处理操作，请等待状态确认。'),
      );
    this.configurationPending = true;
    return (serialize ? this.serial(run) : run()).finally(() => {
      this.configurationPending = false;
      if (this.recoveryRequested) {
        this.recoveryRequested = false;
        this.runRecovery();
      }
    });
  }

  configure(config: ObsConfig): Promise<void> {
    return this.configurationMutation(() => this.commitConnectionConfig(config));
  }

  useLocalConnection(valid: () => boolean, automatic = false): Promise<void> {
    return this.configurationMutation(async () => {
      if (!valid()) throw new Error('local_obs_changed');
      const saved = await this.configStore.read();
      const { config, stillCurrent } = await readLocalObsConnection(saved.executablePath);
      if (!valid()) throw new Error('local_obs_changed');
      const client = new OBSWebSocket();
      const authenticate = async (password: string) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            client.connect(`ws://127.0.0.1:${config.port}`, password, { eventSubscriptions: 0 }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('local_obs_authentication_failed')),
                TIMEOUT_MS,
              );
            }),
          ]);
          return true;
        } catch {
          return false;
        } finally {
          clearTimeout(timer);
          await client.disconnect().catch(() => undefined);
        }
      };
      const savedVerified =
        !automatic &&
        saved.port === config.port &&
        saved.password !== config.password &&
        (await authenticate(saved.password));
      if (!savedVerified && (!valid() || !(await authenticate(config.password))))
        throw new Error('local_obs_authentication_failed');
      if (!(await stillCurrent()) || !valid()) throw new Error('local_obs_changed');
      await this.commitConnectionConfig(
        savedVerified ? { ...config, password: saved.password } : config,
      );
    });
  }

  private async commitConnectionConfig(config: ObsConfig): Promise<void> {
    await this.configStore.save(config);
  }

  pauseAutomatic(): void {
    this.recoveryPaused = true;
    this.automaticContext.abort();
    this.automaticContext = new AbortController();
    this.micSyncPending = undefined;
    this.recoveryRequested = false;
    this.recoveryConfiguration = undefined;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  resumeAutomatic(): void {
    this.recoveryPaused = false;
  }

  private resourceContext() {
    const epoch = this.connection.epoch;
    const program = this.programContext.signal;
    const output = this.outputs.outputEpoch;
    const configuration = this.outputs.configurationEpoch;
    return () =>
      !program.aborted &&
      epoch === this.connection.epoch &&
      output === this.outputs.outputEpoch &&
      configuration === this.outputs.configurationEpoch;
  }

  private preparationValidity(): () => boolean {
    const findings = this.findings;
    const current = this.observationValidity();
    return () =>
      findings === this.findings &&
      current() &&
      !this.recoveryPaused &&
      this.outputs.canObservePreparation();
  }

  async settleAutomatic(): Promise<void> {
    await Promise.all([this.queue, this.recoveryTask]);
  }

  setRecoveryTargets(activeScene: () => ProgramSceneId, prepareMusic?: PrepareMusic): void {
    this.recoveryTargets = { activeScene, ...(prepareMusic ? { prepareMusic } : {}) };
  }

  startRecovery(production: () => boolean = () => true): void {
    this.recoveryAllowed = production;
    this.runRecovery();
  }

  private runRecovery(): void {
    if (this.recoveryClosed || this.recoveryPaused || this.collection !== 'managed') return;
    if (this.recoveryTask || this.configurationPending) {
      this.recoveryRequested = true;
      return;
    }
    const recoveryAllowed = () =>
      this.recoveryAllowed?.() === true || this.audio.needsModeRecovery();
    const microphoneAllowed = () => this.recoveryAllowed?.() === true;
    if (
      !this.connection.connected ||
      (!this.micSyncPending &&
        !microphoneAllowed() &&
        (!recoveryAllowed() || !this.outputs.hasConfirmedIdleOutputs()))
    )
      return;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    const automatic = this.automaticContext.signal;
    const collection = this.connection.observationContext().collectionGeneration;
    const epoch = this.connection.epoch;
    const valid = () =>
      !automatic.aborted &&
      !this.recoveryClosed &&
      this.collection === 'managed' &&
      collection === this.connection.observationContext().collectionGeneration &&
      epoch === this.connection.epoch;
    const target = this.micSyncPending;
    this.micSyncPending = undefined;
    let retry = false;
    let repairConfiguration: number | undefined;
    let stage = 'obs_microphone_recovery';
    this.recoveryTask = this.serial(async () => {
      if (!valid() || this.configurationPending) return;
      await this.withObs(
        async (connection, endpoint) => {
          const obs = guardedObs(connection, valid);
          if (
            (await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION
          )
            return;
          await syncManagedMicrophoneAcrossScenes(obs, this.browserBaseUrl, target);
          if (microphoneAllowed()) {
            try {
              await this.audio.recoverMicrophone(obs);
              this.recoveryFailures.clear('obs_microphone_recovery');
            } catch (error) {
              if (!valid()) return;
              const kind = obsFailureKind(error);
              this.recoveryFailures.record('obs_microphone_recovery', kind, { kind });
            }
          }
          const configuration = this.outputs.configurationEpoch;
          if (
            this.recoveryTargets &&
            !target &&
            this.recoveryAllowed?.() &&
            this.outputs.hasRunningOutput() &&
            this.outputs.canObservePreparation() &&
            configuration !== this.recoveryConfiguration
          ) {
            repairConfiguration = configuration;
          }
          if (target || !recoveryAllowed() || !this.outputs.hasConfirmedIdleOutputs()) return;
          const idle = () => valid() && recoveryAllowed() && this.outputs.hasConfirmedIdleOutputs();
          const writer =
            obs.withMutationGuard?.(() => {
              if (!idle()) throw new Error('obs_recovery_context_changed');
            }) ?? guardedObs(obs, idle);
          if (this.recoveryAllowed?.()) {
            stage = 'obs_browser_recovery';
            const browserReady = await refreshObsBrowserSources(
              writer,
              this.browserBaseUrl,
              this.submittedBrowserRefreshes,
              this.buildId,
            ).catch((error: unknown) => {
              if (!idle()) throw error;
              this.recoveryFailures.record(stage, obsFailureKind(error), {
                kind: obsFailureKind(error),
              });
              return false;
            });
            retry = !browserReady;
          }
          stage = 'obs_commentary_recovery';
          retry = !(await this.audio.recoverCommentary(writer, endpoint)) || retry;
          if (!retry) {
            this.recoveryDelay = 5000;
            this.recoveryFailures.clear();
          }
        },
        {
          timeoutMs: 12_000,
          diagnosticStage: 'obs_recovery',
          observe: 'collection',
          reportFailure: valid,
        },
      );
    })
      .catch((error: unknown) => {
        if (valid() && this.outputs.hasConfirmedIdleOutputs()) {
          retry = true;
          const kind = obsFailureKind(error);
          this.recoveryFailures.record(stage, kind, { kind });
        }
      })
      .finally(() => {
        this.recoveryTask = undefined;
        const targets = this.recoveryTargets;
        if (targets && repairConfiguration !== undefined && !this.configurationPending) {
          const repairValid = () =>
            valid() &&
            this.recoveryAllowed?.() === true &&
            this.outputs.hasRunningOutput() &&
            this.outputs.canObservePreparation();
          void this.prepare(targets.activeScene, repairValid, targets.prepareMusic)
            .then((findings) => {
              if (obsFindingReadiness(findings).blockingFindings.length === 0) {
                this.recoveryConfiguration = this.outputs.configurationEpoch;
              }
            })
            .catch((error: unknown) => {
              if (!repairValid()) return;
              const kind = obsFailureKind(error);
              this.recoveryFailures.record('obs_incremental_repair', kind, { kind });
            });
        }
        if (this.recoveryRequested) {
          this.recoveryRequested = false;
          this.runRecovery();
        } else if (
          valid() &&
          this.connection.connected &&
          (microphoneAllowed() ||
            (retry && recoveryAllowed() && this.outputs.hasConfirmedIdleOutputs()))
        ) {
          this.recoveryTimer = setTimeout(
            () => this.runRecovery(),
            microphoneAllowed() ? 5000 : this.recoveryDelay,
          );
          this.recoveryTimer.unref();
          if (retry) this.recoveryDelay = Math.min(15_000, this.recoveryDelay * 2);
        }
      });
  }

  async close(): Promise<void> {
    this.recoveryClosed = true;
    this.pauseAutomatic();
    this.preparationController?.abort();
    await this.bpOwner.close();
    await this.outputs.close();
    await this.connection.close();
    await this.settleAutomatic();
    this.connectFailures.clear();
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private observationValidity(): () => boolean {
    const automatic = this.automaticContext.signal;
    const current = this.resourceContext();
    return () => !this.recoveryClosed && !automatic.aborted && current();
  }

  /** Observations never hold the mutation queue; discard superseded results. */
  private async observe<T>(read: () => Promise<T>): Promise<T> {
    await this.outputs.read().catch(() => undefined);
    const current = this.observationValidity();
    const result = await read();
    if (!current())
      throw new ObsVideoError('obs_observation_changed', 'OBS 状态已变化，请重新检查。');
    return result;
  }

  private withReadObs<T>(
    operation: (obs: ObsRpc, endpoint: string) => Promise<T>,
    options: {
      timeoutMs?: number;
      diagnosticStage?: string;
      commitObservation?: (value: T) => void;
    } = {},
  ): Promise<T> {
    return this.withObs(operation, { ...options, observe: 'preparation', readOnly: true });
  }

  private async withObs<T>(
    operation: (obs: ObsRpc, endpoint: string) => Promise<T>,
    options: {
      timeoutMs?: number;
      diagnosticStage?: string;
      observe?: 'audio' | 'collection' | 'video' | 'preparation';
      commitObservation?: (value: T) => void;
      readOnly?: boolean;
      reportFailure?: () => boolean;
    } = {},
  ): Promise<T> {
    const {
      timeoutMs = TIMEOUT_MS,
      diagnosticStage,
      observe,
      commitObservation,
      readOnly = false,
      reportFailure = () => true,
    } = options;
    const connection = this.connection;
    const controller = new AbortController();
    const stops: (() => void)[] = [];
    const abort = () => controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stage = 'obs_connect';
    const config = await this.configStore.read();
    const assertValid = () => {
      if (controller.signal.aborted || this.recoveryClosed)
        throw new ObsVideoError('obs_observation_changed', 'OBS 状态已变化，请重新检查。');
    };
    try {
      assertValid();
      const deadline = performance.now() + timeoutMs;
      const task = async () => {
        await connection.connect();
        assertValid();
        this.connectFailures.clear();
        const epoch = connection.epoch;
        const endpoint = connection.endpoint!;
        const collectionEvents = [
          'CurrentSceneCollectionChanging',
          'CurrentSceneCollectionChanged',
        ] as const;
        const inputEvents = ['InputCreated', 'InputRemoved', 'InputNameChanged'] as const;
        const profileEvents = ['CurrentProfileChanging', 'CurrentProfileChanged'] as const;
        const events =
          observe === 'collection'
            ? ([...collectionEvents, 'InputRemoved', 'InputNameChanged'] as const)
            : observe === 'audio'
              ? ([...collectionEvents, ...inputEvents, 'InputSettingsChanged'] as const)
              : observe === 'video'
                ? profileEvents
                : observe === 'preparation'
                  ? ([
                      ...collectionEvents,
                      ...inputEvents,
                      ...profileEvents,
                      'ExitStarted',
                      'CurrentProgramSceneChanged',
                      'SceneCreated',
                      'SceneRemoved',
                      'SceneNameChanged',
                      'SceneItemCreated',
                      'SceneItemRemoved',
                      'SceneItemEnableStateChanged',
                      'SceneItemTransformChanged',
                      'SceneItemListReindexed',
                    ] as const)
                  : [];
        for (const event of events) stops.push(connection.subscribe(event, abort));
        if (observe === 'preparation')
          stops.push(
            connection.subscribe('InputSettingsChanged', (data) => {
              if (this.outputs.preparationSettingsChanged(data)) abort();
            }),
          );
        stage = 'obs_request';
        const rpc: ObsRpc = {
          reportsDispatch: true,
          observationContext: () => connection.observationContext(),
          onTransitionVideoEnded: (listener) => {
            const stop = connection.subscribe('SceneTransitionVideoEnded', (event) =>
              listener(event.transitionName),
            );
            stops.push(stop);
            return stop;
          },
          call: async (type, data, onDispatch) => {
            assertValid();
            if (readOnly && !/^Get[A-Z]/.test(type))
              throw new Error('obs_observation_write_forbidden');
            const result = await connection.call(type, data, {
              epoch,
              timeoutMs: Math.max(
                1,
                Math.min(
                  type === 'SetCurrentSceneCollection' || type === 'CreateSceneCollection'
                    ? 15_000
                    : TIMEOUT_MS,
                  deadline - performance.now(),
                ),
              ),
              onDispatch: () => {
                assertValid();
                onDispatch?.();
                if (type === 'SetCurrentProgramScene')
                  this.markExpected('expectedScene', data?.sceneUuid ?? data?.sceneName);
                if (type === 'SetCurrentSceneCollection' || type === 'CreateSceneCollection')
                  this.markExpected('expectedCollection', data?.sceneCollectionName);
              },
            });
            assertValid();
            return result;
          },
        };
        const managed = await this.configStore.managedResources.bind(
          rpc,
          endpoint,
          this.browserBaseUrl,
        );
        const result = await operation(managed, managed.identityEndpoint ?? endpoint);
        assertValid();
        if (epoch !== connection.epoch) throw new Error('obs_operation_cancelled');
        commitObservation?.(result);
        return result;
      };
      return await Promise.race([
        task(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort();
            reject(new Error('OBS 操作超时，请检查连接。'));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      if (!reportFailure()) throw error;
      const evidence = obsErrorEvidence(error, config.password);
      if (!diagnosticStage && stage === 'obs_connect') {
        const kind = obsFailureKind(error);
        this.connectFailures.record(stage, kind, { kind, error: evidence });
      } else {
        this.diagnostic(diagnosticStage ?? stage, evidence);
      }
      throw error;
    } finally {
      abort();
      clearTimeout(timer);
      for (const stop of stops) stop();
    }
  }

  private markExpected(field: 'expectedScene' | 'expectedCollection', value: unknown) {
    if (typeof value !== 'string') return;
    this[field] = value;
    setTimeout(
      () => {
        if (this[field] === value) this[field] = undefined;
      },
      field === 'expectedCollection' ? 18_000 : 2000,
    ).unref();
  }

  private statusPending: Promise<ObsStatus> | undefined;
  status(): Promise<ObsStatus> {
    this.statusPending ??= this.readStatus().finally(() => {
      this.statusPending = undefined;
    });
    return this.statusPending;
  }

  private async bindingFindings(obs: ObsRpc, endpoint: string): Promise<ObsFinding[]> {
    if (!(await this.audioRouting?.enabled())) return [];
    return (await this.audioRouting!.invalidBindings(obs, endpoint)).map((role) => ({
      code: `audio_binding:${role}`,
      message: `${role} 音频来源已失效，请在音频分路中核对。`,
    }));
  }
  private async configurationFindings(
    obs: ObsRpc,
    endpoint: string,
    includeAudio = true,
  ): Promise<ObsFinding[]> {
    try {
      await requireSupportedObs(obs);
    } catch (error) {
      if (!(error instanceof ObsVideoError)) throw error;
      this.diagnostic('obs_version_check', obsErrorEvidence(error));
      return [{ code: error.code, message: error.message }];
    }
    const inputGeneration = this.outputs.configurationEpoch;
    let observedInputs = false;
    const observeInputs = (inputs: unknown) => {
      this.outputs.observePreparationInputs(inputs, inputGeneration);
      observedInputs = true;
    };
    const snapshot: ObsInventorySnapshot = {};
    const findings = await checkObsConfiguration(
      obs,
      this.browserBaseUrl,
      await this.bpOwner.hiddenHud(obs, this.browserBaseUrl),
      observeInputs,
      snapshot,
    );
    if (!observedInputs) observeInputs((await obs.call('GetInputList')).inputs);
    if (this.captureWarmup && (await this.captureWarmup.status(obs).catch(() => true)))
      findings.push({
        code: 'capture_warmup_pending',
        message: '上次游戏画面检查仍待清理，请停止 OBS 输出后重新配置 Mizar 场景。',
      });
    if (
      findings.some((item) =>
        ['collection_missing', 'collection_inactive', 'scene_missing'].includes(item.code),
      )
    )
      return findings;
    return includeAudio
      ? [...findings, ...(await this.audioFindings(obs, endpoint, snapshot))]
      : findings;
  }

  private audioCheckFailure(error: unknown): ObsFinding[] {
    this.diagnostic('obs_audio_check', obsErrorEvidence(error));
    return [
      ...Object.values(this.audio.warningSnapshot()),
      error instanceof Error && error.message === 'audio_global_path_unresolved'
        ? {
            code: 'audio_global_path_unresolved',
            message:
              '「Mizar 制播」集合仍启用了 OBS 全局音频。请在 OBS 音频设置核对设备，避免重复收音。',
          }
        : {
            code: 'audio_check_failed',
            message: 'OBS 音频检查未完成，请在声音设置和 OBS 中核对。',
          },
    ];
  }

  private async audioFindings(
    obs: ObsRpc,
    endpoint: string,
    snapshot?: ObsInventorySnapshot,
  ): Promise<ObsFinding[]> {
    try {
      const audio = [
        ...(await checkObsAudio(obs, snapshot)),
        ...(await this.bindingFindings(obs, endpoint)),
      ];
      const warnings = this.audio.warningSnapshot();
      for (const warning of Object.values(warnings))
        if (warning && !audio.some((item) => item.code === warning.code)) audio.push(warning);
      return audio;
    } catch (error) {
      return this.audioCheckFailure(error);
    }
  }

  private async readStatus(): Promise<ObsStatus> {
    const config = await this.configStore.read();
    let facts: ObsConnectionFacts = {
      executable: 'unknown',
      process: 'unknown',
      listener: 'unknown',
      authentication: 'unknown',
      resources: 'unknown',
    };
    let status: ObsStatus = {
      connection: 'unavailable',
      currentScene: null,
      port: config.port,
      streaming: null,
      streamPhase: 'unknown',
      recording: null,
      recordPhase: 'unknown',
      outputPending: true,
      passwordConfigured: Boolean(config.password),
      video: null,
      findings: [],
      programEvidence: null,
    };
    const findings: ObsFinding[] = [];
    let outputsObserved = false;
    const query = async (code: string, message: string, read: () => Promise<void>) => {
      try {
        await read();
      } catch (error) {
        this.diagnostic(`obs_${code}`, obsErrorEvidence(error, config.password));
        findings.push({ code, message });
      }
    };
    try {
      await this.withObs(
        async (obs) => {
          status = { ...status, connection: 'connected' };
          facts = {
            ...facts,
            process: 'running',
            listener: 'reachable',
            authentication: 'accepted',
            resources: this.findings.some((item) => item.code === 'configuration_unchecked')
              ? 'unknown'
              : obsFindingReadiness(this.findings).blockingFindings.length
                ? 'needs_configuration'
                : 'ready',
          };
          await Promise.all([
            query(
              'scene_query_failed',
              'OBS 已连接，但当前场景尚未确认。请重新检查。',
              async () => {
                const scene = await obs.call('GetCurrentProgramScene');
                if (typeof scene.currentProgramSceneName !== 'string')
                  throw new Error('obs_scene_response_invalid');
                status = { ...status, currentScene: scene.currentProgramSceneName };
              },
            ),
            query(
              'output_query_failed',
              'OBS 已连接，但输出状态尚未确认。请在 OBS 核对后重新检查。',
              async () => {
                const outputs = await this.outputs.read();
                outputsObserved = true;
                status = {
                  ...status,
                  streaming: outputs.stream.active,
                  streamPhase: outputs.stream.phase,
                  recording: outputs.record.active,
                  recordPhase: outputs.record.phase,
                  outputPending: outputs.stream.pending !== null || outputs.record.pending !== null,
                };
                if (outputs.stream.active === null || outputs.record.active === null)
                  throw new Error('obs_output_state_unknown');
              },
            ),
            query(
              'video_query_failed',
              'OBS 已连接，但视频设置尚未确认。请重新检查。',
              async () => {
                const video = await obs.call('GetVideoSettings');
                const values = [
                  video.baseWidth,
                  video.baseHeight,
                  video.outputWidth,
                  video.outputHeight,
                  video.fpsNumerator,
                  video.fpsDenominator,
                ];
                if (
                  !values.every(
                    (value) => typeof value === 'number' && Number.isFinite(value) && value > 0,
                  )
                )
                  throw new Error('obs_video_response_invalid');
                status = {
                  ...status,
                  video: {
                    canvas: `${String(video.baseWidth)}×${String(video.baseHeight)}`,
                    output: `${String(video.outputWidth)}×${String(video.outputHeight)}`,
                    fps: Number(video.fpsNumerator) / Number(video.fpsDenominator),
                  },
                };
              },
            ),
          ]);
        },
        { timeoutMs: 2500, readOnly: true },
      );
    } catch (error) {
      // A failed observation cannot revoke a newer confirmed snapshot. The
      // persistent event owner still invalidates actual disconnect/configuration changes.
      const kind = obsFailureKind(error);
      if (status.connection === 'connected') {
        findings.push({
          code: 'status_query_failed',
          message: 'OBS 已连接，但部分状态查询未完成。请重新检查，不必修改密码。',
        });
      } else {
        status = {
          ...status,
          connection:
            kind === 'authentication'
              ? config.password
                ? 'invalid_password'
                : 'password_required'
              : 'unavailable',
          connectionFailure: kind,
        };
        facts = {
          ...facts,
          listener:
            kind === 'authentication' ? 'reachable' : kind === 'refused' ? 'refused' : 'unknown',
          authentication:
            kind === 'authentication' ? (config.password ? 'rejected' : 'required') : 'unknown',
        };
        if (process.platform === 'win32') {
          await Promise.all([
            query('process_query_failed', 'OBS 运行状态尚未确认。', async () => {
              const running = await isObsProcessRunning();
              facts = { ...facts, process: running ? 'running' : 'stopped' };
            }),
            query('executable_query_failed', 'OBS 程序位置尚未确认。', async () => {
              const path = await discoverObsExecutable(config.executablePath).catch(
                (error: unknown) => {
                  if (!(error instanceof ObsActionError) || error.code !== 'executable_ambiguous')
                    throw error;
                  findings.push({ code: error.code, message: error.message });
                  return undefined;
                },
              );
              if (path === undefined) return;
              facts = { ...facts, executable: path ? 'found' : 'not_found' };
            }),
          ]);
        }
      }
    }
    // Evidence has its own deadline and cannot erase confirmed base observations.
    let programEvidence: ObsProgramEvidence | null = null;
    if (status.connection === 'connected') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      programEvidence = await Promise.race([
        this.withReadObs(
          (obs) => readObsProgramEvidence(obs, this.browserBaseUrl, status.currentScene),
          { timeoutMs: PROGRAM_EVIDENCE_MS, diagnosticStage: 'obs_program_check' },
        ).catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), PROGRAM_EVIDENCE_MS + 50);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
    // Other status reads can take time. Use the latest observed output events.
    if (outputsObserved) {
      const outputs = this.outputs.snapshot();
      status = {
        ...status,
        streaming: outputs.stream.active,
        streamPhase: outputs.stream.phase,
        recording: outputs.record.active,
        recordPhase: outputs.record.phase,
        outputPending: outputs.stream.pending !== null || outputs.record.pending !== null,
      };
    }
    return {
      ...status,
      configured: await this.configStore.hasSavedConfig(),
      microphone: this.connection.connected ? this.audio.microphoneSnapshot() : null,
      rpcState: this.connection.state,
      collectionState: this.collection,
      facts: this.connection.authenticated
        ? {
            ...facts,
            listener: 'reachable',
            authentication: 'accepted',
          }
        : facts,
      findings: status.connection === 'connected' ? [...this.findings, ...findings] : [...findings],
      programEvidence,
    };
  }

  private previewPending: Promise<{
    preview: { scene: string; image: string } | null;
    reason?: 'scene_changing' | 'disconnected' | 'unavailable';
  }> | null = null;
  confidencePreview(): Promise<{
    preview: { scene: string; image: string } | null;
    reason?: 'scene_changing' | 'disconnected' | 'unavailable';
  }> {
    if (this.previewPending) return this.previewPending;
    this.previewPending = this.withObs(
      async (obs) => {
        const current = await obs.call('GetCurrentProgramScene');
        const scene = current.currentProgramSceneName;
        if (typeof scene !== 'string') return { preview: null, reason: 'unavailable' as const };
        const screenshot = await obs.call('GetSourceScreenshot', {
          sourceName: scene,
          imageFormat: 'jpeg',
          imageWidth: 640,
          imageHeight: 360,
          imageCompressionQuality: 70,
        });
        const after = await obs.call('GetCurrentProgramScene');
        if (after.currentProgramSceneName !== scene)
          return { preview: null, reason: 'scene_changing' as const };
        const image = screenshot.imageData;
        if (
          typeof image === 'string' &&
          image.startsWith('data:image/jpeg;base64,') &&
          image.length < 1_000_000
        ) {
          this.confidenceFailures.clear();
          return { preview: { scene, image } };
        }
        return { preview: null, reason: 'unavailable' as const };
      },
      { timeoutMs: TIMEOUT_MS },
    )
      .catch((error) => {
        const kind = obsFailureKind(error);
        const reason =
          !this.connection.connected || kind === 'refused' || kind === 'authentication'
            ? ('disconnected' as const)
            : error instanceof ObsVideoError && error.code === 'obs_observation_changed'
              ? ('scene_changing' as const)
              : ('unavailable' as const);
        this.confidenceFailures.record('obs_confidence_preview', reason, {
          reason,
          kind,
        });
        return { preview: null, reason };
      })
      .finally(() => {
        this.previewPending = null;
      });
    return this.previewPending;
  }

  async check(): Promise<readonly ObsFinding[]> {
    await this.connection.connect(true);
    return this.observe(async () => {
      const current = this.preparationValidity();
      return this.withReadObs((obs, endpoint) => this.configurationFindings(obs, endpoint), {
        timeoutMs: 12_000,
        commitObservation: (findings) => {
          if (current()) this.findings = findings;
        },
      });
    });
  }
  recoverCaptureWarmup(valid: () => boolean, serialize = true): Promise<readonly ObsFinding[]> {
    return this.configurationMutation(async () => {
      if (!valid())
        throw new ObsCaptureWarmupError('capture_warmup_changed', '制作状态已变化，请重新检查。');
      if (!this.captureWarmup)
        throw new ObsCaptureWarmupError('capture_warmup_unavailable', 'OBS 游戏画面检查不可用。');
      this.findings = await this.withObs(
        async (obs, endpoint) => {
          if (
            await this.captureWarmup!.status(
              obs,
              !this.recoveryPaused && this.outputs.hasConfirmedIdleOutputs(),
            )
          ) {
            const lease = await this.captureWarmupGuard();
            await this.captureWarmup!.recoverCurrentCollection(obs, () => valid() && lease());
          }
          return this.configurationFindings(guardedObs(obs, valid), endpoint);
        },
        { timeoutMs: 12_000 },
      );
      this.configurationChanged();
      return this.findings;
    }, serialize);
  }
  videoPreflight(valid: () => boolean): Promise<void> {
    return this.observe(() =>
      this.withObs(
        async (obs, endpoint) => {
          if (!valid()) throw new Error('OBS 准备请求已失效，请重试。');
          await requireSupportedObs(obs);
          const lease = await this.captureWarmupGuard();
          await assertNoVideoOutput(obs);
          if (!valid() || !lease())
            throw new ObsVideoError('preparation_output_changed', 'OBS 输出状态已变化，请重试。');
          if (!this.videoTransaction) throw new Error('OBS 视频准备不可用。');
          await this.videoTransaction.preflight(obs, endpoint);
          if (!valid() || !lease())
            throw new ObsVideoError('preparation_output_changed', 'OBS 输出状态已变化，请重试。');
        },
        { timeoutMs: 12_000, observe: 'video' },
      ),
    );
  }

  private videoGuardedObs(obs: ObsRpc, ok: () => boolean, message: string): ObsRpc {
    return {
      ...obs,
      call: (type, data, onDispatch) => {
        if (/^(Create|Set|Remove)/.test(type) && !ok())
          throw new ObsPreparationWriteBlocked(
            new ObsVideoError('preparation_output_changed', message),
          );
        return obs.call(type, data, onDispatch);
      },
    };
  }

  prepareVideo(valid: () => boolean): Promise<string | null> {
    return this.configurationMutation(() =>
      this.withObs(
        async (obs, endpoint) => {
          if (!valid()) throw new Error('OBS 准备请求已失效，请重试。');
          await requireSupportedObs(obs);
          if (!this.videoTransaction) throw new Error('OBS 视频准备不可用。');
          const lease = await this.captureWarmupGuard();
          await assertNoVideoOutput(obs);
          if (!lease())
            throw new ObsVideoError('preparation_output_changed', 'OBS 输出状态已变化，请重试。');
          const guarded = this.videoGuardedObs(obs, lease, 'OBS 输出状态已变化，请重试。');
          const id = await this.videoTransaction.prepare(
            guarded,
            endpoint,
            () => valid() && lease(),
          );
          if (!valid() || !lease()) {
            if (id) {
              try {
                await this.videoTransaction.restore(guarded, endpoint, id);
              } catch (error) {
                throw new ObsVideoError(
                  'restore_pending',
                  'OBS 视频设置恢复待完成，请检查输出后重试。',
                  { cause: error },
                );
              }
            }
            throw new ObsVideoError('preparation_output_changed', 'OBS 输出状态已变化，请重试。');
          }
          return id;
        },
        { timeoutMs: 12_000, observe: 'video' },
      ),
    );
  }

  restoreVideo(id?: string, valid: () => boolean = () => true): Promise<void> {
    return this.configurationMutation(async () => {
      if (!valid()) throw new ObsVideoError('preparation_changed', 'OBS 视频恢复已取消。');
      if (!this.videoTransaction || !(await this.videoTransaction.pending())) return;
      const lease = await this.captureWarmupGuard();
      await this.withObs(
        (obs, endpoint) =>
          this.videoTransaction!.restore(
            this.videoGuardedObs(
              obs,
              () => valid() && lease(),
              'OBS 输出状态已变化，视频设置待恢复。',
            ),
            endpoint,
            id,
          ),
        { timeoutMs: 12_000, observe: 'video' },
      );
    });
  }

  prepare(
    activeScene: () => ProgramSceneId = () => 'waiting',
    valid: () => boolean = () => false,
    prepareMusic?: PrepareMusic,
    reset = false,
  ): Promise<readonly ObsFinding[]> {
    const program = this.programContext.signal;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && valid() && !program.aborted;
    return this.configurationMutation(async () => {
      this.preparationController = controller;
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      await this.connection.connect(true);
      await this.withObs(requireSupportedObs);
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      await this.outputs.read();
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      const liveRepair = this.outputs.hasRunningOutput();
      const outputEpoch = this.outputs.outputEpoch;
      const checkOutput = () => {
        if (liveRepair) return;
        const reason = this.outputs.captureWarmupBlockReason();
        if (reason || this.outputs.outputEpoch !== outputEpoch)
          throw new ObsVideoError(
            'preparation_output_changed',
            reason ?? 'OBS 输出状态已变化，请重试。',
          );
      };
      const confirmOutput = async (obs: ObsRpc) => {
        checkOutput();
        await assertNoVideoOutput(obs);
        checkOutput();
        if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      };
      if (!liveRepair) await this.withObs(confirmOutput);
      const preparationObs = (connection: ObsRpc): ObsRpc => {
        const assertPreparation = () => {
          if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
          try {
            checkOutput();
          } catch (error) {
            throw new ObsPreparationWriteBlocked(error);
          }
        };
        if (connection.withMutationGuard)
          return guardedObs(
            connection.withMutationGuard(assertPreparation, (send) => this.serial(send)),
            current,
          );
        return {
          ...connection,
          withMutationGuard: (guard) =>
            preparationObs({
              ...connection,
              call: (type, data, onDispatch) => {
                if (/^(Create|Set|Remove|Press|Trigger)/.test(type)) guard();
                return connection.call(type, data, onDispatch);
              },
            }),
          call: (type, data, onDispatch) => {
            const send = () => {
              assertPreparation();
              return connection.call(type, data, onDispatch);
            };
            return /^(Create|Set|Remove|Press|Trigger)/.test(type) ? this.serial(send) : send();
          },
        };
      };
      const audioFailure = (error: unknown, stage: string): ObsFinding => {
        if (!current() || error instanceof ObsPreparationWriteBlocked) throw error;
        checkOutput();
        this.diagnostic(stage, obsErrorEvidence(error));
        const warning: ObsFinding = {
          code: 'audio_prepare_failed',
          message: '场景已准备，音频准备未确认，请在声音设置和 OBS 中核对。',
        };
        this.audio.setWarning('setup', warning);
        return warning;
      };
      const writePolicy = (obs: ObsRpc) =>
        liveRepair || reset ? obs : guardedPreparationWrites(obs);
      const visualPreparation = await this.withObs(
        async (connection, endpoint) => {
          const obs = preparationObs(connection);
          await requireSupportedObs(obs);
          const collection = this.connection.observationContext().collectionGeneration;
          await obs.prepareManagedCollection?.(true, writePolicy(obs));
          if (collection !== this.connection.observationContext().collectionGeneration) {
            await this.outputs.read();
            checkOutput();
          }
          if (reset) await obs.resetManagedCollection?.(obs);
          else if (!liveRepair)
            await this.captureWarmup?.recoverCurrentCollection(
              obs,
              () => current() && this.outputs.outputEpoch === outputEpoch,
            );
          let audioWarning: ObsFinding | undefined;
          const state = await this.audioRouting?.preferences().catch((error: unknown) => {
            audioWarning = audioFailure(error, 'obs_audio_preferences');
            return undefined;
          });
          const selected = [
            ...Object.values(state?.bindings ?? {}),
            state?.desktopMicrophone,
          ].filter(
            (binding) => binding?.endpoint === endpoint && binding.collection === OBS_COLLECTION,
          );
          const hiddenHud = await this.bpOwner
            .hiddenHud(obs, this.browserBaseUrl)
            .catch(() => null);
          const visualProtection = {
            sourceUuids: selected.map((binding) => binding!.inputUuid),
            ...(hiddenHud
              ? {
                  items: [
                    {
                      sceneName: obsSceneName('gameplay'),
                      sceneItemId: hiddenHud.itemId,
                      sourceUuid: hiddenHud.inputUuid,
                    },
                  ],
                }
              : {}),
          };
          const visual = await repairObsConfiguration(
            writePolicy(obs),
            this.browserBaseUrl,
            visualProtection,
            { hiddenHud, valid: current },
          );
          if (
            visual.some((item) =>
              [
                'collection_missing',
                'collection_inactive',
                'scene_missing',
                'source_kind_conflict',
              ].includes(item.code),
            )
          )
            return {
              findings: visual,
              ready: false,
              visualProtection,
            };
          if (audioWarning) visual.push(audioWarning);
          return {
            findings: visual,
            ready: true,
            visualProtection,
            audioWarning,
          };
        },
        { timeoutMs: 30_000 },
      );
      const incrementalAudio = liveRepair && !reset;
      const prepared = {
        ...visualPreparation,
        audioReady: incrementalAudio && !visualPreparation.audioWarning,
      };
      if (prepared.ready) {
        if (!incrementalAudio && !visualPreparation.audioWarning) {
          try {
            await this.withObs(
              async (connection) => {
                const obs = preparationObs(connection);
                await obs.reconcileManagedAudioResources?.(
                  writePolicy(obs),
                  prepared.visualProtection,
                );
              },
              { timeoutMs: 30_000 },
            );
            prepared.audioReady = true;
          } catch (error) {
            prepared.findings.push(audioFailure(error, 'obs_audio_prepare'));
          }
        }
        if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
        this.findings = prepared.findings;
        await this.audio.prepareProgramAudio({
          prepared,
          reset,
          incremental: incrementalAudio,
          current,
          checkOutput,
          preparationObs: (connection) => writePolicy(preparationObs(connection)),
          audioFailure,
          prepareMusic,
        });
        this.findings = prepared.findings;
      }
      if (prepared.ready && (!liveRepair || reset)) {
        await this.withObs((obs) =>
          alignPreparationScene(
            writePolicy(preparationObs(obs)),
            activeScene,
            this.browserBaseUrl,
            current,
          ),
        );
      }
      let audioFindings: ObsFinding[];
      try {
        audioFindings = await this.withObs((obs, endpoint) => this.audioFindings(obs, endpoint));
      } catch (error) {
        if (!current()) throw error;
        checkOutput();
        audioFindings = this.audioCheckFailure(error);
      }
      const findings = await this.withObs(
        (obs, endpoint) => this.configurationFindings(obs, endpoint, false),
        { timeoutMs: 12_000, observe: 'preparation' },
      );
      findings.push(...audioFindings);
      this.findings = findings;
      if (prepared.ready && !(await this.configStore.hasSavedConfig()))
        await this.configStore.save(await this.configStore.read());
      this.configurationChanged();
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      return this.findings;
    }, false).finally(() => {
      if (this.preparationController === controller) this.preparationController = undefined;
    });
  }

  gameBackgroundReady(): Promise<boolean> {
    return this.observe(() =>
      this.withReadObs((obs) => gameBackgroundReady(obs)).catch(() => false),
    );
  }
  beginCaptureWarmup(valid: () => boolean) {
    const program = this.programContext.signal;
    return this.serial(async () => {
      if (!this.captureWarmup)
        throw new ObsCaptureWarmupError('capture_warmup_unavailable', 'OBS 游戏画面检查不可用。');
      if (!valid())
        throw new ObsCaptureWarmupError('capture_warmup_changed', 'OBS 准备请求已失效，请重试。');
      await this.outputs.read();
      if (this.outputs.hasRunningOutput()) return { transactionId: null, startedAt: Date.now() };
      const preparationLease = await this.captureWarmupGuard();
      const automatic = this.automaticContext.signal;
      const outputEpoch = this.outputs.outputEpoch;
      const current = () =>
        valid() &&
        !program.aborted &&
        !automatic.aborted &&
        outputEpoch === this.outputs.outputEpoch &&
        this.outputs.captureWarmupBlockReason() === null;
      return this.withObs(
        async (connection) => {
          if (!current())
            throw new ObsCaptureWarmupError(
              'capture_warmup_changed',
              'OBS 准备请求已失效，请重试。',
            );
          const status = await this.captureWarmup!.status(connection);
          if (status === 'checking')
            throw new ObsCaptureWarmupError(
              'capture_warmup_pending',
              '正在检查 OBS 游戏画面，请等待完成。',
            );
          if (status === 'cleanup_pending')
            await this.captureWarmup!.recoverCurrentCollection(connection, preparationLease);
          const obs = guardedObs(connection, current);
          if (!(await prepareCaptureWindow(obs)))
            return {
              state: 'waiting' as const,
              reason: 'target_unavailable' as const,
              message: 'OBS 尚未发现可用的 CS2 窗口，请确认游戏已启动，再重试准备。',
            };
          // Our target write emits InputSettingsChanged. Acquire the warmup lease afterwards.
          const lease = await this.captureWarmupGuard();
          return this.captureWarmup!.begin(connection, current, lease);
        },
        { timeoutMs: 30_000 },
      );
    });
  }
  releaseCaptureWarmup(id: string): Promise<void> {
    return this.serial(async () => {
      if (!this.captureWarmup)
        throw new ObsCaptureWarmupError('capture_warmup_unavailable', 'OBS 游戏画面检查不可用。');
      if (!this.connection.connected && !this.captureWarmup.pending(id)) return;
      return this.withObs(
        (obs) => this.captureWarmup!.release(obs, id, () => this.captureWarmupGuard()),
        {
          timeoutMs: 12_000,
        },
      );
    });
  }
  async captureWarmupMatches(id: string, since: number): Promise<boolean> {
    return this.captureWarmup?.matches(id, since) ?? false;
  }
  captureInitialization(
    diagnostic: ObsCaptureDiagnostic,
    id: string | null,
  ): Promise<CaptureInitialization> {
    return this.observe(async () => {
      await this.outputs.read();
      const observing = id === null || this.outputs.hasRunningOutput();
      return this.withReadObs(async (obs) => {
        if (!observing && (!this.captureWarmup || !(await this.captureWarmup.confirm(obs, id!))))
          throw new ObsCaptureWarmupError(
            'capture_warmup_changed',
            'OBS 游戏画面检查已中断，请重新检测。',
          );
        const result = await readCaptureInitialization(obs, diagnostic);
        if (!observing && !(await this.captureWarmup!.confirm(obs, id!)))
          throw new ObsCaptureWarmupError(
            'capture_warmup_changed',
            'OBS 游戏画面检查已中断，请重新检测。',
          );
        return result;
      });
    });
  }
  setBpCompactVisible(visible: boolean, valid: () => boolean = () => true): Promise<void> {
    return this.serial(async () => {
      if (!valid() || this.recoveryClosed) throw new Error('OBS 切场请求已失效。');
      await this.outputs.read();
      const current = () => valid() && !this.recoveryClosed && this.collection === 'managed';
      if (!current()) throw new Error('OBS 切场请求已失效。');
      await this.withObs(
        (obs) =>
          this.bpOwner.set(obs, this.browserBaseUrl, visible ? 'compactBp' : 'normal', current),
        { reportFailure: current },
      );
    });
  }
  switchScene(id: ProgramSceneId, options?: ObsSceneSwitchOptions): Promise<void> {
    // A new Take supersedes preparation and waits only for conflicting writes.
    if (this.collection === 'managed') this.preparationController?.abort();
    const collection = this.connection.observationContext().collectionGeneration;
    const valid = () =>
      this.collection === 'managed' &&
      collection === this.connection.observationContext().collectionGeneration &&
      options?.valid?.() !== false;
    return this.serial(() =>
      this.withObs(
        async (obs) => {
          if (!options && this.collection === 'disconnected') await this.outputs.read();
          if (!valid()) throw new Error('OBS 切场请求已失效。');
          await switchObsScene(guardedObs(obs, valid), id, this.browserBaseUrl, {
            transition: { kind: 'cut', durationMs: 0 },
            ...options,
            valid,
          });
        },
        { timeoutMs: 6000, reportFailure: () => !options || valid() },
      ),
    );
  }

  restoreProgram(valid: () => boolean = () => true): Promise<void> {
    return this.serial(async () => {
      if (!(await this.configStore.managedResources.hasPendingReturn())) return;
      await this.withObs(
        async (obs) => {
          await guardedObs(obs, valid).restoreManagedCollection?.();
        },
        { timeoutMs: 24_000 },
      );
    });
  }
  switchToWaitingForExit(options: ObsSceneSwitchOptions): Promise<void> {
    this.preparationController?.abort();
    return this.serial(async () => {
      try {
        await this.withObs(async (obs) => {
          const collection = await obs.call('GetSceneCollectionList');
          if (typeof collection.currentSceneCollectionName !== 'string')
            throw new Error('OBS 场景集合状态未确认。');
          if (collection.currentSceneCollectionName !== OBS_COLLECTION) return;
          const scene = await obs.call('GetCurrentProgramScene');
          if (typeof scene.currentProgramSceneName !== 'string')
            throw new Error('OBS 当前场景状态未确认。');
          if (
            !obsDesiredScenes(this.browserBaseUrl).some(
              (item) => item.sceneName === scene.currentProgramSceneName,
            )
          )
            return;
          await switchObsScene(obs, 'waiting', this.browserBaseUrl, options);
        });
      } catch (error) {
        // A fresh native absence proof also covers a previously used OBS that
        // the operator has closed. Disconnection alone never proves output stopped.
        let running: boolean;
        try {
          running = await isObsProcessRunning();
        } catch (probeError) {
          this.diagnostic('obs_exit_process_probe', obsErrorEvidence(probeError));
          throw new ObsExitSafetyError(
            'OBS 运行状态未确认，制作尚未结束。请连接 OBS 后重试退出；若 OBS 已关闭，请查看诊断并重试。',
            { cause: error },
          );
        }
        if (running)
          throw new ObsExitSafetyError(
            'OBS 等待画面未确认，制作尚未结束。请连接 OBS 后重试退出；若无法连接，请在 OBS 中确认停止推流与录制并关闭 OBS 后重试。',
            { cause: error },
          );
        if (options.valid && !options.valid())
          throw new Error('退出请求已失效，请重试。', { cause: error });
      }
    });
  }
  async launchTarget(): Promise<string> {
    const config = await this.configStore.read();
    const path = await discoverObsExecutable(config.executablePath);
    if (!path) throw new ObsActionError('executable_missing');
    return path;
  }

  async open(): Promise<void> {
    const path = await this.launchTarget();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(path, [], {
        cwd: dirname(path),
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
      child.once('error', (cause) => reject(new ObsActionError('executable_failed', { cause })));
    });
  }
}
