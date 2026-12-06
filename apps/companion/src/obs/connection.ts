import { EventEmitter } from 'node:events';
import {
  EventSubscription,
  OBSWebSocket,
  OBSWebSocketError,
  WebSocketOpCode,
  type IncomingMessageTypes,
  type OutgoingMessageTypes,
  type EventTypes,
  type OBSRequestTypes,
  type OBSResponseTypes,
} from 'obs-websocket-js';
import type { ObsConfigStore } from './config.js';

export const OBS_BASE_SUBSCRIPTIONS =
  EventSubscription.All | EventSubscription.SceneItemTransformChanged;
const RETRY_MS = 1500;
const TIMEOUT_MS = 4000;
const READY_TIMEOUT_MS = 6000;
const COLLECTION_TIMEOUT_MS = 15_000;

export type ObsConnectionState =
  'disconnected' | 'connecting' | 'initializing' | 'ready' | 'switching';
const permanent = (error: unknown) =>
  [4008, 4009, 4010, 4011, 'AuthenticationFailed'].includes(
    (error as { code: number | string }).code,
  );
const notReady = () => new OBSWebSocketError(207, 'OBS RPC is not ready');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const collectionCommands = new Set(['SetCurrentSceneCollection', 'CreateSceneCollection']);

type Events = EventTypes & { ready: void };
type CallOptions = { timeoutMs?: number; epoch?: number; onDispatch?: () => void };

