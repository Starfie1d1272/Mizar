import { randomUUID } from 'node:crypto';
import { OBSWebSocketError } from 'obs-websocket-js';
import type { ObsConnection } from './connection.js';
import type {
  ObsOutputCommand,
  ObsOutputResult,
  ObsOutputKind,
  ObsOutputPhase,
  ObsOutputsStatus,
  ObsOutputStatus,
} from '@mizar/protocol/obs';
import type { ObsConfigStore } from './config.js';
import { OBS_COLLECTION } from './desired-state.js';

const REQUEST_MS = 4000;
const CONFIRM_MS = 8000;
const kinds = ['stream', 'record'] as const;
const requests = {
  stream: { start: 'StartStream', stop: 'StopStream' },
  record: { start: 'StartRecord', stop: 'StopRecord' },
} as const;

export class ObsOutputError extends Error {
  constructor(
    readonly code:
      | 'obs_output_busy'
      | 'obs_output_stale'
      | 'obs_output_unavailable'
      | 'obs_output_disabled'
      | 'obs_output_failed'
      | 'obs_output_unconfirmed',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

function missingOutputObservation(cause?: unknown): ObsOutputError {
  return new ObsOutputError(
    'obs_output_unavailable',
    '暂时无法读取 OBS 输出状态，本次请求未提交。连接恢复后可以重试。',
    { cause },
  );
}

/** OBS request-status codes, not arbitrary server comments, choose operator guidance. */
function rejectedOutput(failure: unknown): ObsOutputError {
  const code = (failure as { code: number }).code;
  if (code === 207 || code === 500)
    return new ObsOutputError(
      'obs_output_busy',
      'OBS 输出正在使用或暂时忙碌，请等待状态稳定后重试。',
      { cause: failure },
    );
  if (code === 504)
    return new ObsOutputError(
      'obs_output_disabled',
      'OBS 输出未启用，请先在 OBS 完成相应直播或录像配置。',
      { cause: failure },
    );
  if (code === 501 || code === 502 || code === 503)
    return new ObsOutputError(
      'obs_output_stale',
      'OBS 输出已停止或暂停状态已变化，请核对当前状态后操作。',
      { cause: failure },
    );
  if (code === 204)
    return new ObsOutputError(
      'obs_output_failed',
      '当前 OBS 不支持此操作，请检查 OBS 与 WebSocket 版本。',
      { cause: failure },
    );
  return new ObsOutputError('obs_output_failed', 'OBS 拒绝了此操作，请查看诊断中的 OBS 原因。', {
    cause: failure,
  });
}

function unknown(): ObsOutputStatus {
  return { phase: 'unknown', active: null, pending: null, revision: randomUUID() };
}

function nonnegative(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** One observed output state for all operator windows. Never retries a mutation. */
export class ObsOutputController {
  private values: Record<ObsOutputKind, ObsOutputStatus> = { stream: unknown(), record: unknown() };
  private ownedBySession = { stream: false, record: false };
  private sessionGeneration = 0;
  private streamDestination: NonNullable<ObsOutputsStatus['streamDestination']> = 'unknown';
  private events = { stream: 0, record: 0 };
  private unconfirmedStart = { stream: false, record: false };
  private transitionAt = { stream: 0, record: 0 };
  private streamBytes: number | undefined;
  private streamSample: { bytes: number; at: number; durationMs: number } | undefined;
  private readonly connection: ObsConnection;
  private readonly subscriptions: (() => void)[] = [];
  private reading: Promise<void> | undefined;
  private closed = false;
  private ready = false;
  private initializedEpoch: number | undefined;
  private programIdentity: { endpoint: string; collection: string; scene: string } | undefined;
  private outputVersion = 0;
  private configurationVersion = 0;
  private readonly warmupExtraOutputs: Record<
    'replay' | 'virtual',
    'idle' | 'starting' | 'active' | 'stopping' | 'unknown'
  > = { replay: 'unknown', virtual: 'unknown' };
  private extraTransitionAt = { replay: 0, virtual: 0 };
  private warmupCollectionChanging = false;
  private warmupExitStarted = false;
  private onOutputActivity: ((busy: boolean) => void) | undefined;

  setOnOutputActivity(handler: (busy: boolean) => void): void {
    this.onOutputActivity = handler;
  }
  notifyOutputActivity(busy: boolean): void {
    this.onOutputActivity?.(busy);
  }

  constructor(
    private readonly config: ObsConfigStore,
    private readonly diagnostic: (error: unknown, password: string) => void,
    private readonly observeProgram: (
      kind:
        | 'scene'
        | 'collection'
        | 'collection-changing'
        | 'disconnected'
        | 'outputs-idle'
        | 'reconnected',
      name?: string,
      sceneName?: string,
    ) => void = () => undefined,
    private readonly onCollectionSceneItemEvent?: (
      event:
        | {
            kind: 'scene-item-enabled';
            sceneName: string;
            sceneItemId: number;
            sceneItemEnabled: boolean;
          }
        | { kind: 'collection-ready'; collectionName: string },
    ) => void,
    private readonly onConfigurationChanged?: () => void,
    private readonly expectsScene: (sceneUuid: string) => boolean = () => false,
  ) {
    this.connection = config.connection;
    this.subscribe();
  }

  get busy(): boolean {
    return kinds.some((kind) => {
      const state = this.values[kind];
      return state.pending !== null || state.phase === 'starting' || state.phase === 'stopping';
    });
  }

  hasActiveStreamOrRecord(): boolean {
    return kinds.some((kind) => {
      const state = this.values[kind];
      return (
        state.active === true ||
        state.pending !== null ||
        ['starting', 'stopping', 'reconnecting', 'paused'].includes(state.phase)
      );
    });
  }

  hasRunningOutput(): boolean {
    return (
      kinds.some((kind) => {
        const state = this.values[kind];
        return (
          state.active === true ||
          ['starting', 'stopping', 'reconnecting', 'paused'].includes(state.phase)
        );
      }) ||
      Object.values(this.warmupExtraOutputs).some((phase) =>
        ['starting', 'active', 'stopping'].includes(phase),
      )
    );
  }

  /** Read-only preparation adoption is allowed during output, but not during teardown. */
  canObservePreparation(): boolean {
    return this.ready && !this.closed && !this.warmupExitStarted && !this.warmupCollectionChanging;
  }

  // Media playback settings are not part of visual/capture/device preparation.
  // Classify by observed UUID and immutable kind, never by a display name.
  private mediaInputUuids = new Set<string>();
  observePreparationInputs(inputs: unknown, epoch: number): void {
    if (
      !this.canObservePreparation() ||
      epoch !== this.configurationEpoch ||
      this.warmupCollectionChanging ||
      !Array.isArray(inputs)
    )
      return;
    this.mediaInputUuids = new Set(
      inputs.flatMap((input: unknown) =>
        input &&
        typeof input === 'object' &&
        'inputKind' in input &&
        'inputUuid' in input &&
        input.inputKind === 'ffmpeg_source' &&
        typeof input.inputUuid === 'string'
          ? [input.inputUuid]
          : [],
      ),
    );
  }
  preparationSettingsChanged(data: unknown): boolean {
    return (
      !data ||
      typeof data !== 'object' ||
      !('inputUuid' in data) ||
      typeof data.inputUuid !== 'string' ||
      !this.mediaInputUuids.has(data.inputUuid)
    );
  }

  get configurationEpoch(): number {
    return this.configurationVersion;
  }

  get outputEpoch(): number {
    return this.outputVersion;
  }

  hasConfirmedIdleOutputs(): boolean {
    return this.captureWarmupBlockReason() === null;
  }

  captureWarmupBlockReason(): string | null {
    if (!this.ready || this.closed) return 'OBS 连接状态未确认，请检查连接后重试。';
    if (this.warmupExitStarted) return 'OBS 正在退出，请等待结束后重试。';
    if (this.warmupCollectionChanging) return 'OBS 场景集合正在切换，请等待切换完成后重试。';
    const message = (
      name: string,
      phase: string,
      active: boolean | null,
      pending?: string | null,
    ) => {
      if (phase === 'starting' || pending === 'start')
        return `OBS ${name}正在开始，请等待状态稳定后重试。`;
      if (phase === 'stopping' || pending === 'stop')
        return `OBS ${name}正在停止，请等待状态稳定后重试。`;
      if (active === true || phase === 'active' || phase === 'paused' || phase === 'reconnecting')
        return `OBS ${name}正在运行，请停止${name}后重试。`;
      if (active !== false || phase !== 'idle') return `OBS ${name}状态未确认，请检查 OBS 后重试。`;
      return null;
    };
    for (const [kind, name] of [
      ['stream', '直播'],
      ['record', '录制'],
    ] as const) {
      const state = this.values[kind];
      const reason = message(name, state.phase, state.active, state.pending);
      if (reason) return reason;
    }
    for (const [kind, name] of [
      ['replay', '回放缓冲'],
      ['virtual', '虚拟摄像头'],
    ] as const) {
      const phase = this.warmupExtraOutputs[kind];
      const reason = message(
        name,
        phase,
        phase === 'active' ? true : phase === 'unknown' ? null : false,
      );
      if (reason) return reason;
    }
    return null;
  }

  snapshot(): ObsOutputsStatus {
    return {
      stream: { ...this.values.stream, ownedBySession: this.ownedBySession.stream },
      record: { ...this.values.record, ownedBySession: this.ownedBySession.record },
      streamDestination: this.streamDestination,
    };
  }

  clearSessionOwnership(): void {
    this.sessionGeneration++;
    this.ownedBySession = { stream: false, record: false };
  }

  waitForAutomaticAudioConnection(): boolean {
    if (this.connection.connected) return false;
    void this.connection.connect().catch(() => undefined);
    return true;
  }

  private result(kind: ObsOutputKind, result: ObsOutputResult): void {
    this.values[kind] = { ...this.values[kind], result };
  }

  private notifyOutputsIdle(wasIdle: boolean): void {
    if (this.ready && !wasIdle && this.hasConfirmedIdleOutputs())
      this.observeProgram('outputs-idle');
  }

  private update(
    kind: ObsOutputKind,
    phase: ObsOutputPhase,
    active: boolean | null,
    suppressIdleNotice = false,
  ): void {
    if (phase === 'idle') this.ownedBySession[kind] = false;
    const previous = this.values[kind];
    if (previous.phase === phase && previous.active === active) return;
    const wasIdle = this.hasConfirmedIdleOutputs();
    this.outputVersion++;
    const next = { ...previous, phase, active, revision: randomUUID() };
    if (kind === 'stream' && phase !== 'active') {
      this.streamSample = undefined;
      delete next.health;
    }
    this.values[kind] = next;
    if (!suppressIdleNotice) this.notifyOutputsIdle(wasIdle);
  }

  private invalidate(): void {
    this.clearSessionOwnership();
    this.streamDestination = 'unknown';
    this.mediaInputUuids.clear();
    this.outputVersion++;
    this.configurationVersion++;
    this.onConfigurationChanged?.();
    this.streamBytes = undefined;
    this.streamSample = undefined;
    this.warmupExtraOutputs.replay = 'unknown';
    this.warmupExtraOutputs.virtual = 'unknown';
    this.warmupCollectionChanging = false;
    this.warmupExitStarted = false;
    this.ready = false;
    this.reading = undefined;
    for (const kind of kinds) this.update(kind, 'unknown', null);
    if (!this.closed) this.observeProgram('disconnected');
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const stop of this.subscriptions) stop();
    this.invalidate();
  }

  private event(kind: ObsOutputKind, event: { outputState: string; outputActive: boolean }): void {
    const starting = this.unconfirmedStart[kind];
    if (event.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTING' && !starting) {
      this.ownedBySession[kind] = false;
      const current = { ...this.values[kind] };
      delete current.result;
      this.values[kind] = current;
    }
    if (
      event.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED' ||
      event.outputState === 'OBS_WEBSOCKET_OUTPUT_RECONNECTED'
    ) {
      this.unconfirmedStart[kind] = false;
      if (starting) this.result(kind, { action: 'start', state: 'started' });
    } else if (event.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') {
      this.ownedBySession[kind] = false;
      this.unconfirmedStart[kind] = false;
      if (starting)
        this.result(kind, {
          action: 'start',
          state: 'failed',
          code: 'obs_output_failed',
          message:
            kind === 'stream'
              ? 'OBS 已停止本次直播启动，未确认连接建立。请在 OBS 核对后重试。'
              : 'OBS 已停止本次录像启动，未确认录像开始。请在 OBS 核对后重试。',
        });
    }
    this.outputVersion++;
    this.events[kind]++;
    const phases: Record<string, ObsOutputPhase> = {
      OBS_WEBSOCKET_OUTPUT_STARTING: 'starting',
      OBS_WEBSOCKET_OUTPUT_STARTED: 'active',
      OBS_WEBSOCKET_OUTPUT_STOPPING: 'stopping',
      OBS_WEBSOCKET_OUTPUT_STOPPED: 'idle',
      OBS_WEBSOCKET_OUTPUT_RECONNECTING: 'reconnecting',
      OBS_WEBSOCKET_OUTPUT_RECONNECTED: 'active',
      OBS_WEBSOCKET_OUTPUT_PAUSED: 'paused',
      OBS_WEBSOCKET_OUTPUT_RESUMED: 'active',
    };
    const phase = phases[event.outputState] ?? 'unknown';
    if (kind === 'stream' && ['starting', 'stopping', 'idle', 'reconnecting'].includes(phase))
      this.streamBytes = undefined;
    if (phase === 'starting' || phase === 'stopping') this.transitionAt[kind] = Date.now();
    this.update(kind, phase, phase === 'unknown' ? null : event.outputActive);
    if (phase === 'starting' || phase === 'active' || event.outputActive) {
      this.onOutputActivity?.(true);
    } else if (!this.hasActiveStreamOrRecord()) {
      this.onOutputActivity?.(false);
    }
  }

  private subscribe(): void {
    const client = this.connection;
    const subscribe: ObsConnection['subscribe'] = (event, listener) => {
      const stop = client.subscribe(event, listener);
      this.subscriptions.push(stop);
      return stop;
    };
    const current = () => !this.closed && client.authenticated;
    subscribe('StreamStateChanged', (event) => {
      if (current()) this.event('stream', event);
    });
    subscribe('RecordStateChanged', (event) => {
      if (current()) this.event('record', event);
    });
    subscribe('CurrentProgramSceneChanged', (event) => {
      if (current()) {
        if (!this.expectsScene(event.sceneUuid)) this.outputVersion++;
        if (this.programIdentity)
          this.programIdentity = {
            ...this.programIdentity,
            scene: this.programIdentity.scene.startsWith('uuid:')
              ? `uuid:${event.sceneUuid}`
              : `name:${event.sceneName}`,
          };
        if (!this.warmupCollectionChanging)
          this.observeProgram('scene', event.sceneUuid, event.sceneName);
      }
    });
    subscribe('CurrentSceneCollectionChanged', (event) => {
      if (current()) {
        this.configurationVersion++;
        this.warmupCollectionChanging = false;
        if (this.programIdentity)
          this.programIdentity = { ...this.programIdentity, collection: event.sceneCollectionName };
        this.observeProgram('collection', event.sceneCollectionName);
        if (event.sceneCollectionName === OBS_COLLECTION)
          this.onCollectionSceneItemEvent?.({
            kind: 'collection-ready',
            collectionName: event.sceneCollectionName,
          });
      }
    });
    subscribe('CurrentSceneCollectionChanging', (event) => {
      if (current()) {
        this.mediaInputUuids.clear();
        this.configurationVersion++;
        this.warmupCollectionChanging = true;
        this.ready = false;
        this.observeProgram('collection-changing', event.sceneCollectionName);
      }
    });
    const extraOutput = (
      kind: 'replay' | 'virtual',
      event: { outputActive: boolean; outputState: string },
    ) => {
      if (!current()) return;
      this.outputVersion++;
      const phases: Record<string, typeof this.warmupExtraOutputs.replay> = {
        OBS_WEBSOCKET_OUTPUT_STARTING: 'starting',
        OBS_WEBSOCKET_OUTPUT_STARTED: 'active',
        OBS_WEBSOCKET_OUTPUT_STOPPING: 'stopping',
        OBS_WEBSOCKET_OUTPUT_STOPPED: 'idle',
        OBS_WEBSOCKET_OUTPUT_RECONNECTING: 'active',
        OBS_WEBSOCKET_OUTPUT_RECONNECTED: 'active',
      };
      const wasIdle = this.hasConfirmedIdleOutputs();
      const phase = phases[event.outputState] ?? 'unknown';
      this.warmupExtraOutputs[kind] =
        phase === 'idle' && event.outputActive !== false ? 'unknown' : phase;
      if (phase === 'starting' || phase === 'stopping') this.extraTransitionAt[kind] = Date.now();
      this.notifyOutputsIdle(wasIdle);
    };
    subscribe('ReplayBufferStateChanged', (event) => extraOutput('replay', event));
    subscribe('VirtualcamStateChanged', (event) => extraOutput('virtual', event));
    for (const event of [
      'SceneCreated',
      'SceneRemoved',
      'SceneNameChanged',
      'SceneItemCreated',
      'SceneItemRemoved',
      'SceneItemEnableStateChanged',
      'SceneItemTransformChanged',
      'SceneItemListReindexed',
      'InputCreated',
      'InputRemoved',
      'InputNameChanged',
      'InputSettingsChanged',
      'CurrentProfileChanging',
      'CurrentProfileChanged',
    ] as const)
      subscribe(event, (data) => {
        if (!current()) return;
        if (
          event === 'InputRemoved' &&
          data &&
          'inputUuid' in data &&
          typeof data.inputUuid === 'string'
        )
          this.mediaInputUuids.delete(data.inputUuid);
        if (
          event === 'SceneItemEnableStateChanged' &&
          (!this.programIdentity || this.programIdentity.collection === OBS_COLLECTION)
        ) {
          const item = data as unknown as {
            sceneName?: unknown;
            sceneItemId?: unknown;
            sceneItemEnabled?: unknown;
          };
          if (
            typeof item.sceneName === 'string' &&
            typeof item.sceneItemId === 'number' &&
            typeof item.sceneItemEnabled === 'boolean'
          )
            this.onCollectionSceneItemEvent?.({
              kind: 'scene-item-enabled',
              sceneName: item.sceneName,
              sceneItemId: item.sceneItemId,
              sceneItemEnabled: item.sceneItemEnabled,
            });
        }
        if (event !== 'InputSettingsChanged' || this.preparationSettingsChanged(data)) {
          this.configurationVersion++;
          this.onConfigurationChanged?.();
        }
      });
    subscribe('ExitStarted', () => {
      if (current()) {
        this.outputVersion++;
        this.warmupExitStarted = true;
      }
    });
    subscribe('ConnectionClosed', () => this.invalidate());
    subscribe('ready', () => {
      void this.read().catch(() => undefined);
    });
  }

  private async initialize(epoch: number): Promise<void> {
    const outputEpoch = this.outputEpoch;
    const collectionGeneration = this.connection.observationContext().collectionGeneration;
    const [collection, scene] = await Promise.all([
      this.query(
        this.connection.call('GetSceneCollectionList', undefined, { epoch, timeoutMs: REQUEST_MS }),
      ),
      this.query(
        this.connection.call('GetCurrentProgramScene', undefined, { epoch, timeoutMs: REQUEST_MS }),
      ),
    ]);
    if (epoch !== this.connection.epoch || this.closed)
      throw new Error('OBS connection superseded');
    const identity =
      outputEpoch === this.outputEpoch &&
      collectionGeneration === this.connection.observationContext().collectionGeneration &&
      typeof collection?.currentSceneCollectionName === 'string' &&
      typeof scene?.currentProgramSceneName === 'string'
        ? {
            endpoint: this.connection.endpoint!,
            collection: collection.currentSceneCollectionName,
            scene:
              typeof scene.currentProgramSceneUuid === 'string'
                ? `uuid:${scene.currentProgramSceneUuid}`
                : `name:${scene.currentProgramSceneName}`,
          }
        : undefined;
    const reconnected = this.initializedEpoch !== undefined && this.initializedEpoch !== epoch;
    const collectionChanged = this.warmupCollectionChanging;
    this.programIdentity = identity;
    this.warmupCollectionChanging = false;
    this.ready = true;
    if (collectionChanged) this.observeProgram('collection', identity?.collection);
    if (reconnected)
      this.observeProgram(
        'reconnected',
        identity?.collection,
        identity?.collection === OBS_COLLECTION ? scene?.currentProgramSceneName : undefined,
      );
    if (this.initializedEpoch !== epoch) this.outputVersion++;
    this.initializedEpoch = epoch;
    this.onConfigurationChanged?.();
    if (this.hasConfirmedIdleOutputs()) this.observeProgram('outputs-idle');
    if (identity?.collection === OBS_COLLECTION)
      this.onCollectionSceneItemEvent?.({
        kind: 'collection-ready',
        collectionName: identity.collection,
      });
  }

  private async query<T>(request: Promise<T>): Promise<T | null> {
    try {
      return await request;
    } catch (error) {
      const config = await this.config.read();
      this.diagnostic(error, config.password);
      return null;
    }
  }

  private async readStreamDestination(
    epoch: number,
  ): Promise<NonNullable<ObsOutputsStatus['streamDestination']>> {
    try {
      const { streamServiceType, streamServiceSettings } = await this.connection.call(
        'GetStreamServiceSettings',
        undefined,
        { epoch, timeoutMs: REQUEST_MS },
      );
      const present = (key: string) => {
        const value = streamServiceSettings?.[key];
        return typeof value === 'string' && value.trim().length > 0;
      };
      if (streamServiceType === 'rtmp_custom')
        return present('server') ? 'configured' : 'unconfigured';
      if (streamServiceType === 'rtmp_common')
        return present('service') && (present('key') || present('server'))
          ? 'configured'
          : 'unconfigured';
    } catch {
      // A service response or failure can contain credentials.
    }
    return 'unknown';
  }

  private async refresh(epoch: number): Promise<void> {
    const wasIdle = this.hasConfirmedIdleOutputs();
    const versions = { ...this.events };
    const extraVersion = this.outputEpoch;
    const [destination, stream, record, replay, virtual] = await Promise.all([
      this.readStreamDestination(epoch),
      this.query(
        this.connection.call('GetStreamStatus', undefined, { epoch, timeoutMs: REQUEST_MS }),
      ),
      this.query(
        this.connection.call('GetRecordStatus', undefined, { epoch, timeoutMs: REQUEST_MS }),
      ),
      this.query(
        this.connection
          .call('GetReplayBufferStatus', undefined, { epoch, timeoutMs: REQUEST_MS })
          .catch((error: unknown) => {
            // OBS reports an absent replay output, not an unknown activity state.
            if (
              error instanceof OBSWebSocketError &&
              error.code === 604 &&
              error.message === 'Replay buffer is not available.'
            )
              return { outputActive: false };
            throw error;
          }),
      ),
      this.query(
        this.connection.call('GetVirtualCamStatus', undefined, { epoch, timeoutMs: REQUEST_MS }),
      ),
    ]);
    if (this.connection.epoch !== epoch || this.closed)
      throw new Error('OBS connection superseded');
    this.streamDestination = destination;
    const extrasCurrent = extraVersion === this.outputEpoch;
    for (const [kind, value] of [
      ['replay', replay],
      ['virtual', virtual],
    ] as const) {
      if (!extrasCurrent) continue;
      const previous = this.warmupExtraOutputs[kind];
      if (previous === 'starting' || previous === 'stopping') {
        if (Date.now() - this.extraTransitionAt[kind] < CONFIRM_MS) continue;
        this.warmupExtraOutputs[kind] = 'unknown';
        this.outputVersion++;
        continue;
      }
      const phase =
        value?.outputActive === true
          ? 'active'
          : value?.outputActive === false
            ? 'idle'
            : 'unknown';
      if (this.warmupExtraOutputs[kind] !== phase) {
        this.outputVersion++;
        this.warmupExtraOutputs[kind] = phase;
      }
    }
    for (const kind of kinds) {
      // Events received while reading are newer than this snapshot.
      if (this.events[kind] !== versions[kind]) continue;
      const value = kind === 'stream' ? stream : record;
      if (!value || typeof value.outputActive !== 'boolean') {
        this.update(kind, 'unknown', null, true);
        continue;
      }
      const previous = this.values[kind].phase;
      const bytes =
        kind === 'stream' &&
        typeof stream?.outputBytes === 'number' &&
        Number.isFinite(stream.outputBytes) &&
        stream.outputBytes >= 0
          ? stream.outputBytes
          : undefined;
      // Counters may retain the previous stream's bytes during delay buffering.
      // Only an observed increase (or STARTED/RECONNECTED) proves transmission.
      const transmitting =
        stream?.outputReconnecting === false &&
        bytes !== undefined &&
        this.streamBytes !== undefined &&
        bytes > this.streamBytes;
      if (kind === 'stream') this.streamBytes = value.outputActive ? bytes : undefined;
      const phase = !value.outputActive
        ? 'idle'
        : previous === 'stopping'
          ? 'stopping'
          : kind === 'stream' && stream?.outputReconnecting
            ? 'reconnecting'
            : kind === 'stream' && previous !== 'active' && !transmitting
              ? previous === 'starting' || this.unconfirmedStart[kind]
                ? 'starting'
                : 'unknown'
              : kind === 'record' && record?.outputPaused
                ? 'paused'
                : 'active';
      // A transitional event is stronger evidence than a snapshot of the old active bit.
      if (
        (previous === 'starting' &&
          !value.outputActive &&
          Date.now() - this.transitionAt[kind] < CONFIRM_MS) ||
        (previous === 'stopping' &&
          value.outputActive &&
          Date.now() - this.transitionAt[kind] < CONFIRM_MS)
      )
        continue;
      if (!value.outputActive) this.ownedBySession[kind] = false;
      if ((this.unconfirmedStart[kind] || previous === 'starting') && !value.outputActive)
        this.update(kind, 'unknown', null, true);
      else {
        this.update(kind, phase, value.outputActive, true);
        if (kind === 'stream' && phase === 'active' && stream) {
          const at = performance.now();
          const durationMs = nonnegative(stream.outputDuration);
          const prior = this.streamSample;
          const interval = prior ? at - prior.at : 0;
          const bitrateKbps =
            prior &&
            bytes !== undefined &&
            bytes >= prior.bytes &&
            durationMs !== null &&
            durationMs >= prior.durationMs &&
            interval > 0 &&
            interval <= 10_000
              ? Math.round(((bytes - prior.bytes) * 8) / interval)
              : null;
          this.streamSample =
            bytes === undefined || durationMs === null ? undefined : { bytes, at, durationMs };
          this.values.stream = {
            ...this.values.stream,
            health: {
              durationMs,
              bitrateKbps,
              droppedFrames: nonnegative(stream.outputSkippedFrames),
            },
          };
        }
        if (this.unconfirmedStart[kind] && phase === 'active') {
          this.unconfirmedStart[kind] = false;
          this.result(kind, { action: 'start', state: 'started' });
        }
      }
    }
    this.notifyOutputsIdle(wasIdle);
  }

  async read(): Promise<ObsOutputsStatus> {
    if (this.closed) throw new Error('OBS outputs closed');
    await this.connection.connect();
    const epoch = this.connection.epoch;
    if (!this.reading) {
      const task = this.refresh(epoch)
        .then(async () => {
          if (!this.ready) await this.initialize(epoch);
        })
        .catch((error: unknown) => {
          if (this.connection.epoch === epoch) {
            this.warmupExtraOutputs.replay = 'unknown';
            this.warmupExtraOutputs.virtual = 'unknown';
            for (const kind of kinds) this.update(kind, 'unknown', null);
          }
          throw error;
        });
      this.reading = task;
      void task
        .finally(() => {
          if (this.reading === task) this.reading = undefined;
        })
        .catch(() => undefined);
    }
    await this.reading;
    return this.snapshot();
  }

  async command(
    command: ObsOutputCommand,
    valid: () => boolean = () => true,
  ): Promise<ObsOutputsStatus> {
    const { output, action, expectedRevision } = command;
    if (this.values[output].pending)
      throw new ObsOutputError('obs_output_busy', 'OBS 正在处理此输出，请等待状态确认。');
    if (action === 'start' && this.unconfirmedStart[output]) {
      await this.read().catch(() => undefined);
      if (this.values[output].phase === 'active' || this.values[output].phase === 'paused') {
        this.unconfirmedStart[output] = false;
        this.result(output, { action, state: 'started' });
        return this.snapshot();
      }
      throw new ObsOutputError(
        'obs_output_unconfirmed',
        '已重新查询 OBS；上一次输出操作尚未确认，请勿重复操作。',
      );
    }
    if (expectedRevision === null) {
      if (action !== 'start')
        throw new ObsOutputError('obs_output_unconfirmed', '请先确认 OBS 输出状态。');
      await this.read().catch(() => undefined);
    }
    const state = this.values[output];
    if (state.pending || state.phase === 'starting' || state.phase === 'stopping')
      throw new ObsOutputError('obs_output_busy', 'OBS 正在处理此输出，请等待状态确认。');
    if (expectedRevision !== null && state.revision !== expectedRevision)
      throw new ObsOutputError('obs_output_stale', 'OBS 状态已变化，请核对后重新操作。');
    if (!this.ready || state.active === null) throw missingOutputObservation();
    const epoch = this.connection.epoch;
    const revision = state.revision;
    const sessionGeneration = this.sessionGeneration;
    this.values[output] = { ...state, pending: action };
    this.outputVersion++;
    const reached = () => {
      const current = this.values[output];
      return action === 'start'
        ? current.active === true && (current.phase === 'active' || current.phase === 'paused')
        : current.active === false && current.phase === 'idle';
    };
    try {
      if (action === 'start')
        await this.read().catch((cause: unknown) => {
          throw missingOutputObservation(cause);
        });
      if (epoch !== this.connection.epoch)
        throw new ObsOutputError('obs_output_stale', 'OBS 状态已变化，请核对后重新操作。');
      if (reached()) return this.snapshot();
      if (this.values[output].active === null) throw missingOutputObservation();
      if (this.values[output].revision !== revision)
        throw new ObsOutputError('obs_output_stale', 'OBS 状态已变化，请核对后重新操作。');
      if (action === 'start' && this.values[output].active !== false)
        throw new ObsOutputError(
          'obs_output_unconfirmed',
          'OBS 输出已在运行，连接状态尚未确认，请勿重复开始。',
        );
      if (!valid()) throw new ObsOutputError('obs_output_stale', '输出请求已取消，未发送到 OBS。');
      let failure: unknown;
      try {
        if (action === 'start') this.unconfirmedStart[output] = true;
        this.result(output, { action, state: 'pending' });
        await this.connection.call(requests[output][action], undefined, {
          epoch,
          timeoutMs: REQUEST_MS,
        });
        if (
          action === 'start' &&
          sessionGeneration === this.sessionGeneration &&
          this.values[output].result?.action === 'start' &&
          this.values[output].result?.state !== 'failed' &&
          (this.unconfirmedStart[output] || reached())
        )
          this.ownedBySession[output] = true;
        // A terminal event can arrive before the RPC acknowledgement.
        if (this.values[output].result?.state === 'pending')
          this.result(output, { action, state: 'accepted' });
      } catch (error) {
        failure = error;
        const config = await this.config.read();
        this.diagnostic(error, config.password);
      }
      // A successful RPC only acknowledges the request. Confirm the actual output.
      const deadline = Date.now() + CONFIRM_MS;
      while (this.connection.epoch === epoch && Date.now() < deadline) {
        const result = this.values[output].result;
        if (action === 'start' && result?.state === 'failed')
          throw new ObsOutputError('obs_output_failed', result.message ?? 'OBS 输出启动失败。');
        if (reached()) {
          if (action === 'start') this.unconfirmedStart[output] = false;
          this.result(output, { action, state: action === 'start' ? 'started' : 'stopped' });
          return this.snapshot();
        }
        await this.read().catch(() => undefined);
        if (this.connection.epoch !== epoch) break;
        if (reached()) {
          if (action === 'start') this.unconfirmedStart[output] = false;
          this.result(output, { action, state: action === 'start' ? 'started' : 'stopped' });
          return this.snapshot();
        }
        // A server rejection is definite; timeout/network failure may have executed.
        const failureCode = (failure as { code?: unknown } | undefined)?.code;
        if (typeof failureCode === 'number' && failureCode >= 200 && failureCode < 800) {
          if (action === 'start') this.unconfirmedStart[output] = false;
          throw rejectedOutput(failure);
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (this.connection.epoch === epoch && this.values[output].phase !== 'starting')
        this.update(output, 'unknown', null);
      throw new ObsOutputError(
        'obs_output_unconfirmed',
        '操作结果尚未确认，正在核实 OBS 状态。请勿重复操作。',
        { cause: failure },
      );
    } catch (error) {
      this.result(output, {
        action,
        state:
          error instanceof ObsOutputError && error.code !== 'obs_output_unconfirmed'
            ? 'failed'
            : 'unknown',
        ...(error instanceof ObsOutputError ? { code: error.code, message: error.message } : {}),
      });
      if (error instanceof ObsOutputError) throw error;
      throw new ObsOutputError(
        'obs_output_unconfirmed',
        '操作结果尚未确认，请等待 OBS 重新连接后核对。',
        { cause: error },
      );
    } finally {
      this.values[output] = { ...this.values[output], pending: null };
      if (this.ready && !this.hasActiveStreamOrRecord()) {
        this.onOutputActivity?.(false);
      }
    }
  }
}
