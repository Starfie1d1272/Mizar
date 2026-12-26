import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { EventSubscription } from 'obs-websocket-js';
import { afterEach, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { ObsConfigStore } from '../src/obs/config.js';
import { OBS_BASE_SUBSCRIPTIONS } from '../src/obs/connection.js';
import { readLocalObsConnection } from '../src/obs/local-connection.js';

vi.mock('obs-websocket-js', async () => await import('obs-websocket-js/json'));
vi.mock('../src/obs/local-connection.js', () => ({ readLocalObsConnection: vi.fn() }));

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.resetAllMocks();
});

const browserBaseUrl = 'http://127.0.0.1:3000';
type Request = {
  requestId: string;
  requestType: string;
  authentication?: string;
  eventSubscriptions?: number;
};

function hash(value: string) {
  return createHash('sha256').update(value).digest('base64');
}

async function obsServer(password?: string) {
  const app = Fastify();
  await app.register(websocket);
  const sockets = new Set<WebSocket>();
  const masks: number[] = [];
  const requests: { socket: number; type: string }[] = [];
  const notReady = new Map<string, number>();
  const stalled: (() => void)[] = [];
  let connections = 0;
  let stall: string | undefined;
  let stallReidentify = false;
  let stream = true;
  let record = true;
  app.get('/', { websocket: true }, (socket) => {
    sockets.add(socket);
    const id = ++connections;
    const send = (op: number, data: object) => socket.send(JSON.stringify({ op, d: data }));
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', (raw) => {
      const { op, d } = JSON.parse(raw.toString()) as { op: number; d: Request };
      if (op === 1 || op === 3) {
        masks.push(d.eventSubscriptions ?? -1);
        if (
          op === 1 &&
          password !== undefined &&
          d.authentication !== hash(hash(password + 'salt') + 'challenge')
        ) {
          socket.close(4009, 'Authentication Failed');
          return;
        }
        if (op === 3 && stallReidentify) stallReidentify = false;
        else send(2, { negotiatedRpcVersion: 1 });
      }
      if (op !== 6) return;
      requests.push({ socket: id, type: d.requestType });
      const unavailable = notReady.get(d.requestType) ?? 0;
      if (unavailable > 0) {
        notReady.set(d.requestType, unavailable - 1);
        send(7, {
          requestId: d.requestId,
          requestType: d.requestType,
          requestStatus: { result: false, code: 207 },
        });
        return;
      }
      if (d.requestType === 'StopStream') stream = false;
      if (d.requestType === 'StopRecord') record = false;
      if (d.requestType === 'StartRecord') record = true;
      const responses: Record<string, object> = {
        GetVersion: { obsVersion: '33.0.1' },
        GetStreamServiceSettings: {
          streamServiceType: 'rtmp_common',
          streamServiceSettings: { service: 'service', key: 'test-secret' },
        },
        GetStreamStatus: { outputActive: stream, outputReconnecting: false },
        GetRecordStatus: { outputActive: record },
        GetReplayBufferStatus: { outputActive: false },
        GetVirtualCamStatus: { outputActive: false },
        GetSceneCollectionList: { currentSceneCollectionName: 'Mizar 制播' },
        GetCurrentProgramScene: { currentProgramSceneName: '赛前等待' },
        GetInputList: { inputs: [] },
        GetSceneList: { scenes: [], currentProgramSceneName: '赛前等待' },
      };
      const reply = () =>
        send(7, {
          requestId: d.requestId,
          requestType: d.requestType,
          requestStatus: { result: true, code: 100 },
          responseData: responses[d.requestType] ?? {},
        });
      if (d.requestType === stall) {
        stall = undefined;
        stalled.push(reply);
      } else reply();
    });
    send(0, {
      obsWebSocketVersion: '5.6.3',
      rpcVersion: 1,
      ...(password === undefined
        ? {}
        : { authentication: { challenge: 'challenge', salt: 'salt' } }),
    });
  });
  const { port } = new URL(await app.listen({ host: '127.0.0.1', port: 0 }));
  cleanup.push(() => app.close());
  return {
    port: Number(port),
    masks,
    requests,
    stalled,
    notReady,
    stall: (type: string) => {
      stall = type;
    },
    stallReidentify: () => {
      stallReidentify = true;
    },
    get connections() {
      return connections;
    },
    disconnect: () => {
      for (const socket of sockets) socket.terminate();
    },
    emit: (eventType: string, eventIntent: number, eventData: object) => {
      for (const socket of sockets)
        socket.send(JSON.stringify({ op: 5, d: { eventType, eventIntent, eventData } }));
    },
  };
}

