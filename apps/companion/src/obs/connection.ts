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
  private identified = false;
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
    for (const event of [
      'CurrentSceneCollectionChanging',
      'CurrentSceneCollectionChanged',
    ] as const)
      this.subscribe(event, () => {
        this.collectionGeneration++;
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
    return this.identified;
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

  connect(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('OBS connection closed'));
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    if (this.retry) return Promise.reject(this.failure ?? new Error('OBS reconnect scheduled'));
    const epoch = ++this.version;
    const task = this.open(epoch);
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
        this.scheduleRetry();
      });
      await bounded(
        client.connect(this.address, config.password, {
          eventSubscriptions: OBS_BASE_SUBSCRIPTIONS,
        }),
        TIMEOUT_MS,
        'OBS connection timeout',
      );
      if (epoch !== this.epoch) throw new Error('OBS connection superseded');
      this.identified = true;
      this.failure = undefined;
      this.delay = RETRY_MS;
      this.events.emit('ready');
    } catch (error) {
      if (epoch === this.epoch) {
        this.failure = error;
        this.retire();
        this.invalidate();
        this.scheduleRetry();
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
    if (!client || !this.connected || (options.epoch !== undefined && options.epoch !== epoch))
      throw new Error('OBS connection superseded');
    options.onDispatch?.();
    const result = await client.request(type, data, options.timeoutMs ?? TIMEOUT_MS);
    if (epoch !== this.epoch) throw new Error('OBS connection superseded');
    return result;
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
    const wasConnected = this.identified;
    this.client = undefined;
    this.identified = false;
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
