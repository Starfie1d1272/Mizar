import { afterEach, expect, it, vi } from 'vitest';
vi.mock('obs-websocket-js', async () => await import('obs-websocket-js/json'));
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObsAdapter } from '../src/obs/adapter.js';
import { ObsCaptureWarmup } from '../src/obs/capture-warmup.js';
import { ObsConfigStore } from '../src/obs/config.js';
import { ObsOutputController } from '../src/obs/outputs.js';
import { OBS_COLLECTION, obsSceneName } from '../src/obs/desired-state.js';
import type { ObsNativeEvidence } from '../src/obs/native-evidence.js';
import { registerObsRoutes } from '../src/obs/routes.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
const prep = '00000000-0000-4000-8000-000000000001';
const origin = 'http://127.0.0.1:3000';
async function rig(scenario: 'normal' | 'starting' | 'takeover' | 'cancel' = 'normal') {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-warmup-ws-'));
  const obsServer = Fastify();
  await obsServer.register(websocket);
  const clients = new Set<{ send: (data: string) => void }>();
  const calls: string[] = [];
  const visibleWrites: string[] = [];
  let valid = true;
  let streaming = false;
  let streamStatusUnavailable = false;
  let streamBytes = 0;
  let allowOutput = true;
  let cancelOnCleanup = false;
  let captureAudio = false;
  const items: {
    sceneItemId: number;
    sourceUuid: string;
    sourceName: string;
    sceneItemEnabled: boolean;
  }[] = [];
  const item = () => items.find(({ sourceUuid }) => sourceUuid === 'capture-uuid');
  let geometry: Record<string, unknown> = {
    boundsType: 'OBS_BOUNDS_NONE',
    scaleX: 1,
    scaleY: 1,
    positionX: 0,
    positionY: 0,
    rotation: 0,
    width: 1920,
    height: 1080,
  };
  let diagnosticFailure = false;
  const notify = (eventType: string, eventData: unknown, eventIntent: number) => {
    for (const socket of clients)
      socket.send(JSON.stringify({ op: 5, d: { eventType, eventIntent, eventData } }));
  };
  obsServer.get('/', { websocket: true }, (socket) => {
    clients.add(socket);
    socket.on('close', () => clients.delete(socket));
    socket.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.6.3', rpcVersion: 1 } }));
    socket.on('message', (raw) => {
      const request = JSON.parse(raw.toString()) as {
        op: number;
        d: { requestType: string; requestId: string; requestData: Record<string, unknown> };
      };
      if (request.op === 1) {
        socket.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (request.op !== 6) return;
      void (async () => {
        const type = request.d.requestType;
        const data = request.d.requestData ?? {};
        if (data.sceneUuid === 'waiting-uuid') data.sceneName = obsSceneName('waiting');
        if (data.sceneUuid === 'gameplay-uuid') data.sceneName = obsSceneName('gameplay');
        calls.push(type);
        let responseData: Record<string, unknown> = {};
        if (type === 'GetStreamStatus' && streamStatusUnavailable) {
          responseData = {};
        } else if (
          [
            'GetStreamStatus',
            'GetRecordStatus',
            'GetReplayBufferStatus',
            'GetVirtualCamStatus',
          ].includes(type)
        )
          responseData = {
            outputActive: type === 'GetStreamStatus' && streaming,
            outputReconnecting: false,
            outputBytes: streaming ? ++streamBytes : 0,
          };
        else if (type === 'StartStream') streaming = true;
        else if (type === 'GetPersistentData')
          responseData = {
            slotValue: '3df5e4c3-569c-4a52-9c24-f409e9c57eb1',
          };
        else if (type === 'GetOutputList') responseData = { outputs: [] };
        else if (type === 'GetSceneCollectionList')
          responseData = { currentSceneCollectionName: OBS_COLLECTION };
        else if (type === 'GetSceneList')
          responseData = {
            currentProgramSceneName: obsSceneName('waiting'),
            scenes: [{ sceneName: obsSceneName('waiting'), sceneUuid: 'waiting-uuid' }],
          };
        else if (type === 'GetInputList')
          responseData = {
            inputs: [
              { inputName: '游戏画面', inputKind: 'game_capture', inputUuid: 'capture-uuid' },
            ],
          };
        else if (type === 'GetInputSettings')
          responseData = {
            inputSettings: {
              capture_audio: captureAudio,
              capture_mode: 'window',
              window: 'Counter-Strike 2:SDL_app:cs2.exe',
            },
          };
        else if (type === 'GetInputPropertiesListPropertyItems')
          responseData = {
            propertyItems: [{ itemValue: 'Counter-Strike 2:SDL_app:cs2.exe', itemEnabled: true }],
          };
        else if (type === 'GetSourceActive')
          responseData = { videoShowing: item()?.sceneItemEnabled === true };
        else if (type === 'GetSceneItemList')
          responseData = {
            sceneItems:
              data.sceneName === obsSceneName('gameplay')
                ? [{ sourceName: '游戏画面', sceneItemEnabled: true, sceneItemId: 7 }]
                : items,
          };
        else if (type === 'GetSceneItemTransform')
          responseData = {
            sceneItemTransform:
              data.sceneName === obsSceneName('gameplay')
                ? { sourceWidth: 1920, sourceHeight: 1080 }
                : geometry,
          };
        else if (type === 'CreateSceneItem') {
          items.push({
            sceneItemId: 17,
            sourceName: '游戏画面',
            sourceUuid: 'capture-uuid',
            sceneItemEnabled:
              data.sceneItemEnabled === undefined ? true : data.sceneItemEnabled === true,
          });
          responseData = { sceneItemId: 17 };
        } else if (type === 'SetSceneItemTransform') {
          const transform = data.sceneItemTransform as Record<string, unknown>;
          geometry = { ...geometry, ...transform };
          // OBS applies supplied dimensions through scale; omitted fields retain their values.
          if (typeof transform.width === 'number') geometry.scaleX = transform.width / 1920;
          if (typeof transform.height === 'number') geometry.scaleY = transform.height / 1080;
          geometry.width = 1920 * Math.abs(Number(geometry.scaleX));
          geometry.height = 1080 * Math.abs(Number(geometry.scaleY));
          if (scenario === 'cancel') valid = false;
        } else if (type === 'SetSceneItemEnabled') {
          const target = items.find(({ sceneItemId }) => sceneItemId === data.sceneItemId);
          if (target) target.sceneItemEnabled = data.sceneItemEnabled === true;
          if (scenario === 'starting')
            notify(
              'StreamStateChanged',
              { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' },
              64,
            );
          if (scenario === 'takeover')
            notify(
              'CurrentProgramSceneChanged',
              { sceneName: '用户场景', sceneUuid: 'personal' },
              4,
            );
          if (scenario === 'starting' || scenario === 'takeover')
            await new Promise((resolve) => setTimeout(resolve, 50));
        } else if (type === 'RemoveSceneItem') {
          const index = items.findIndex(({ sceneItemId }) => sceneItemId === data.sceneItemId);
          if (index !== -1) items.splice(index, 1);
          if (cancelOnCleanup) allowOutput = false;
        }
        if (
          ['CreateSceneItem', 'SetSceneItemTransform', 'SetSceneItemEnabled'].includes(type) &&
          item()?.sceneItemEnabled &&
          Number(geometry.width) > 0 &&
          Number(geometry.height) > 0
        )
          visibleWrites.push(type);
        socket.send(
          JSON.stringify({
            op: 7,
            d: {
              requestType: type,
              requestId: request.d.requestId,
              requestStatus: { result: true, code: 100 },
              responseData,
            },
          }),
        );
      })().catch(() => undefined);
    });
  });
  await obsServer.listen({ host: '127.0.0.1', port: 0 });
  const address = obsServer.server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const config = new ObsConfigStore(join(dir, 'obs.json'));
  await config.save({ host: '127.0.0.1', port: address.port, password: '', executablePath: null });
  const endpoint = `ws://127.0.0.1:${address.port}`;
  await writeFile(
    join(dir, 'obs.json.collection.json'),
    JSON.stringify({
      [endpoint]: {
        endpoint,
        roles: {
          [obsSceneName('waiting')]: { uuid: 'waiting-uuid', kind: 'scene' },
          [obsSceneName('gameplay')]: { uuid: 'gameplay-uuid', kind: 'scene' },
          游戏画面: { uuid: 'capture-uuid', kind: 'game_capture' },
        },
      },
    }),
  );
  const adapter = new ObsAdapter(
    config,
    origin,
    undefined,
    undefined,
    undefined,
    new ObsCaptureWarmup(),
  );
  const app = Fastify();
  registerObsRoutes(app, {
    adapter,
    configStore: config,
    originPolicy: { mode: 'loopback', bindHost: '127.0.0.1', allowedOrigins: [] },
    activeScene: () => 'waiting',
    preparationValid: (revision) => () => valid && revision === 'revision',
    outputStartValidity: () => () => allowOutput,
    readCaptureEvidence: async () =>
      diagnosticFailure
        ? ({
            collectionStatus: 'available',
            processes: [{ role: 'obs', pid: 42 }],
            roots: [
              {
                logs: [
                  {
                    processAssociation: 'time_correlated',
                    processPid: 42,
                    timestampStatus: 'ordered',
                    latestCaptureEvent: {
                      occurredAt: new Date().toISOString(),
                      outcome: 'failure',
                      source: 'mizar_capture',
                      reason: 'capture_failure',
                      code: null,
                    },
                  },
                ],
              },
            ],
          } as unknown as ObsNativeEvidence)
        : ({ collectionStatus: 'unsupported' } as ObsNativeEvidence),
  });
  cleanups.push(async () => {
    await app.close();
    await adapter.close();
    await obsServer.close();
    await rm(dir, { recursive: true, force: true });
  });
  const post = (path: string, payload: object) =>
    app.inject({ method: 'POST', url: `/operator/obs/${path}`, headers: { origin }, payload });
  return {
    app,
    adapter,
    config,
    cancelWarmup: () => adapter.pauseAutomatic(),
    cancelStartOnCleanup: () => {
      cancelOnCleanup = true;
    },
    outputStatus: () => adapter.outputStatus(),
    enableCaptureAudio: () => {
      captureAudio = true;
    },
    stopObs: () => obsServer.close(),
    post,
    calls,
    visibleWrites,
    geometry: () => geometry,
    item: () => item() ?? null,
    items,
    setStreamStatusUnavailable: (unavailable: boolean) => {
      streamStatusUnavailable = unavailable;
    },
    setFailure: () => {
      diagnosticFailure = true;
    },
  };
}

it('keeps disconnected output observations stable across failed connection attempts', async () => {
  const r = await rig();
  await r.stopObs();
  const outputs = new ObsOutputController(r.config, () => {});
  try {
    await expect(outputs.read()).rejects.toThrow();
    const epoch = outputs.configurationEpoch;
    await expect(outputs.read()).rejects.toThrow();
    expect(outputs.configurationEpoch).toBe(epoch);
    expect(outputs.snapshot().stream.active).toBeNull();
  } finally {
    await outputs.close();
  }
});

it('reports an unreadable OBS status before start as safe to retry', async () => {
  const r = await rig();
  const outputs = new ObsOutputController(r.config, () => {});
  try {
    const before = (await outputs.read()).stream;
    r.setStreamStatusUnavailable(true);
    await expect(
      outputs.command({ output: 'stream', action: 'start', expectedRevision: before.revision }),
    ).rejects.toMatchObject({ code: 'obs_output_unavailable' });
    expect(r.calls).not.toContain('StartStream');

    r.setStreamStatusUnavailable(false);
    const recovered = (await outputs.read()).stream;
    await outputs.command({
      output: 'stream',
      action: 'start',
      expectedRevision: recovered.revision,
    });
    expect(r.calls.filter((type) => type === 'StartStream')).toHaveLength(1);
  } finally {
    await outputs.close();
  }
});

it('uses actual HTTP routes and OBS WebSocket for disabled → zero → enabled → capture → cleanup', async () => {
  const r = await rig();
  const begin = await r.post('capture-warmup', {
    expectedRevision: 'revision',
    preparationId: prep,
  });
  expect(begin.statusCode).toBe(200);
  const { transactionId, startedAt } = begin.json();
  expect(r.visibleWrites).toEqual([]);
  expect(r.item()?.sceneItemEnabled).toBe(true);
  expect(r.geometry()).toMatchObject({ scaleX: 0, scaleY: 0, width: 0, height: 0 });
  expect(r.calls.indexOf('CreateSceneItem')).toBeLessThan(r.calls.indexOf('SetSceneItemTransform'));
  expect(r.calls.indexOf('SetSceneItemTransform')).toBeLessThan(
    r.calls.indexOf('SetSceneItemEnabled'),
  );
  const payload = { expectedRevision: 'revision', transactionId, since: startedAt };
  expect((await r.post('capture-initialization', payload)).json()).toMatchObject({
    state: 'initialized',
    captureDiagnostic: { state: 'unknown' },
  });
  r.setFailure();
  expect((await r.post('capture-initialization', payload)).json()).toMatchObject({
    state: 'failed',
    reason: 'hook_failed',
  });
  expect((await r.post('capture-warmup-release', { transactionId })).statusCode).toBe(200);
  expect(r.item()).toBeNull();
  expect((await r.post('capture-warmup-release', { transactionId })).statusCode).toBe(200);
  expect(r.calls.filter((type) => type === 'RemoveSceneItem')).toHaveLength(1);
});

it('rejects an audible game source before creating a temporary capture item', async () => {
  const r = await rig();
  r.enableCaptureAudio();
  const result = await r.post('capture-warmup', {
    expectedRevision: 'revision',
    preparationId: prep,
  });
  expect(result.statusCode).toBe(409);
  expect(result.json()).toMatchObject({ error: 'capture_audio_enabled' });
  expect(r.calls).not.toContain('CreateSceneItem');
});

it.each(['release', 'stream'] as const)(
  'recovers orphaned Waiting capture items after restart before %s',
  async (action) => {
    const r = await rig();
    r.items.push(
      {
        sceneItemId: 11,
        sourceName: '游戏画面',
        sourceUuid: 'capture-uuid',
        sceneItemEnabled: true,
      },
      {
        sceneItemId: 12,
        sourceName: '游戏画面',
        sourceUuid: 'capture-uuid',
        sceneItemEnabled: false,
      },
      { sceneItemId: 13, sourceName: '其他来源', sourceUuid: 'personal', sceneItemEnabled: true },
    );
    const before = await r.outputStatus();
    expect(before.preparation).toBe('cleanup_pending');
    const result =
      action === 'release'
        ? await r.post('capture-warmup-release', { transactionId: prep })
        : await r.post('output', {
            output: 'stream',
            action: 'start',
            expectedRevision: before.stream.revision,
          });
    expect(result.statusCode, result.body).toBe(200);
    expect(r.items.map(({ sceneItemId }) => sceneItemId)).toEqual([13]);
    expect(r.calls.filter((call) => call === 'RemoveSceneItem')).toHaveLength(2);
    if (action === 'stream')
      expect(r.calls.lastIndexOf('RemoveSceneItem')).toBeLessThan(r.calls.indexOf('StartStream'));
  },
);

it.each([false, true])(
  'resolves pending capture before starting stream (cancelled: %s)',
  async (cancelled) => {
    const r = await rig();
    expect(
      (await r.post('capture-warmup', { expectedRevision: 'revision', preparationId: prep }))
        .statusCode,
    ).toBe(200);
    r.cancelWarmup();
    if (cancelled) r.cancelStartOnCleanup();
    const before = await r.outputStatus();
    expect(before.preparation).toBe('cleanup_pending');
    const response = await r.post('output', {
      output: 'stream',
      action: 'start',
      expectedRevision: before.stream.revision,
    });
    expect(response.statusCode, response.body).toBe(cancelled ? 409 : 200);
    expect(r.calls.filter((call) => call === 'StartStream')).toHaveLength(cancelled ? 0 : 1);
    if (!cancelled)
      expect(r.calls.indexOf('RemoveSceneItem')).toBeLessThan(r.calls.indexOf('StartStream'));
  },
);

it.each(['starting', 'takeover'] as const)(
  'leaves a recoverable Waiting item when %s invalidates the lease',
  async (scenario) => {
    const r = await rig(scenario);
    const result = await r.post('capture-warmup', {
      expectedRevision: 'revision',
      preparationId: prep,
    });
    expect(result.statusCode).toBe(409);
    expect(r.calls).not.toContain('RemoveSceneItem');
    expect(r.item()?.sceneItemId).toBe(17);
    expect((await r.outputStatus()).preparation).toBe('cleanup_pending');
  },
);

it('cleans its disabled item when the preparation revision changes mid-transform', async () => {
  const r = await rig('cancel');
  const result = await r.post('capture-warmup', {
    expectedRevision: 'revision',
    preparationId: prep,
  });
  expect(result.statusCode).toBe(409);
  expect(r.calls).not.toContain('SetSceneItemEnabled');
  expect(r.item()).toBeNull();
});

it('finishes preparation after HTTP disconnect and joins retries to the same task', async () => {
  const r = await rig();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ensure = vi.spyOn(r.adapter, 'prepare').mockImplementation(async (_scene, valid) => {
    await gate;
    expect(valid?.()).toBe(true);
    return [];
  });
  const address = await r.app.listen({ host: '127.0.0.1', port: 0 });
  const payload = { expectedRevision: 'revision', preparationId: prep };
  const first = request(address + '/operator/obs/ensure', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
  });
  first.on('error', () => {});
  first.end(JSON.stringify(payload));
  const status = async () => (await r.app.inject('/local/v1/obs')).json().preparationTask;
  try {
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledOnce());
    const disconnected = new Promise<void>((resolve) => first.once('close', resolve));
    first.destroy();
    await disconnected;
    expect(await status()).toEqual({ action: 'ensure', running: true, result: null });
    const retry = r.post('repair', payload).then((response) => response);
    expect((await r.post('reset', payload)).statusCode).toBe(409);
    release();
    expect((await retry).json()).toMatchObject({ ok: true, ready: true });
    expect(ensure).toHaveBeenCalledOnce();
    expect(await status()).toEqual({
      action: 'ensure',
      running: false,
      result: { ok: true, ready: true, findings: [] },
    });
  } finally {
    release();
  }
});