async function configAt(port: number, password = '') {
  const directory = await mkdtemp(join(tmpdir(), 'mizar-obs-connection-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const store = new ObsConfigStore(join(directory, 'obs.json'));
  cleanup.push(() => store.connection.close());
  await store.save({ executablePath: null, host: '127.0.0.1', port, password });
  return store;
}

it('shares concurrent identification and advances the epoch on disconnect and reconnect', async () => {
  const server = await obsServer();
  const { connection } = await configAt(server.port);
  const connect = connection.connect();
  expect(connection.connect()).toBe(connect);
  await connect;
  const initialEpoch = connection.epoch;
  expect(server.connections).toBe(1);

  const lost = vi.fn();
  connection.subscribe('ConnectionClosed', lost);
  server.disconnect();
  await vi.waitFor(() => expect(lost).toHaveBeenCalledOnce());
  expect(connection.epoch).toBeGreaterThan(initialEpoch);
  const disconnectedEpoch = connection.epoch;
  expect(connection.connected).toBe(false);
  await vi.waitFor(() => expect(connection.connected).toBe(true), { timeout: 2700 });
  expect(connection.epoch).toBeGreaterThan(disconnectedEpoch);
  expect(server.connections).toBe(2);
});

it('shares cold OBS readiness and caches GetVersion for the current connection', async () => {
  const server = await obsServer();
  server.notReady.set('GetSceneCollectionList', 2);
  const { connection } = await configAt(server.port);
  const opening = connection.connect();
  await vi.waitFor(() => expect(connection.state).toBe('initializing'));
  expect(connection.authenticated).toBe(true);
  expect(connection.connected).toBe(false);
  await Promise.all([opening, connection.connect(true), connection.connect()]);
  await Promise.all([connection.call('GetVersion'), connection.call('GetVersion')]);
  expect(connection.state).toBe('ready');
  expect(server.connections).toBe(1);
  expect(server.requests.filter(({ type }) => type === 'GetVersion')).toHaveLength(1);
  expect(server.requests.filter(({ type }) => type === 'GetSceneCollectionList')).toHaveLength(3);
});

it('pauses ordinary RPC on collection change and explicit check wakes reconnect backoff', async () => {
  const server = await obsServer();
  const { connection } = await configAt(server.port);
  await connection.connect();
  const epoch = connection.epoch;
  server.emit('CurrentSceneCollectionChanging', EventSubscription.Config, {
    sceneCollectionName: 'Mizar 制播',
  });
  await vi.waitFor(() => expect(connection.state).toBe('switching'));
  await expect(
    connection.call('GetCurrentProgramScene', undefined, { epoch }),
  ).rejects.toMatchObject({ code: 207 });
  expect(server.requests.filter(({ type }) => type === 'GetCurrentProgramScene')).toHaveLength(0);
  server.emit('CurrentSceneCollectionChanged', EventSubscription.Config, {
    sceneCollectionName: 'Mizar 制播',
  });
  await connection.connect();
  expect(connection.state).toBe('ready');
  server.disconnect();
  await vi.waitFor(() => expect(connection.state).toBe('disconnected'));
  await expect(connection.connect()).rejects.toThrow();
  await connection.connect(true);
  expect(server.connections).toBe(2);
});

it('rejects only the timed-out request, leaving later requests usable on the same connection', async () => {
  const server = await obsServer();
  const { connection } = await configAt(server.port);
  await connection.connect();
  const epoch = connection.epoch;
  server.stall('GetSceneList');
  await expect(connection.call('GetSceneList', undefined, { timeoutMs: 40 })).rejects.toThrow(
    'OBS request timeout',
  );
  expect(connection.epoch).toBe(epoch);
  expect(connection.connected).toBe(true);
  expect(server.connections).toBe(1);
  server.stalled.shift()!();
  expect(await connection.call('GetVersion')).toMatchObject({ obsVersion: '33.0.1' });
});

it('multiplexes events and reidentifies the same socket for scoped volume meters', async () => {
  const server = await obsServer();
  const { connection } = await configAt(server.port);
  const first = vi.fn();
  const second = vi.fn();
  const unsubscribe = connection.subscribe('InputVolumeMeters', first);
  connection.subscribe('InputVolumeMeters', second);
  await connection.setMeterSubscription(true);
  try {
    const meter = { inputs: [{ inputName: '游戏声音', inputLevelsMul: [[0.25, 0.5, 0.5]] }] };
    server.emit('InputVolumeMeters', EventSubscription.InputVolumeMeters, meter);
    await vi.waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(meter));
    unsubscribe();
    server.emit('InputVolumeMeters', EventSubscription.InputVolumeMeters, meter);
    await vi.waitFor(() => expect(second).toHaveBeenCalledTimes(2));
    expect(first).toHaveBeenCalledOnce();
  } finally {
    await connection.setMeterSubscription(false);
  }
  expect(server.connections).toBe(1);
  expect(server.masks).toEqual([
    OBS_BASE_SUBSCRIPTIONS,
    OBS_BASE_SUBSCRIPTIONS | EventSubscription.InputVolumeMeters,
    OBS_BASE_SUBSCRIPTIONS,
  ]);
});

it('resends Reidentify when the previous attempt to close volume meters timed out', async () => {
  const server = await obsServer();
  const { connection } = await configAt(server.port);
  await connection.setMeterSubscription(true);
  server.stallReidentify();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const close = expect(connection.setMeterSubscription(false)).rejects.toThrow(
      'OBS meter subscription timeout',
    );
    await vi.waitFor(() => expect(server.masks).toHaveLength(3));
    await vi.advanceTimersByTimeAsync(4000);
    await close;
  } finally {
    vi.useRealTimers();
  }
  await connection.setMeterSubscription(false);
  expect(server.connections).toBe(1);
  expect(server.masks.slice(2)).toEqual([OBS_BASE_SUBSCRIPTIONS, OBS_BASE_SUBSCRIPTIONS]);
});

