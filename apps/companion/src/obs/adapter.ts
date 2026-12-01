import { RepeatedDiagnostic } from '../support/repeated-diagnostic.js';

import type { ObsConnection } from './connection.js';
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
import { OBS_COLLECTION, obsDesiredScenes } from './desired-state.js';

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

export class ObsAdapter {
  private readonly outputs: ObsOutputController;
  private readonly connection: ObsConnection;
  readonly audio: ObsAudioCoordinator;
  private readonly bpOwner: BpOverlayOwner;
  private programChanged: (kind: 'disconnected' | 'changed') => void = () => undefined;
  private configurationChanged: () => void = () => undefined;
  private expectedScene: string | undefined;
  private expectedCollection: string | undefined;
  private programContext = new AbortController();
  private automaticContext = new AbortController();
  private observationContext = new AbortController();
  private entryPermit:
    | {
        id: string;
        outputEpoch: number;
        configurationEpoch: number;
        epoch: number;
        valid: () => boolean;
      }
    | undefined;
  onProgramChanged(callback: (kind: 'disconnected' | 'changed') => void): void {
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
  private readonly submittedBrowserRefreshes = new Set<string>();
  private micSyncPending: { sceneName: string; sceneItemId: number; enabled: boolean } | undefined;
  private readonly confidenceFailures = new RepeatedDiagnostic((stage, evidence) =>
    this.diagnostic(stage, evidence),
  );
  private readonly recoveryFailures = new RepeatedDiagnostic((stage, evidence) =>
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
      (kind, name) => {
        if (kind === 'outputs-idle') {
          this.runRecovery();
          return;
        }
        if (kind === 'disconnected') {
          this.expectedScene = undefined;
          this.expectedCollection = undefined;
          this.resetProgramContext();
          this.entryPermit = undefined;
          this.programChanged('disconnected');
          return;
        }
        if (kind === 'scene' && this.expectedCollection) return;
        if (kind === 'scene' && this.expectedScene !== undefined && name === this.expectedScene) {
          this.expectedScene = undefined;
          return;
        }
        if (
          (kind === 'collection' || kind === 'collection-changing') &&
          this.expectedCollection !== undefined &&
          // Changing reports the collection being left; Changed reports the target.
          (kind === 'collection-changing' || name === this.expectedCollection)
        ) {
          if (kind === 'collection') this.expectedCollection = undefined;
          return;
        }
        this.resetProgramContext();
        this.entryPermit = undefined;
        this.programChanged('changed');
      },
      (event) => {
        if (this.recoveryClosed) return;
        if (event.kind === 'collection-ready') {
          this.runRecovery();
          return;
        }
        if (!obsDesiredScenes(this.browserBaseUrl).some((s) => s.sceneName === event.sceneName))
          return;
        if (this.recoveryTask || this.configurationPending || this.observationWriteActive) return;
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
      if (automatic && !(await this.configStore.isUnconfigured())) return;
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
    this.entryPermit = undefined;
    this.automaticContext.abort();
    this.automaticContext = new AbortController();
    this.micSyncPending = undefined;
    this.recoveryRequested = false;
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

  startRecovery(production: () => boolean = () => true): void {
    this.recoveryAllowed = production;
    this.runRecovery();
  }

  private runRecovery(): void {
    if (this.recoveryClosed || this.recoveryPaused) return;
    if (this.recoveryTask || this.configurationPending) {
      this.recoveryRequested = true;
      return;
    }
    const recoveryAllowed = () =>
      this.recoveryAllowed?.() === true || this.audio.needsModeRecovery();
    if (!this.micSyncPending && (!recoveryAllowed() || !this.outputs.hasConfirmedIdleOutputs()))
      return;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = undefined;
    const automatic = this.automaticContext.signal;
    const epoch = this.connection.epoch;
    const valid = () =>
      !automatic.aborted && !this.recoveryClosed && epoch === this.connection.epoch;
    const target = this.micSyncPending;
    this.micSyncPending = undefined;
    let retry = false;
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
        { timeoutMs: 12_000, diagnosticStage: 'obs_recovery', observe: 'collection' },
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
        if (this.recoveryRequested) {
          this.recoveryRequested = false;
          this.runRecovery();
        } else if (
          retry &&
          valid() &&
          recoveryAllowed() &&
          this.outputs.hasConfirmedIdleOutputs()
        ) {
          this.recoveryTimer = setTimeout(() => this.runRecovery(), this.recoveryDelay);
          this.recoveryTimer.unref();
          this.recoveryDelay = Math.min(15_000, this.recoveryDelay * 2);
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
  }

  private observationWriteActive = false;
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const run = async () => {
      this.observationContext.abort();
      this.observationWriteActive = true;
      try {
        return await operation();
      } finally {
        this.observationWriteActive = false;
        this.observationContext = new AbortController();
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private observationValidity(): () => boolean {
    const observation = this.observationContext.signal;
    const automatic = this.automaticContext.signal;
    const current = this.resourceContext();
    const duringWrite = this.observationWriteActive;
    return () =>
      !this.recoveryClosed &&
      !duringWrite &&
      !observation.aborted &&
      !automatic.aborted &&
      current();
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
    } = {},
  ): Promise<T> {
    const {
      timeoutMs = TIMEOUT_MS,
      diagnosticStage,
      observe,
      commitObservation,
      readOnly = false,
    } = options;
    const connection = this.connection;
    const observation = this.observationContext.signal;
    const controller = new AbortController();
    const stops: (() => void)[] = [];
    const abort = () => controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stage = 'obs_connect';
    const config = await this.configStore.read();
    const assertValid = () => {
      if (
        controller.signal.aborted ||
        this.recoveryClosed ||
        (readOnly && (observation.aborted || this.observationWriteActive))
      )
        throw new ObsVideoError('obs_observation_changed', 'OBS 状态已变化，请重新检查。');
    };
    try {
      assertValid();
      const deadline = Date.now() + timeoutMs;
      const task = async () => {
        await connection.connect();
        assertValid();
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
              timeoutMs: Math.max(1, Math.min(TIMEOUT_MS, deadline - Date.now())),
              onDispatch: () => {
                assertValid();
                if (type === 'SetCurrentProgramScene')
                  this.markExpected('expectedScene', data?.sceneUuid ?? data?.sceneName);
                if (type === 'SetCurrentSceneCollection' || type === 'CreateSceneCollection')
                  this.markExpected('expectedCollection', data?.sceneCollectionName);
                onDispatch?.();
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
      this.diagnostic(diagnosticStage ?? stage, obsErrorEvidence(error, config.password));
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
    setTimeout(() => {
      if (this[field] === value) this[field] = undefined;
    }, 2000).unref();
  }

  private statusPending: Promise<ObsStatus> | undefined;
  status(): Promise<ObsStatus> {
    this.statusPending ??= this.observe(() => this.readStatus()).finally(() => {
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
      { code: 'audio_check_failed', message: 'OBS 音频检查未完成，请在声音设置和 OBS 中核对。' },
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
      await this.withReadObs(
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
        { timeoutMs: 2500 },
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
      facts,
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

  check(): Promise<readonly ObsFinding[]> {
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

  ensure(
    activeScene: () => ProgramSceneId = () => 'waiting',
    valid: () => boolean = () => false,
    entry?: { id: string; valid: () => boolean },
    prepareMusic?: (valid: () => boolean, guard: (obs: ObsRpc) => ObsRpc) => Promise<void>,
    options?: { mode?: 'prepare' | 'repair' },
  ): Promise<readonly ObsFinding[]> {
    const program = this.programContext.signal;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && valid() && !program.aborted;
    return this.configurationMutation(async () => {
      this.preparationController = controller;
      if (entry) this.entryPermit = undefined;
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      await this.withObs(requireSupportedObs);
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      await this.outputs.read();
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      const liveRepair = !entry && options?.mode === 'repair' && this.outputs.hasRunningOutput();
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
        if (!current() || (entry && !entry.valid()))
          throw new Error('OBS 准备请求已失效，请重试。');
      };
      if (entry) await this.withObs(confirmOutput);
      const preparationObs = (connection: ObsRpc): ObsRpc => {
        const assertPreparation = () => {
          if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
          try {
            checkOutput();
          } catch (error) {
            throw new ObsPreparationWriteBlocked(error);
          }
        };
        // Managed resources put this lock at transport dispatch, after identity
        // reads. A stalled read cannot occupy the scene-control queue.
        if (connection.withMutationGuard)
          return guardedObs(
            connection.withMutationGuard(assertPreparation, (send) => this.serial(send)),
            current,
          );
        // Keep dispatch serialized for callers without a mutation guard.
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
      const writePolicy = (obs: ObsRpc) => (liveRepair ? obs : guardedPreparationWrites(obs));
      const initialProgramScene = liveRepair
        ? await this.withReadObs(
            async (obs) => (await obs.call('GetCurrentProgramScene')).currentProgramSceneName,
          ).catch(() => undefined)
        : undefined;
      const visualPreparation = await this.withObs(
        async (connection, endpoint) => {
          const obs = preparationObs(connection);
          await requireSupportedObs(obs);
          // Select and prove the visual collection first. Unrelated old collections
          // keep their recovery evidence but do not own this graph.
          const prepResult = await obs.prepareManagedCollection?.(true, writePolicy(obs));
          if (prepResult && typeof prepResult === 'object' && prepResult.registerOnly) {
            return { registerOnly: true as const };
          }
          if (!liveRepair) {
            await this.captureWarmup?.recoverCurrentCollection(
              obs,
              () =>
                current() && (!entry || entry.valid()) && this.outputs.outputEpoch === outputEpoch,
            );
          }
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
          const commentary =
            state?.commentary.mode === 'existingInput' ? state.commentary.binding : undefined;
          const visualProtection = {
            sourceUuids: [
              ...selected.map((binding) => binding!.inputUuid),
              ...(commentary?.endpoint === endpoint && commentary.collection === OBS_COLLECTION
                ? [commentary.inputUuid]
                : []),
            ],
          };
          const visual = await repairObsConfiguration(
            writePolicy(obs),
            this.browserBaseUrl,
            visualProtection,
            { switchToWaiting: liveRepair },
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
              registerOnly: false as const,
              findings: visual,
              ready: false,
              visualProtection,
            };
          if (audioWarning) visual.push(audioWarning);
          return {
            registerOnly: false as const,
            findings: visual,
            ready: true,
            visualProtection,
            audioWarning,
          };
        },
        { timeoutMs: 30_000 },
      );
      const prepared = visualPreparation.registerOnly
        ? {
            ready: true,
            audioReady: false,
            findings: [] as ObsFinding[],
            audioWarning: undefined as ObsFinding | undefined,
            visualProtection: {},
          }
        : { ...visualPreparation, audioReady: false };
      if (!visualPreparation.registerOnly) {
        const shouldRepairAudio = liveRepair
          ? (await this.withReadObs((obs, endpoint) => this.audioFindings(obs, endpoint))).length >
            0
          : true;
        if (prepared.ready && !visualPreparation.audioWarning && shouldRepairAudio) {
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
        if (shouldRepairAudio) {
          await this.audio.prepareProgramAudio({
            prepared,
            current,
            checkOutput,
            preparationObs: (connection) => writePolicy(preparationObs(connection)),
            audioFailure,
            prepareMusic,
          });
          this.findings = prepared.findings;
        }
        if (prepared.ready) {
          if (!liveRepair) {
            await this.withObs((obs) =>
              alignPreparationScene(
                writePolicy(preparationObs(obs)),
                activeScene,
                this.browserBaseUrl,
                current,
              ),
            );
          } else if (typeof initialProgramScene === 'string') {
            const currentProgramAfter = await this.withReadObs(
              async (obs) => (await obs.call('GetCurrentProgramScene')).currentProgramSceneName,
            ).catch(() => undefined);
            if (currentProgramAfter !== initialProgramScene) {
              const target = obsDesiredScenes(this.browserBaseUrl).find(
                (scene) => scene.sceneName === initialProgramScene,
              );
              await this.withObs(async (obs) => {
                const guarded = writePolicy(preparationObs(obs));
                if (target) {
                  await switchObsScene(guarded, target.id, this.browserBaseUrl, {
                    transition: { kind: 'cut', durationMs: 0 },
                    valid: current,
                  });
                } else {
                  await guarded.call('SetCurrentProgramScene', {
                    sceneName: initialProgramScene,
                  });
                }
              });
            }
          }
        }
      }
      // Observe audio on its own deadline before the final visual snapshot.
      // A late/failed audio read is a warning, never a visual entry veto. Shared
      // identity, enabled state and layout still belong to the final check below.
      let audioFindings: ObsFinding[];
      try {
        audioFindings = await this.withObs((obs, endpoint) => this.audioFindings(obs, endpoint));
      } catch (error) {
        if (!current()) throw error;
        checkOutput();
        audioFindings = this.audioCheckFailure(error);
      }
      // Owned writes may advance configuration freshness. Recheck their final result
      // rather than attaching a new generation to the earlier visual snapshot.
      const configurationEpoch = this.outputs.configurationEpoch;
      this.entryPermit = undefined;
      const findings = await this.withObs(
        (obs, endpoint) => this.configurationFindings(obs, endpoint, false),
        { timeoutMs: 12_000, observe: 'preparation' },
      );
      findings.push(...audioFindings);
      this.findings = findings;
      this.configurationChanged();
      if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
      if (entry) {
        await this.withObs(confirmOutput);
        if (
          prepared.ready &&
          this.outputs.canObservePreparation() &&
          configurationEpoch === this.outputs.configurationEpoch &&
          obsFindingReadiness(findings).blockingFindings.length === 0
        )
          this.entryPermit = {
            id: entry.id,
            outputEpoch,
            configurationEpoch,
            epoch: this.connection.epoch,
            valid: entry.valid,
          };
      }
      return this.findings;
    }, false).finally(() => {
      if (this.preparationController === controller) this.preparationController = undefined;
    });
  }
  verifyEntryPermit(id: string): Promise<void> {
    return this.serial(async () => {
      const permit = this.entryPermit;
      const check = () => {
        const reason = this.outputs.captureWarmupBlockReason();
        if (
          !permit ||
          permit.id !== id ||
          this.entryPermit !== permit ||
          !permit.valid() ||
          !this.outputs.canObservePreparation() ||
          permit.configurationEpoch !== this.outputs.configurationEpoch ||
          permit.epoch !== this.connection.epoch ||
          permit.outputEpoch !== this.outputs.outputEpoch ||
          reason
        )
          throw new ObsVideoError(
            'preparation_output_changed',
            reason ?? '启动准备已失效，请重新启动工作台。',
          );
      };
      check();
      await this.withObs(async (obs) => {
        await assertNoVideoOutput(obs);
        check();
      });
      check();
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
      try {
        await this.withObs((obs) =>
          this.bpOwner.set(
            obs,
            this.browserBaseUrl,
            visible ? 'compactBp' : 'normal',
            () => valid() && !this.recoveryClosed,
          ),
        );
      } catch (error) {
        this.entryPermit = undefined;
        throw error;
      }
    });
  }
  switchScene(id: ProgramSceneId, options?: ObsSceneSwitchOptions): Promise<void> {
    // A new Take supersedes preparation. It waits only for already-dispatched
    // conflicting writes, never for unrelated audio reads or their deadlines.
    this.preparationController?.abort();
    return this.serial(() =>
      this.withObs(async (obs) => {
        if (options?.reconcileCollection) {
          const guarded = guardedObs(obs, () => options.valid?.() !== false);
          await guarded.activateManagedCollection?.();
        }
        await switchObsScene(obs, id, this.browserBaseUrl, options);
      }),
    );
  }

  restoreProgram(valid: () => boolean = () => true): Promise<void> {
    return this.serial(async () => {
      if (!(await this.configStore.managedResources.hasPendingReturn())) return;
      await this.withObs(async (obs) => {
        await guardedObs(obs, valid).restoreManagedCollection?.();
      });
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