async function bounded<T>(task: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The library's call listener otherwise lives until a reply or socket close. */
class RequestSocket extends OBSWebSocket {
  async request(type: string, data: Record<string, unknown> | undefined, timeoutMs: number) {
    const requestId = RequestSocket.generateMessageId();
    const key = `res:${requestId}`;
    type Response = IncomingMessageTypes[WebSocketOpCode.RequestResponse];
    let onResponse!: (response: Response) => void;
    let onClose!: (error: OBSWebSocketError) => void;
    try {
      const reply = new Promise<Response>((resolve, reject) => {
        onResponse = resolve;
        onClose = reject;
        this.internalListeners.once(key, onResponse);
        this.once('ConnectionClosed', onClose);
      });
      const response = await bounded(
        Promise.all([
          this.message(WebSocketOpCode.Request, {
            requestId,
            requestType: type,
            requestData: data,
          } as OutgoingMessageTypes[WebSocketOpCode.Request]),
          reply,
        ]),
        timeoutMs,
        'OBS request timeout',
      ).then(([, response]) => response);
      if (!response.requestStatus.result) {
        throw new OBSWebSocketError(response.requestStatus.code, response.requestStatus.comment);
      }
      return response.responseData ?? {};
    } finally {
      this.internalListeners.off(key, onResponse);
      this.off('ConnectionClosed', onClose);
    }
  }
}

export class ObsConnection {
  private readonly events = new EventEmitter();
  private readonly forwarders = new Set<keyof EventTypes>();
  private client: RequestSocket | undefined;
  private connecting: Promise<void> | undefined;
  private retiring: Promise<void> = Promise.resolve();
  private retry: ReturnType<typeof setTimeout> | undefined;
  private delay = RETRY_MS;
  private failure: unknown;
  private closed = false;
  private phase: ObsConnectionState = 'disconnected';
  private collectionDeadline = 0;
  private readiness: Promise<void> | undefined;
  private versionInfo: Record<string, unknown> | undefined;
  private address: string | undefined;
  private version = 0;
  private collectionGeneration = 0;
  private inputGeneration = 0;
  private meterEnabled: boolean | null = false;
  private meterQueue = Promise.resolve();
  private readonly unsubscribe: () => void;

  constructor(private readonly config: Pick<ObsConfigStore, 'read' | 'onChanged'>) {
    this.unsubscribe = config.onChanged(() => this.reset());
    this.events.setMaxListeners(0);
    this.subscribe('CurrentSceneCollectionChanging', () => {
      this.collectionGeneration++;
      this.phase = 'switching';
      this.collectionDeadline = performance.now() + COLLECTION_TIMEOUT_MS;
    });
    this.subscribe('CurrentSceneCollectionChanged', () => {
      this.collectionGeneration++;
      this.phase = 'initializing';
      this.collectionDeadline = 0;
      void this.ensureReady().catch(() => undefined);
    });
    for (const event of [
      'InputCreated',
      'InputRemoved',
      'InputNameChanged',
      'InputSettingsChanged',
    ] as const)
      this.subscribe(event, () => {
        this.inputGeneration++;
      });
  }

  get epoch() {
    return this.version;
  }
  get connected() {
    return this.phase === 'ready';
  }
  get state(): ObsConnectionState {
    return this.phase;
  }
  get authenticated(): boolean {
    return this.phase !== 'disconnected' && this.phase !== 'connecting';
  }
  get endpoint() {
    return this.address;
  }

  observationContext() {
    return {
      connectionId: String(this.epoch),
      collectionGeneration: this.collectionGeneration,
      inputGeneration: this.inputGeneration,
    };
  }

  private forward(client: OBSWebSocket, event: keyof EventTypes) {
    const listener = (value: unknown) => {
      if (client === this.client) this.events.emit(event, value);
    };
    client.on(event, listener as never);
  }

  subscribe<K extends keyof Events>(event: K, listener: (value: Events[K]) => void) {
    this.events.on(event, listener);
    if (event !== 'ready' && event !== 'ConnectionClosed' && !this.forwarders.has(event)) {
      this.forwarders.add(event);
      if (this.client) this.forward(this.client, event);
    }
    return () => {
      this.events.off(event, listener);
    };
  }

  private scheduleRetry() {
    if (this.closed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.connect().catch(() => undefined);
    }, this.delay);
    this.retry.unref();
    this.delay = Math.min(15_000, this.delay * 2);
  }

  connect(immediate = false): Promise<void> {
    if (this.closed) return Promise.reject(new Error('OBS connection closed'));
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    if (this.authenticated) return this.ensureReady();
    if (this.failure && permanent(this.failure) && !immediate) return Promise.reject(this.failure);
    if (this.retry) {
      if (!immediate) return Promise.reject(this.failure ?? new Error('OBS reconnect scheduled'));
      clearTimeout(this.retry);
      this.retry = undefined;
    }
    this.phase = 'connecting';
    const epoch = ++this.version;
    const task = this.open(epoch).then(() => this.ensureReady());
    this.connecting = task;
    void task
      .finally(() => {
        if (this.connecting === task) this.connecting = undefined;
      })
      .catch(() => undefined);
    return task;
  }

  private async open(epoch: number) {
    try {
      await this.retiring;
      const config = await this.config.read();
      if (epoch !== this.epoch) throw new Error('OBS connection superseded');
      const client = new RequestSocket();
      this.client = client;
      this.address = `ws://${config.host}:${config.port}`;
      for (const event of this.forwarders) this.forward(client, event);
      client.on('ConnectionClosed', (error) => {
        if (this.client !== client) return;
        this.failure = error;
        this.invalidate(error);
        if (!permanent(error)) this.scheduleRetry();
      });
      await bounded(
        client.connect(this.address, config.password, {
          eventSubscriptions: OBS_BASE_SUBSCRIPTIONS,
        }),
        TIMEOUT_MS,
        'OBS connection timeout',
      );
      if (epoch !== this.epoch) throw new Error('OBS connection superseded');
      this.phase = 'initializing';
      this.failure = undefined;
      this.delay = RETRY_MS;
    } catch (error) {
      if (epoch === this.epoch) {
        this.failure = error;
        this.retire();
        this.invalidate();
        if (!permanent(error)) this.scheduleRetry();
      } else if (epoch + 1 === this.epoch && this.retry) {
        this.failure = error;
      }
      throw error;
    }
  }

  call<K extends keyof OBSRequestTypes>(
    type: K,
    data?: OBSRequestTypes[K],
    options?: CallOptions,
  ): Promise<OBSResponseTypes[K]>;
  call(
    type: string,
    data?: Record<string, unknown>,
    options?: CallOptions,
  ): Promise<Record<string, unknown>>;
  async call(
    type: string,
    data?: Record<string, unknown>,
    options: CallOptions = {},
  ): Promise<unknown> {
    if (options.epoch === undefined) await this.connect();
    const client = this.client;
    const epoch = this.epoch;
    if (!client || !this.authenticated || (options.epoch !== undefined && options.epoch !== epoch))
      throw new Error('OBS connection superseded');
    if (!this.connected) throw notReady();
    if (type === 'GetVersion' && this.versionInfo) return this.versionInfo;
    const collection = collectionCommands.has(type);
    const generation = this.collectionGeneration;
    const timeoutMs = options.timeoutMs ?? (collection ? COLLECTION_TIMEOUT_MS : TIMEOUT_MS);
    const deadline = performance.now() + timeoutMs;
    const dispatch = async () => {
      options.onDispatch?.();
      const result = await client.request(type, data, Math.max(1, deadline - performance.now()));
      if (epoch !== this.epoch) throw new Error('OBS connection superseded');
      if (collection && !this.connected) await this.ensureReady();
      return result;
    };
    try {
      return await dispatch();
    } catch (error) {
      if (epoch !== this.epoch) throw error;
      if (collection && (error as Error).message === 'OBS request timeout') {
        if (this.phase === 'switching') this.collectionDeadline = performance.now();
        await this.ensureReady().catch(() => undefined);
      }
      if ((error as { code?: number }).code !== 207) throw error;
      if (this.phase === 'ready') this.phase = 'initializing';
      const ready = this.ensureReady();
      await bounded(ready, Math.max(1, deadline - performance.now()), 'OBS RPC is not ready');
      if (epoch !== this.epoch || generation !== this.collectionGeneration) throw error;
      // OBS rejected the original request before execution. A lost reply never takes this path.
      return dispatch();
    }
  }

  private ensureReady(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.readiness) return this.readiness;
    const client = this.client;
    if (!client || !this.authenticated) return Promise.reject(notReady());
    const epoch = this.epoch;
    const task = (async () => {
      const deadline = Math.max(
        performance.now() + READY_TIMEOUT_MS,
        this.collectionDeadline + 1500,
      );
      const current = () => epoch === this.epoch && !this.closed;
      while (current() && performance.now() < deadline) {
        if (this.phase === 'switching' && performance.now() >= this.collectionDeadline)
          this.phase = 'initializing';
        if (this.phase !== 'switching') {
          const generation = this.collectionGeneration;
          try {
            const version =
              this.versionInfo ?? (await client.request('GetVersion', undefined, 750));
            if (!current()) break;
            this.versionInfo = version;
            await client.request('GetSceneCollectionList', undefined, 750);
            if (!current()) break;
            if (generation === this.collectionGeneration) {
              this.phase = 'ready';
              this.events.emit('ready');
              return;
            }
          } catch (error) {
            if (
              (error as { code?: number }).code !== 207 &&
              (error as Error).message !== 'OBS request timeout'
            )
              throw error;
          }
        }
        await sleep(250);
      }
      throw notReady();
    })();
    this.readiness = task;
    void task
      .finally(() => {
        if (this.readiness === task) this.readiness = undefined;
      })
      .catch(() => undefined);
    return task;
  }

  setMeterSubscription(enabled: boolean): Promise<void> {
    const task = this.meterQueue.then(async () => {
      if (enabled) await this.connect();
      if (!this.client || !this.connected || this.meterEnabled === enabled) return;
      const epoch = this.epoch;
      try {
        await bounded(
          this.client.reidentify({
            eventSubscriptions:
              OBS_BASE_SUBSCRIPTIONS | (enabled ? EventSubscription.InputVolumeMeters : 0),
          }),
          TIMEOUT_MS,
          'OBS meter subscription timeout',
        );
      } catch (error) {
        if (epoch === this.epoch) this.meterEnabled = null;
        throw error;
      }
      if (epoch !== this.epoch) throw new Error('OBS connection superseded');
      this.meterEnabled = enabled;
    });
    this.meterQueue = task.catch(() => undefined);
    return task;
  }

  private invalidate(error?: OBSWebSocketError) {
    const wasConnected = this.authenticated;
    this.client = undefined;
    this.phase = 'disconnected';
    this.collectionDeadline = 0;
    this.readiness = undefined;
    this.versionInfo = undefined;
    this.address = undefined;
    this.connecting = undefined;
    this.meterEnabled = false;
    this.version++;
    if (wasConnected)
      this.events.emit(
        'ConnectionClosed',
        error ?? new OBSWebSocketError(1000, 'OBS connection reset'),
      );
  }

  private retire() {
    const client = this.client;
    if (client)
      this.retiring = bounded(client.disconnect(), TIMEOUT_MS, 'OBS disconnect timeout').catch(
        () => undefined,
      );
  }

  reset() {
    const started = Boolean(this.client || this.connecting || this.retry);
    clearTimeout(this.retry);
    this.retry = undefined;
    this.delay = RETRY_MS;
    this.failure = undefined;
    this.retire();
    this.invalidate();
    if (started) void this.connect().catch(() => undefined);
  }

  async close() {
    this.closed = true;
    this.unsubscribe();
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retire();
    this.invalidate();
    await this.retiring;
  }
}