it('coalesces repeated OBS connection failures in the diagnostic window', async () => {
  const { ObsAdapter } = await import('../src/obs/adapter.js');
  const config = await configAt(4455);
  const diagnostic = vi.fn();
  const adapter = new ObsAdapter(config, browserBaseUrl, diagnostic);
  cleanup.push(() => adapter.close());
  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  vi.spyOn(config.connection, 'connect').mockRejectedValue(refused);

  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(adapter.switchScene('waiting')).rejects.toBe(refused);
  }

  const failures = diagnostic.mock.calls.filter(([stage]) => stage === 'obs_connect');
  expect(failures).toEqual([
    ['obs_connect', expect.objectContaining({ kind: 'refused', occurrences: 1 })],
  ]);
});

it('requires reconfirming changed OBS outputs and stops only the confirmed output in the production exit transaction', async () => {
  const { ObsAdapter } = await import('../src/obs/adapter.js');
  const { createServer } = await import('node:http');
  const { registerDesktopFinishRoutes } = await import('../src/program-scenes/workspace-exit.js');
  const { createProduction, registerProductionRoutes } =
    await import('../src/program-scenes/production.js');
  const server = await obsServer();
  const config = await configAt(server.port);
  const adapter = new ObsAdapter(config, browserBaseUrl);
  const app = Fastify();
  const runtimeToken = 'a'.repeat(64);
  const desktopToken = 'b'.repeat(64);
  let nativeCalls = 0;
  let finishNative: (() => void) | undefined;
  const desktop = createServer((request, response) => {
    expect(request.url).toBe('/workspace/finish');
    expect(request.headers['x-mizar-native-control']).toBe(desktopToken);
    nativeCalls++;
    finishNative = () => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ finishProduction: true, message: null }));
    };
  });
  await new Promise<void>((resolve) => desktop.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        desktop.closeAllConnections();
        desktop.close(() => resolve());
      }),
  );
  cleanup.push(
    () => adapter.close(),
    () => app.close(),
  );
  const production = createProduction({
    scenes: {
      holdAutomatic: () => {},
      selectWaitingForExit: async () => ({ ok: true }),
      controlValid: () => () => true,
      get: () => ({ active: 'waiting', preparing: undefined, revision: 's' }),
      setResourceActivationPending: () => {},
    } as unknown as Parameters<typeof createProduction>[0]['scenes'],
    obs: {
      outputStatus: adapter.outputStatus.bind(adapter),
      outputCommand: adapter.outputCommand.bind(adapter),
      clearOutputOwnership: () => {},
      pauseAutomatic: () => {},
      resumeAutomatic: () => {},
      settleAutomatic: async () => {},
      restoreVideo: async () => {},
      restoreProgram: async () => {},
      startRecovery: () => {},
    } as unknown as Parameters<typeof createProduction>[0]['obs'],
    camera: () => undefined,
    demo: () => undefined,
    observer: { endProduction: () => {} } as Parameters<typeof createProduction>[0]['observer'],
    binding: () => undefined,
    waitForBroadcast: async () => {},
    obsExit: { previousUnconfirmed: false, record: async () => {}, wait: async () => {} },
    warn: () => {},
    error: () => {},
  });
  await production.change({
    action: 'enter',
    expectedRevision: production.get().revision,
    preparationId: null,
  });
  registerProductionRoutes(app, {
    production,
    originPolicy: { mode: 'loopback', bindHost: '127.0.0.1', allowedOrigins: [] },
  });
  const address = desktop.address();
  if (!address || typeof address === 'string') throw new Error('missing test listener');
  registerDesktopFinishRoutes(app, {
    runtimeToken,
    desktop: { address: '127.0.0.1:' + address.port, token: desktopToken },
    production,
  });
  const outputs = await adapter.outputStatus(false);
  const intent = {
    expectedRevision: production.get().revision,
    stream: { stop: true, revision: outputs.stream.revision },
    record: { stop: false, revision: outputs.record.revision },
  };
  const submit = (payload: typeof intent) =>
    app.inject({
      method: 'POST',
      url: '/operator/production',
      headers: { origin: browserBaseUrl },
      payload: {
        action: 'finish',
        expectedRevision: intent.expectedRevision,
        outputIntent: payload,
      },
    });
  const stale = await submit({ ...intent, record: { ...intent.record, revision: 'stale' } });
  expect(stale.statusCode).toBe(409);
  expect(production.get().mode).toBe('live');
  expect(server.requests.some(({ type }) => ['StopStream', 'StopRecord'].includes(type))).toBe(
    false,
  );

  const exit = {
    method: 'POST' as const,
    url: '/runtime/desktop-finish',
    payload: {
      expectedRevision: intent.expectedRevision,
      ticket: 1,
      confirmSteamCancelled: false,
      diagnosticTaskId: null,
      diagnosticOperationId: null,
      diagnosticTrigger: null,
      outputIntent: intent,
    },
  };
  expect((await app.inject(exit)).statusCode).toBe(403);
  const acceptedRequest = app
    .inject({ ...exit, headers: { 'x-runtime-token': runtimeToken } })
    .then((result) => result);
  // Await the actual native HTTP receipt; completion remains blocked until its response.
  await vi.waitFor(() => expect(nativeCalls).toBe(1));
  expect(production.get().canEnter).toBe(false);
  expect(production.get().mode).toBe('live');
  expect(production.outputStartValidity()()).toBe(false);
  expect(
    (await app.inject({ ...exit, headers: { 'x-runtime-token': runtimeToken } })).statusCode,
  ).toBe(409);
  expect(
    (
      await production.change({
        action: 'enter',
        expectedRevision: intent.expectedRevision,
        preparationId: null,
      })
    ).ok,
  ).toBe(false);
  finishNative?.();
  const accepted = await acceptedRequest;
  expect(accepted.statusCode).toBe(200);
  expect(nativeCalls).toBe(1);
  expect(production.get().mode).toBe('preparation');
  expect(production.get().canEnter).toBe(true);
  expect(server.requests.filter(({ type }) => ['StopStream', 'StopRecord'].includes(type))).toEqual(
    [{ socket: 1, type: 'StopStream' }],
  );
});

it.each(['stream', 'record'] as const)(
  'stops %s on the shared socket while preparation is waiting for an RPC',
  async (output) => {
    const { ObsAdapter } = await import('../src/obs/adapter.js');
    const server = await obsServer();
    const config = await configAt(server.port);
    const adapter = new ObsAdapter(config, browserBaseUrl);
    cleanup.push(() => adapter.close());
    const initial = await adapter.outputStatus();
    expect(initial[output].active).toBe(true);

    server.stall('GetSceneCollectionList');
    const preparing = adapter.setBpCompactVisible(true).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(server.stalled).toHaveLength(1));
      const stopped = await adapter.outputCommand({
        output,
        action: 'stop',
        expectedRevision: initial[output].revision,
      });
      expect(stopped[output].active).toBe(false);
      expect(server.requests).toContainEqual({
        socket: 1,
        type: output === 'stream' ? 'StopStream' : 'StopRecord',
      });
      expect(server.connections).toBe(1);
    } finally {
      server.stalled.shift()?.();
      await preparing;
    }
  },
);

it.each([null, '/selected/obs64.exe'])(
  'refreshes verified local credentials for OBS path %s',
  async (selected) => {
    const { ObsAdapter } = await import('../src/obs/adapter.js');
    const current = await obsServer();
    const candidate = await obsServer('new-password');
    const store = await configAt(current.port);
    const adapter = new ObsAdapter(store, browserBaseUrl);
    cleanup.push(() => adapter.close());
    await store.save({ ...(await store.read()), executablePath: selected });
    const { connection } = store;
    await connection.connect();
    const epoch = connection.epoch;
    const next = {
      executablePath: selected ?? '/fake/obs64.exe',
      host: '127.0.0.1',
      port: candidate.port,
      password: 'new-password',
    };
    const stillCurrent = async () => true;
    vi.mocked(readLocalObsConnection).mockResolvedValueOnce({
      config: { ...next, password: 'incorrect-password' },
      stillCurrent,
    });
    await expect(adapter.useLocalConnection(() => true)).rejects.toThrow('authentication_failed');
    expect(connection.epoch).toBe(epoch);
    expect(connection.connected).toBe(true);
    expect((await store.read()).port).toBe(current.port);
    expect(current.connections).toBe(1);
    expect(candidate.masks).toEqual([0]);
    expect(await connection.call('GetVersion')).toMatchObject({ obsVersion: '33.0.1' });

    vi.mocked(readLocalObsConnection).mockResolvedValueOnce({ config: next, stillCurrent });
    await adapter.useLocalConnection(() => true, true);
    expect(readLocalObsConnection).toHaveBeenLastCalledWith(selected);
    expect(await store.read()).toMatchObject(next);
    expect(await connection.call('GetVersion')).toMatchObject({ obsVersion: '33.0.1' });
    expect(connection.epoch).toBeGreaterThan(epoch);
    expect(candidate.masks).toEqual([0, 0, OBS_BASE_SUBSCRIPTIONS]);
  },
);

it('returns only destination readiness and tracks output ownership through start, stop and session boundaries', async () => {
  const { ObsOutputController } = await import('../src/obs/outputs.js');
  const server = await obsServer();
  const store = await configAt(server.port);
  const outputs = new ObsOutputController(store, () => {});
  cleanup.push(() => outputs.close());
  const initial = await outputs.read();
  expect(initial.streamDestination).toBe('configured');
  expect(JSON.stringify(initial)).not.toContain('test-secret');
  expect(initial.record.ownedBySession).toBe(false);
  const stop = () =>
    outputs.command({
      output: 'record',
      action: 'stop',
      expectedRevision: outputs.snapshot().record.revision,
    });
  const start = () =>
    outputs.command({
      output: 'record',
      action: 'start',
      expectedRevision: outputs.snapshot().record.revision,
    });
  await stop();
  expect((await start()).record.ownedBySession).toBe(true);
  expect((await stop()).record.ownedBySession).toBe(false);
  await start();
  outputs.clearSessionOwnership();
  expect(outputs.snapshot().record).toMatchObject({ active: true, ownedBySession: false });
});
