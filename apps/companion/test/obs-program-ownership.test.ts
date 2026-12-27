import { afterEach, expect, it, vi } from 'vitest';
vi.mock('obs-websocket-js', async () => await import('obs-websocket-js/json'));
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProgramProjection } from '@mizar/core/projection';
import type { ProgramSceneId } from '@mizar/protocol/program-scenes';
import { MusicDirector } from '../src/music/director.js';
import { ManagedObsResources } from '../src/obs/managed-resources.js';
import { ObsConfigStore } from '../src/obs/config.js';
import { ObsAdapter } from '../src/obs/adapter.js';
import { GameAudioController } from '../src/obs/audio-policy-controller.js';
import { ObsAudioRouting } from '../src/obs/audio-routing.js';
import { ObsVideoTransaction } from '../src/obs/video-transaction.js';
import { ObsMusicProvider } from '../src/obs/music-device.js';
import { OBS_COLLECTION, obsDesiredScenes } from '../src/obs/desired-state.js';
import { MusicStore } from '../src/music/store.js';
import { ProgramSceneController } from '../src/program-scenes/controller.js';
import { ProgramDirector } from '../src/program-scenes/director.js';
import { createProduction, type ProductionDependencies } from '../src/program-scenes/production.js';
import { repairObsConfiguration, type ObsRpc } from '../src/obs/reconcile.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function rig() {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-program-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'obs.json');
  const scenes = new Map([['个人', ['personal-default', 'personal-program']]]);
  const state = {
    version: '33.0.1' as string | undefined,
    versionReadFailed: false,
    video: {
      baseWidth: 1280,
      baseHeight: 720,
      outputWidth: 1280,
      outputHeight: 720,
      fpsNumerator: 30,
      fpsDenominator: 1,
    },
    collection: '个人',
    scene: 'personal-program',
    output: false,
    volume: 1,
    mute: false,
    failVirtualCamStatus: false,
    failNextSceneItemRead: false,
    marker: undefined as unknown,
    inputListReads: 0,
    inputs: [] as { inputUuid: string; inputName: string; inputKind: string }[],
    sceneItems: new Map<
      string,
      {
        sceneItemId: number;
        sourceUuid: string;
        sourceName: string;
        sceneItemEnabled: boolean;
        sceneItemTransform?: unknown;
      }[]
    >(),
    inputSettings: new Map<string, Record<string, unknown>>(),
    calls: [] as string[],
    nextSceneOnScreenshot: undefined as string | undefined,
  };
  const writes: string[] = [];
  let collectionGeneration = 0;
  let notify: (type: string, data: object) => void = () => {};
  const rpc: ObsRpc = {
    observationContext: () => ({ connectionId: '1', collectionGeneration, inputGeneration: 0 }),
    call: async (type, data) => {
      state.calls.push(type);
      if (/^(Set|Create|Start|Stop)/.test(type)) writes.push(type);
      if (type === 'GetVersion') {
        if (state.versionReadFailed) throw new Error('version unavailable');
        return { obsVersion: state.version };
      }
      if (type === 'GetInputVolume') return { inputVolumeMul: state.volume };
      if (type === 'GetInputMute') return { inputMuted: state.mute };
      if (type === 'SetInputVolume') {
        state.volume = Number(data?.inputVolumeMul);
        notify('InputVolumeChanged', { inputUuid: data?.inputUuid, inputVolumeMul: state.volume });
      }
      if (type === 'SetInputMute') {
        state.mute = data?.inputMuted === true;
        notify('InputMuteStateChanged', { inputUuid: data?.inputUuid, inputMuted: state.mute });
      }
      if (type === 'GetVideoSettings') return { ...state.video };
      if (type === 'GetProfileList') return { currentProfileName: '个人' };
      if (type === 'SetVideoSettings') Object.assign(state.video, data);
      if (type === 'GetVirtualCamStatus' && state.failVirtualCamStatus)
        throw new Error('virtualcam status unavailable');
      if (
        [
          'GetStreamStatus',
          'GetRecordStatus',
          'GetReplayBufferStatus',
          'GetVirtualCamStatus',
        ].includes(type)
      )
        return { outputActive: state.output };
      if (type === 'GetOutputList')
        return {
          outputs: [
            {
              outputName: '直播',
              outputActive: state.output,
              outputFlags: { OBS_OUTPUT_VIDEO: true },
            },
          ],
        };
      if (type === 'GetSceneCollectionList')
        return {
          currentSceneCollectionName: state.collection,
          sceneCollections: [...scenes.keys()],
        };
      if (type === 'GetCurrentProgramScene')
        return { currentProgramSceneUuid: state.scene, currentProgramSceneName: state.scene };
      if (type === 'GetSceneList')
        return {
          scenes: scenes
            .get(state.collection)!
            .map((sceneUuid) => ({ sceneUuid, sceneName: sceneUuid })),
        };
      if (type === 'CreateScene') {
        const name = String(data?.sceneName);
        scenes.get(state.collection)!.push(name);
        return { sceneUuid: name };
      }
      if (type === 'GetSceneTransitionList')
        return { transitions: [{ transitionKind: 'cut_transition', transitionName: 'Cut' }] };
      if (type === 'CreateInput' || type === 'CreateSceneItem') {
        const name = String(data?.inputName ?? data?.sourceName ?? data?.sourceUuid);
        if (type === 'CreateInput') {
          state.inputs.push({
            inputName: name,
            inputUuid: name,
            inputKind: String(data?.inputKind),
          });
          state.inputSettings.set(name, data?.inputSettings as Record<string, unknown>);
        }
        const scene = String(data?.sceneUuid ?? data?.sceneName);
        const items = state.sceneItems.get(scene) ?? [];
        const sceneItemId = items.length + 1;
        items.push({
          sceneItemId,
          sourceUuid: name,
          sourceName: name,
          sceneItemEnabled: data?.sceneItemEnabled === true,
        });
        state.sceneItems.set(scene, items);
        return { sceneItemId, inputUuid: name };
      }
      if (type === 'GetInputList') {
        state.inputListReads++;
        return { inputs: state.inputs };
      }
      if (type === 'GetSceneItemList') {
        if (state.failNextSceneItemRead) {
          state.failNextSceneItemRead = false;
          throw new Error('scene items temporarily unavailable');
        }
        const sceneName = String(data?.sceneName ?? data?.sceneUuid ?? '');
        return { sceneItems: state.sceneItems.get(sceneName) ?? [] };
      }
      if (type === 'GetSceneItemTransform' || type === 'SetSceneItemTransform') {
        const scene = String(data?.sceneUuid ?? data?.sceneName);
        const item = state.sceneItems
          .get(scene)
          ?.find((item) => item.sceneItemId === data?.sceneItemId);
        if (item && type === 'SetSceneItemTransform')
          item.sceneItemTransform = data?.sceneItemTransform;
        return { sceneItemTransform: item?.sceneItemTransform };
      }
      if (type === 'SetSceneItemEnabled') {
        const sceneName = String(data?.sceneName ?? data?.sceneUuid ?? '');
        const sceneItemId = Number(data?.sceneItemId);
        const sceneItemEnabled = Boolean(data?.sceneItemEnabled);
        const found = state.sceneItems.get(sceneName)?.find((i) => i.sceneItemId === sceneItemId);
        if (found) found.sceneItemEnabled = sceneItemEnabled;
        notify('SceneItemEnableStateChanged', { sceneName, sceneItemId, sceneItemEnabled });
      }
      if (type === 'GetPersistentData') return { slotValue: state.marker };
      if (type === 'SetPersistentData') state.marker = data!.slotValue;
      if (type === 'CreateSceneCollection' || type === 'SetCurrentSceneCollection') {
        notify('CurrentSceneCollectionChanging', { sceneCollectionName: state.collection });
        state.collection = String(data!.sceneCollectionName);
        if (type === 'CreateSceneCollection') scenes.set(state.collection, ['managed-bootstrap']);
        state.scene = scenes.get(state.collection)![0]!;
        notify('CurrentProgramSceneChanged', { sceneUuid: state.scene, sceneName: state.scene });
        notify('CurrentSceneCollectionChanged', { sceneCollectionName: state.collection });
      }
      if (type === 'SetCurrentProgramScene') {
        state.scene = String(data!.sceneUuid);
        notify('CurrentProgramSceneChanged', { sceneUuid: state.scene, sceneName: state.scene });
      }
      if (type === 'GetSpecialInputs') return {};
      if (type === 'GetSourceFilterList') return { filters: [] };
      if (type === 'RemoveScene') {
        const list = scenes.get(state.collection) ?? [];
        scenes.set(
          state.collection,
          list.filter((uuid) => uuid !== data?.sceneUuid),
        );
      }
      if (type === 'RemoveSceneItem') {
        const sceneUuid = String(data?.sceneUuid);
        state.sceneItems.set(
          sceneUuid,
          (state.sceneItems.get(sceneUuid) ?? []).filter(
            (item) => item.sceneItemId !== data?.sceneItemId,
          ),
        );
      }
      if (type === 'RemoveInput')
        state.inputs = state.inputs.filter((input) => input.inputUuid !== data?.inputUuid);
      if (type === 'GetInputSettings') {
        return {
          inputSettings:
            state.inputSettings.get(String(data?.inputUuid ?? data?.inputName ?? '')) ?? {},
        };
      }
      if (type === 'GetSourceScreenshot') {
        if (state.nextSceneOnScreenshot) state.scene = state.nextSceneOnScreenshot;
        return { imageData: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' };
      }
      return {};
    },
  };
  const server = Fastify();
  await server.register(websocket);
  const sockets = new Set<{ send(data: string): void }>();
  notify = (eventType, eventData) => {
    if (/^CurrentSceneCollectionChang/.test(eventType)) collectionGeneration++;
    for (const socket of sockets)
      socket.send(JSON.stringify({ op: 5, d: { eventType, eventData, eventIntent: 1023 } }));
  };
  server.get('/', { websocket: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.6.3', rpcVersion: 1 } }));
    socket.on('message', async (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.op === 1) socket.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
      if (message.op === 6) {
        let responseData = {};
        let requestStatus = { result: true, code: 100 };
        try {
          responseData = await rpc.call(message.d.requestType, message.d.requestData);
        } catch {
          requestStatus = { result: false, code: 600 };
        }
        socket.send(
          JSON.stringify({
            op: 7,
            d: {
              requestType: message.d.requestType,
              requestId: message.d.requestId,
              requestStatus,
              responseData,
            },
          }),
        );
      }
    });
  });
  const endpoint = (await server.listen({ port: 0, host: '127.0.0.1' })).replace('http:', 'ws:');
  cleanups.push(() => server.close());
  const store = new ObsConfigStore(path);
  await store.save({
    executablePath: null,
    host: '127.0.0.1',
    port: Number(new URL(endpoint).port),
    password: '',
  });
  const bind = (call = rpc.call) =>
    new ManagedObsResources(path + '.collection.json').bind(
      { ...rpc, call },
      endpoint,
      'http://127.0.0.1:3000',
    );
  return { path, state, scenes, writes, bind, store, notify, server, rpc };
}

it('confirms an output already started on the observed connection without a second start', async () => {
  const f = await rig();
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  const before = await adapter.outputStatus();
  expect(before.record.phase).toBe('idle');
  f.state.output = true;
  const after = await adapter.outputCommand({
    output: 'record',
    action: 'start',
    expectedRevision: before.record.revision,
  });
  expect(after.record).toMatchObject({
    phase: 'active',
    active: true,
    pending: null,
    ownedBySession: false,
  });
  expect(f.writes).toEqual([]);
});

it('reports unsupported or unknown OBS versions and blocks preparation before configuration writes', async () => {
  const f = await rig();
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  for (const [version, code] of [
    ['30.2.3', 'obs_version_unsupported'],
    ['31.1.0', 'obs_version_unsupported'],
    [undefined, 'obs_version_unknown'],
  ] as const) {
    f.state.version = version;
    f.store.connection.reset();
    expect(await adapter.check()).toEqual([{ code, message: expect.any(String) }]);
    await expect(adapter.videoPreflight(() => true)).rejects.toMatchObject({ code });
    await expect(adapter.prepareVideo(() => true)).rejects.toMatchObject({ code });
    await expect(
      adapter.prepare(
        () => 'waiting',
        () => true,
      ),
    ).rejects.toMatchObject({ code });
  }
  f.state.versionReadFailed = true;
  f.store.connection.reset();
  await expect(adapter.check()).rejects.toMatchObject({ code: 600 });
  await expect(
    adapter.prepare(
      () => 'waiting',
      () => true,
    ),
  ).rejects.toMatchObject({ code: 600 });
  expect(f.writes).toEqual([]);
  expect(f.state.collection).toBe('个人');
  expect(await f.store.managedResources.hasPendingReturn()).toBe(false);
});

it('finishes one idle preparation after leaving the personal collection', async () => {
  const f = await rig();
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  await adapter.prepare(
    () => 'waiting',
    () => true,
  );
  expect(f.state.collection).toBe(OBS_COLLECTION);
  expect(f.scenes.get(OBS_COLLECTION)).toContain('赛前等待');
  expect(f.writes.filter((type) => type === 'CreateSceneCollection')).toHaveLength(1);
  expect(f.writes.filter((type) => type.startsWith('Stop'))).toEqual([]);
  expect(f.scenes.get('个人')).toEqual(['personal-default', 'personal-program']);
});

it('reuses the visual input inventory for preparation observations', async () => {
  const f = await rig();
  const managed = await f.bind();
  await managed.prepareManagedCollection!(true, managed);
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  await adapter.outputStatus(false);
  const before = f.state.inputListReads;
  f.writes.length = 0;
  expect(await adapter.check()).toContainEqual({
    code: 'scene_missing',
    scene: expect.any(String),
    message: expect.any(String),
  });
  expect(f.state.inputListReads - before).toBeLessThanOrEqual(4);
  expect(f.writes).toEqual([]);
});

it('rechecks after an OBS upgrade, prepares video on the supported major, and permits old-version recovery', async () => {
  const f = await rig();
  const adapter = new ObsAdapter(
    f.store,
    'http://127.0.0.1:3000',
    undefined,
    undefined,
    new ObsVideoTransaction(f.path + '.video.json'),
  );
  cleanups.push(() => adapter.close());
  f.state.version = '30.2.3';
  expect(await adapter.check()).toContainEqual({
    code: 'obs_version_unsupported',
    message: expect.stringContaining('OBS 32'),
  });
  f.state.version = '35.2.2';
  expect(await adapter.check()).toContainEqual({
    code: 'obs_version_unsupported',
    message: expect.any(String),
  });
  f.store.connection.reset();
  expect(await adapter.check()).toEqual([
    { code: 'collection_missing', message: expect.any(String) },
  ]);
  const before = { ...f.state.video };
  await adapter.videoPreflight(() => true);
  const id = await adapter.prepareVideo(() => true);
  expect(id).toEqual(expect.any(String));
  expect(f.state.video).toEqual({
    baseWidth: 1920,
    baseHeight: 1080,
    outputWidth: 1920,
    outputHeight: 1080,
    fpsNumerator: 60,
    fpsDenominator: 1,
  });
  f.state.version = '30.2.3';
  await adapter.restoreVideo(id!);
  expect(f.state.video).toEqual(before);
});

it('keeps the original program across preparation retries and restores it after restart through OBS events', async () => {
  const f = await rig();
  const managed = await f.bind();
  await managed.prepareManagedCollection!(true, managed);
  expect(f.state.collection).toBe(OBS_COLLECTION);
  const retry = await f.bind();
  await retry.prepareManagedCollection!(true, retry);
  expect(
    (
      Object.values(
        JSON.parse(await readFile(f.path + '.collection.v2.json', 'utf8')).entries,
      )[0] as {
        returnTo: unknown;
      }
    ).returnTo,
  ).toEqual({
    collection: '个人',
    sceneUuid: 'personal-program',
  });
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  f.state.version = '30.2.3';
  const events: string[] = [];
  adapter.onProgramChanged((kind) => events.push(kind));
  await adapter.outputStatus();
  expect(adapter.collectionState).toBe('managed');
  events.length = 0;
  await adapter.restoreProgram();
  expect(f.state.collection).toBe('个人');
  expect(f.state.scene).toBe('personal-program');
  // Changing carries the OLD collection; this must not be mistaken for outside control.
  expect(events).toEqual([]);
  expect(adapter.collectionState).toBe('external');
  expect(await f.store.managedResources.hasPendingReturn()).toBe(false);
});

it.each(['CreateSceneCollection', 'SetCurrentSceneCollection'])(
  'persists the original collection and program before %s, so loss of that reply is recoverable',
  async (request) => {
    const f = await rig();
    const path = f.path + '.collection.v2.json';
    const creating = request === 'CreateSceneCollection';
    if (!creating) {
      const existing = await f.bind();
      await existing.prepareManagedCollection!(true, existing);
      await existing.restoreManagedCollection!();
    }
    let disconnected = false;
    const managed = await f.bind(async (type, data) => {
      if (disconnected) throw new Error('OBS connection lost');
      if (type !== request) return f.rpc.call(type, data);
      const [entry] = Object.values(JSON.parse(await readFile(path, 'utf8')).entries) as {
        returnTo?: unknown;
        roles?: Record<string, unknown>;
      }[];
      expect(entry!.returnTo).toEqual({ collection: '个人', sceneUuid: 'personal-program' });
      expect(entry).not.toHaveProperty('roles');
      await f.rpc.call(type, data);
      disconnected = true;
      throw new Error('OBS connection lost');
    });
    await expect(managed.prepareManagedCollection!(true, managed)).rejects.toThrow();
    expect(f.state.collection).toBe(OBS_COLLECTION);
    expect(await f.store.managedResources.hasPendingReturn()).toBe(true);

    const restarted = await f.bind();
    await expect(restarted.observeManagedResources!()).resolves.toBe(true);
    await restarted.restoreManagedCollection!();
    expect(f.state.collection).toBe('个人');
    expect(f.state.scene).toBe('personal-program');
    expect(await f.store.managedResources.hasPendingReturn()).toBe(false);
  },
);

it.each([false, true])(
  'preserves exit recovery without reversing an uncertain collection write (applied: %s)',
  async (rollback) => {
    const f = await rig();
    const initial = await f.bind();
    await initial.prepareManagedCollection!(true, initial);
    await initial.restoreManagedCollection!();
    const managed = await f.bind(async (type, data) => {
      if (type !== 'SetCurrentSceneCollection' || data?.sceneCollectionName !== OBS_COLLECTION)
        return f.rpc.call(type, data);
      if (rollback) await f.rpc.call(type, data);
      throw new Error('OBS switch failed');
    });
    await expect(managed.prepareManagedCollection!(true, managed)).rejects.toThrow(
      'OBS switch failed',
    );
    expect(f.state.collection).toBe(rollback ? OBS_COLLECTION : '个人');
    expect(await f.store.managedResources.hasPendingReturn()).toBe(true);
    expect(f.writes.filter((type) => type === 'SetCurrentSceneCollection')).toHaveLength(
      1 + Number(rollback),
    );
  },
);

it('adopts a dedicated collection and restores the legacy normal mix after restart without returnTo', async () => {
  const f = await rig();
  seedManagedScenes(f);
  f.state.collection = OBS_COLLECTION;
  f.state.output = true;
  f.state.scene = '比赛中';
  const endpoint = `ws://127.0.0.1:${(await f.store.read()).port}`;
  const binding = {
    inputUuid: 'game',
    inputKind: 'wasapi_process_output_capture',
    endpoint,
    collection: OBS_COLLECTION,
  };
  f.state.inputs = [
    { inputName: '游戏声音', inputKind: binding.inputKind, inputUuid: binding.inputUuid },
  ];
  const managed = await f.bind();
  await managed.prepareManagedCollection!(false, managed);
  expect(await f.store.managedResources.hasPendingReturn()).toBe(false);
  const routing = new ObsAudioRouting(f.path + '.audio-routing.json');
  const initial = await routing.preferences();
  await routing.save(initial, {
    ...initial,
    mode: 'independent',
    bindings: { ...initial.bindings, game: binding },
  });
  const path = f.path + '.game-audio.json';
  const applied = Math.fround(0.4);
  f.state.volume = applied;
  await writeFile(path, JSON.stringify({ mode: 'attenuate', db: 6 }));
  await writeFile(
    path + '.lease',
    JSON.stringify({
      operation: randomUUID(),
      binding,
      revision: initial.revision,
      epoch: 1,
      field: 'volume',
      before: 0.8,
      applied,
      phase: 'owned',
    }),
  );
  const gameAudio = new GameAudioController(routing, f.store, path);
  cleanups.push(() => {
    gameAudio.close();
    return f.store.connection.close();
  });
  await gameAudio.load();
  gameAudio.tick('gameplay');
  await vi.waitFor(() => expect(f.state.volume).toBeCloseTo(0.8));
  expect(JSON.parse(await readFile(path + '.lease', 'utf8')).applied).toBe(applied);
  await gameAudio.confirmStartup();
  await expect(readFile(path + '.lease', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(
    JSON.parse(await readFile(f.path + '.game-audio.v2.json', 'utf8')).normal.volume,
  ).toBeCloseTo(0.8);
  expect(f.state.mute).toBe(false);
});

it('preserves an unreadable legacy mix and allows explicit mixer controls', async () => {
  const f = await rig();
  seedManagedScenes(f);
  f.state.collection = OBS_COLLECTION;
  f.state.output = true;
  f.state.scene = '比赛中';
  const routing = new ObsAudioRouting(f.path + '.audio-routing.json');
  const initial = await routing.preferences();
  const binding = {
    inputUuid: 'game',
    inputKind: 'wasapi_process_output_capture',
    endpoint: `ws://127.0.0.1:${(await f.store.read()).port}`,
    collection: OBS_COLLECTION,
  };
  f.state.inputs = [
    { inputName: '游戏声音', inputKind: binding.inputKind, inputUuid: binding.inputUuid },
  ];
  await routing.save(initial, {
    ...initial,
    mode: 'independent',
    bindings: { ...initial.bindings, game: binding },
  });
  const path = f.path + '.game-audio.json';
  await writeFile(path, JSON.stringify({ mode: 'mute' }));
  await writeFile(path + '.lease', '{');
  const gameAudio = new GameAudioController(routing, f.store, path);
  cleanups.push(() => {
    gameAudio.close();
    return f.store.connection.close();
  });
  await gameAudio.load();
  expect(gameAudio.status()).toMatchObject({ ready: true, legacyMixUnverified: true });
  gameAudio.tick('gameplay');
  expect(f.writes).toEqual([]);
  await gameAudio.manual(() =>
    f.rpc.call('SetInputVolume', { inputUuid: 'game', inputVolumeMul: 0.65 }),
  );
  expect(f.state.volume).toBe(0.65);
  await gameAudio.configure({ mode: 'keep' }, gameAudio.status().revision);
  await gameAudio.confirmStartup();
  expect(await readFile(path + '.lease', 'utf8')).toBe('{');
  expect(f.writes).toEqual(['SetInputVolume']);
});

it('blocks scoped writes when OBS leaves the managed collection and supports idempotent restore', async () => {
  const f = await rig();
  const initial = await f.bind();
  await initial.prepareManagedCollection!(true, initial);
  const managed = await f.bind();

  const setScene = () => managed.call('SetCurrentProgramScene', { sceneUuid: 'managed-bootstrap' });
  await setScene();

  f.state.collection = '个人';
  f.state.scene = 'personal-program';
  f.writes.length = 0;
  await expect(setScene()).rejects.toThrow('无法确认');
  expect(f.writes).toEqual([]);

  // Restore clears returnTo; repeating restore is a no-op.
  await managed.restoreManagedCollection!();
  await managed.restoreManagedCollection!();
  expect(await f.store.managedResources.hasPendingReturn()).toBe(false);
});

it('does not read back or persist source settings after writes', async () => {
  const f = await rig();
  const initial = await f.bind();
  await initial.prepareManagedCollection!(true, initial);
  const mic = { uuid: 'mic-existing', kind: 'wasapi_input_capture' };
  seedManagedScenes(f);
  f.state.inputs = [{ inputName: '麦克风', inputUuid: mic.uuid, inputKind: mic.kind }];
  const original = await readFile(f.path + '.collection.v2.json', 'utf8');
  const managed = await f.bind();
  await managed.call('SetInputSettings', {
    inputUuid: mic.uuid,
    inputSettings: { device_id: 'abc' },
  });
  expect(f.state.calls).not.toContain('GetInputSettings');
  expect(await readFile(f.path + '.collection.v2.json', 'utf8')).toBe(original);
});

it('returns to the owned collection without overwriting the original, and retains blocked restoration', async () => {
  const f = await rig();
  const managed = await f.bind();
  await managed.prepareManagedCollection!(true, managed);
  f.state.collection = '个人';
  f.state.scene = 'personal-default';
  const reconnected = await f.bind();
  await expect(reconnected.prepareManagedCollection!(false, reconnected)).rejects.toThrow(
    '无法确认',
  );
  expect(f.state.collection).toBe('个人');
  await reconnected.prepareManagedCollection!(true, reconnected);
  expect(f.state.collection).toBe(OBS_COLLECTION);
  f.state.output = true;
  await expect(reconnected.restoreManagedCollection!()).rejects.toThrow();
  expect(await f.store.managedResources.hasPendingReturn()).toBe(true);
  expect(f.writes.some((type) => type.startsWith('Stop'))).toBe(false);
  f.state.output = false;
  await (
    await f.bind()
  ).restoreManagedCollection!();
  expect(f.state.scene).toBe('personal-program');
});

it.each([false, true])(
  'observes an external OBS collection while the director advances, then resumes the latest intent (manual: %s)',
  async (manual) => {
    const f = await rig();
    seedManagedScenes(f);
    f.state.collection = OBS_COLLECTION;
    f.state.scene = '图间';
    const diagnostics: string[] = [];
    const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000', (stage) =>
      diagnostics.push(stage),
    );
    cleanups.push(() => adapter.close());
    const real = JSON.parse(
      await readFile(
        new URL(
          '../../web/src/features/program/fixtures/generated/real-program-fixtures.generated.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ).fixtures['real-gameover'].snapshot as {
      cursor: ProgramProjection['cursor'];
      payload: ProgramProjection;
    };
    const previousMap = real.payload.series!.maps[0]!;
    const nextMap = {
      ...previousMap,
      mapOrder: previousMap.mapOrder + 1,
      mapName: 'de_nuke',
      status: 'current' as const,
      finalScore: null,
      winnerEntryId: null,
    };
    let program: ProgramProjection = {
      ...real.payload,
      cursor: real.cursor,
      status: { context: 'fresh', telemetry: 'fresh', identity: 'matched' },
      series: {
        ...real.payload.series!,
        status: 'live',
        bindingState: 'bound',
        currentMapOrder: nextMap.mapOrder,
        maps: [{ ...previousMap, status: 'completed', finalScore: { a: 13, b: 8 } }, nextMap],
      },
    };
    const projection = {
      getCurrent: () => ({
        program,
        operator: {
          runtime: { telemetryFreshness: 'fresh' },
          matchContext: { freshness: 'fresh', origin: 'rivalhub' },
          identity: { state: 'matched' },
        },
      }),
      getBpAssessment: () => ({ readiness: 'unavailable' }),
    };
    const bp = { get: () => ({ state: 'hidden' }), setPaused: () => {} };
    const takes: ProgramSceneId[] = [];
    let queuedTakeStarted = false;
    let releaseTake!: () => void;
    const pendingTake = new Promise<void>((resolve) => {
      releaseTake = resolve;
    });
    const managed = () => adapter.collectionState === 'managed';
    const controller = new ProgramSceneController(
      projection as never,
      bp as never,
      async (id, options) => {
        if (id === 'intermap') {
          queuedTakeStarted = true;
          await pendingTake;
        }
        if (options.valid?.()) takes.push(id);
      },
      undefined,
      undefined,
      undefined,
      undefined,
      managed,
    );
    const director = new ProgramDirector(projection as never, controller, bp as never, () => true);
    controller.attachDirector(director);
    adapter.onProgramChanged((kind, scene) => controller.obsProgramChanged(kind, scene));
    const events: string[] = [];
    const store = new MusicStore(dirname(f.path), (stage) => events.push(stage));
    await store.load();
    await store.update((state) => {
      state.sources.bgm = 'bgm';
      state.sources.stinger = 'stinger';
    });
    const provider = new ObsMusicProvider(f.store, undefined, managed);
    let musicPhaseOverride: 'gameplay' | undefined;
    const music = new MusicDirector(store, provider, () => ({
      program,
      phase: musicPhaseOverride ?? controller.programPhase(),
      active: controller.get().observedActive ?? 'waiting',
      production: true,
    }));
    cleanups.push(() => music.close());
    f.state.inputs = [
      { inputName: '音乐', inputUuid: 'bgm', inputKind: 'ffmpeg_source' },
      { inputName: '一次性音乐', inputUuid: 'stinger', inputKind: 'ffmpeg_source' },
    ];
    await adapter.outputStatus(false);
    expect(managed()).toBe(true);
    await music.tick();
    const routing = new ObsAudioRouting(f.path + '.audio-routing.json');
    const initialRouting = await routing.preferences();
    await routing.save(initialRouting, {
      ...initialRouting,
      mode: 'independent',
      bindings: {
        ...initialRouting.bindings,
        game: {
          inputUuid: 'game',
          inputKind: 'wasapi_process_output_capture',
          endpoint: `ws://127.0.0.1:${(await f.store.read()).port}`,
          collection: OBS_COLLECTION,
        },
      },
    });
    const gameAudio = new GameAudioController(
      routing,
      f.store,
      f.path + '.game-audio.json',
      managed,
    );
    cleanups.push(async () => gameAudio.close());
    await gameAudio.load();
    await gameAudio.configure({ mode: 'mute' }, gameAudio.status().revision);
    if (manual) expect(controller.setManual(controller.get().revision)).toBe(true);
    else controller.obsProgramChanged('manual', 'waiting');
    await director.tick();
    expect(director.get()).toMatchObject({ phase: 'intermap', mode: 'manual' });
    const staleTake = manual
      ? undefined
      : controller.selectAutomatic('intermap', controller.get().revision, () => true);
    if (staleTake) await vi.waitFor(() => expect(queuedTakeStarted).toBe(true));
    musicPhaseOverride = 'gameplay';
    music.opening('opening:expired', {
      id: `${'a'.repeat(64)}.mp3`,
      name: '开场音乐',
      startMs: 0,
      endMs: null,
    });
    musicPhaseOverride = undefined;
    f.writes.length = 0;
    const callsBeforeSwitch = f.state.calls.length;
    f.notify('CurrentSceneCollectionChanging', { sceneCollectionName: OBS_COLLECTION });
    await vi.waitFor(() => expect(adapter.collectionState).toBe('switching'));
    gameAudio.tick('halftime');
    await gameAudio.manual(async () => {});
    releaseTake();
    if (staleTake) expect(await staleTake).toMatchObject({ ok: false, cancelled: true });
    await director.tick();
    await music.tick();
    f.state.collection = '个人';
    f.state.scene = 'personal-program';
    f.state.inputs = [];
    f.notify('CurrentSceneCollectionChanged', { sceneCollectionName: '个人' });
    await vi.waitFor(() => expect(adapter.collectionState).toBe('external'));
    f.state.output = true;
    f.notify('StreamStateChanged', {
      outputActive: true,
      outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED',
    });
    program = {
      ...program,
      cursor: { ...program.cursor, mapEpoch: program.cursor.mapEpoch + 1 },
      map: { ...program.map, name: nextMap.mapName, phase: 'live', roundNumber: 1 },
      round: { phase: 'live', winnerSide: 'unknown' },
    };
    const mediaReads = f.state.calls.filter((rpc) => rpc === 'GetMediaInputStatus').length;
    adapter.startRecovery();
    gameAudio.tick('halftime');
    await gameAudio.manual(async () => {});
    await expect(adapter.setBpCompactVisible(true)).rejects.toThrow();
    await controller.reconcileObs(() => true);
    await director.tick();
    await music.tick();
    await adapter.settleAutomatic();
    expect((await adapter.outputStatus(false)).stream.phase).toBe('active');
    expect(director.get()).toMatchObject({
      phase: 'gameplay',
      temporaryTakeover: false,
      readiness: 'waiting',
    });
    expect(music.get()).toMatchObject({ held: false, failure: null });
    expect(f.state.calls.filter((rpc) => rpc === 'GetMediaInputStatus')).toHaveLength(mediaReads);
    expect(f.writes).toEqual([]);
    expect(
      f.state.calls
        .slice(callsBeforeSwitch)
        .filter((rpc) => /^(Set|Create|Remove|Start|Stop|Trigger)/.test(rpc)),
    ).toEqual([]);
    expect(takes).toEqual([]);
    expect(events).not.toContain('music_operation_failed');
    expect(diagnostics).toEqual([]);
    if (manual) {
      await music.command('stop');
      expect(store.state.holdReason).toBe('stop');
    }

    const inputReads = f.state.inputListReads;
    f.notify('CurrentSceneCollectionChanging', { sceneCollectionName: '个人' });
    await vi.waitFor(() => expect(adapter.collectionState).toBe('switching'));
    f.state.collection = OBS_COLLECTION;
    f.state.scene = '赛前等待';
    f.state.inputs = [
      { inputName: '音乐', inputUuid: 'bgm', inputKind: 'ffmpeg_source' },
      { inputName: '一次性音乐', inputUuid: 'stinger', inputKind: 'ffmpeg_source' },
    ];
    f.notify('CurrentSceneCollectionChanged', { sceneCollectionName: OBS_COLLECTION });
    await vi.waitFor(() => expect(adapter.collectionState).toBe('managed'));
    expect(f.state.inputListReads).toBeGreaterThan(inputReads);
    expect(controller.get().observedActive).toBe('waiting');
    await director.tick();
    await music.tick();
    expect(takes).toEqual(manual ? [] : ['gameplay']);
    expect(music.get().held).toBe(manual);
    expect(store.state.consumed).not.toContain('opening:expired');
    expect(store.state.stinger).toBeNull();
    expect(f.state.calls.slice(callsBeforeSwitch)).not.toContain('TriggerMediaInputAction');
    if (manual) expect(store.state.holdReason).toBe('stop');
    expect(director.get().intent).toBe(manual ? 'manual' : 'auto');
    expect(f.writes).not.toContain('SetCurrentSceneCollection');
  },
);

it('notifies opening media only when the current matchup take starts in OBS', async () => {
  const projection = {
    getCurrent: () => ({
      operator: {
        runtime: { telemetryFreshness: 'fresh' },
        matchContext: { freshness: 'fresh', origin: 'fixture' },
        identity: { state: 'matched' },
      },
      program: { map: { name: 'de_dust2' }, match: { matchId: 'match' } },
    }),
    getBpAssessment: () => ({ readiness: 'unavailable' }),
  } as unknown as ConstructorParameters<typeof ProgramSceneController>[0];
  let eligible = true;
  let firstStarted: (() => void) | undefined;
  const opening = vi.fn();
  const controller = new ProgramSceneController(projection, {} as never, async (id, options) => {
    if (id !== 'matchup') return;
    if (!firstStarted) {
      firstStarted = options.onStarted;
      eligible = false;
      options.onStarted?.();
      return;
    }
    firstStarted();
    expect(opening).not.toHaveBeenCalled();
    expect(controller.get().active).toBe('waiting');
    options.onStarted?.();
  });
  controller.onMatchupStarted(opening);
  const cancelled = await controller.selectAutomatic(
    'matchup',
    controller.get().revision,
    () => eligible,
  );
  expect(cancelled.ok).toBe(false);
  expect(opening).not.toHaveBeenCalled();

  eligible = true;
  const taken = await controller.selectAutomatic(
    'matchup',
    controller.get().revision,
    () => eligible,
  );
  expect(taken.ok).toBe(true);
  expect(opening).toHaveBeenCalledExactlyOnceWith(controller.get().introRevision, 'de_dust2');
});

it('does not replace a deleted original scene by a same-name scene or discard the return record', async () => {
  const f = await rig();
  const managed = await f.bind();
  await managed.prepareManagedCollection!(true, managed);
  f.scenes.set('个人', ['replacement-uuid']);
  await expect((await f.bind()).restoreManagedCollection!()).rejects.toThrow('原节目场景已不存在');
  expect(await f.store.managedResources.hasPendingReturn()).toBe(true);
  expect(f.writes).not.toContain('SetCurrentProgramScene');
});

it('production finish restores the original program after one failed website release', async () => {
  const f = await rig();
  const managed = await f.bind();
  await managed.prepareManagedCollection!(true, managed);
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  let obsCurrent = true;
  const clearStats = vi.fn();
  const release = vi.fn(async () => {
    throw new Error('release_unavailable');
  });
  const production = createProduction({
    scenes: {
      get: () => ({ active: 'waiting', revision: 'scene' }),
      holdAutomatic: () => {},
      controlValid: () => () => obsCurrent,
      selectWaitingForExit: async () => ({ ok: true }),
      setResourceActivationPending: () => {},
    } as unknown as ProductionDependencies['scenes'],
    obs: adapter,
    camera: () => undefined,
    demo: () => undefined,
    observer: { endProduction: () => {} } as ProductionDependencies['observer'],
    binding: () => undefined,
    waitForBroadcast: async () => {},
    source: {
      release,
      clearStats,
    } as unknown as ProductionDependencies['source'],
    obsExit: { previousUnconfirmed: false, record: async () => {}, wait: async () => {} },
    warn: () => {},
    error: () => {},
  });
  cleanups.push(async () => {
    vi.useRealTimers();
  });
  const entered = await production.change({
    action: 'enter',
    expectedRevision: production.get().revision,
    preparationId: null,
  });
  expect(entered.ok).toBe(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const finish = {
    action: 'finish' as const,
    expectedRevision: production.get().revision,
    preparationId: null,
  };
  const [finished, repeated] = await Promise.all([
    production.change(finish),
    production.change(finish),
  ]);
  expect(finished.ok).toBe(true);
  expect(repeated).toEqual(finished);
  expect(production.get().mode).toBe('preparation');
  expect(release).toHaveBeenCalledTimes(1);
  expect(await production.change(finish)).toEqual({ ok: true, value: production.get() });
  expect(clearStats).toHaveBeenCalledTimes(1);
  expect(await production.waitForObsExit()).toBe('confirmed');
  expect(f.state.collection).toBe('个人');
  expect(f.state.scene).toBe('personal-program');
  obsCurrent = false;
  expect(production.get().obsExitState).toBe('confirmed');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(release).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
  expect(
    await production.change({
      action: 'enter',
      expectedRevision: production.get().revision,
      preparationId: null,
    }),
  ).toMatchObject({ ok: true });
  expect(await production.change(finish)).toMatchObject({
    ok: false,
    failure: 'productionConflict',
  });
  expect(production.get().mode).toBe('live');
});

function seedManagedScenes(f: Awaited<ReturnType<typeof rig>>) {
  const desired = obsDesiredScenes('http://127.0.0.1:3000');
  f.scenes.set(
    OBS_COLLECTION,
    desired.map((s) => s.sceneName),
  );
  f.state.scene = desired[0]!.sceneName;
  return desired;
}

it('syncs managed microphone across all scenes on OBS SceneItemEnableStateChanged without echo loops', async () => {
  const f = await rig();
  const managed = await f.bind();
  await managed.prepareManagedCollection!(true, managed);
  const micUuid = 'mic-uuid-live';
  const desired = seedManagedScenes(f);
  f.state.inputs = [{ inputUuid: micUuid, inputName: '麦克风', inputKind: 'wasapi_input_capture' }];
  for (const s of desired) {
    f.state.sceneItems.set(s.sceneName, [
      { sceneItemId: 6, sourceUuid: micUuid, sourceName: '麦克风', sceneItemEnabled: false },
    ]);
  }

  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  let configChanges = 0;
  adapter.onConfigurationChanged(() => {
    configChanges++;
  });
  await adapter.outputStatus(false);
  const beforeCheck = configChanges;
  await adapter.check();
  expect(configChanges).toBe(beforeCheck);
  f.writes.length = 0;

  f.state.sceneItems.get('比赛中')![0]!.sceneItemEnabled = true;
  f.notify('SceneItemEnableStateChanged', {
    sceneName: '比赛中',
    sceneItemId: 6,
    sceneItemEnabled: true,
  });

  await vi.waitFor(() => {
    for (const s of desired) {
      expect(f.state.sceneItems.get(s.sceneName)![0]!.sceneItemEnabled).toBe(true);
    }
  });
  expect(f.writes.filter((w) => w === 'SetSceneItemEnabled')).toHaveLength(desired.length - 1);
});

it('retries recovery after a transient scene item RPC failure and converges microphone state', async () => {
  const f = await rig();
  const managed = await f.bind();
  await managed.prepareManagedCollection!(true, managed);
  const mic = { uuid: 'mic-uuid-live', kind: 'wasapi_input_capture' };
  const desired = seedManagedScenes(f);
  f.state.inputs = [{ inputUuid: mic.uuid, inputName: '麦克风', inputKind: mic.kind }];
  for (const [index, scene] of desired.entries()) {
    f.state.sceneItems.set(scene.sceneName, [
      { sceneItemId: 6, sourceUuid: mic.uuid, sourceName: '麦克风', sceneItemEnabled: index === 0 },
    ]);
  }
  const enabled = () =>
    [...f.state.sceneItems.values()].filter(([mic]) => mic?.sceneItemEnabled).length;
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000');
  cleanups.push(() => adapter.close());
  await adapter.outputStatus(false);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    f.state.failNextSceneItemRead = true;
    adapter.startRecovery();
    await adapter.settleAutomatic();
    expect(f.state.failNextSceneItemRead).toBe(false);
    expect(enabled()).toBe(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(enabled()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await adapter.settleAutomatic();
    expect(enabled()).toBe(desired.length);
  } finally {
    adapter.pauseAutomatic();
    vi.useRealTimers();
  }
});

it('returns structured preview reasons, deduplicates preview diagnostics, and wakes browser recovery when output stops', async () => {
  const f = await rig();
  const managed = await f.bind();
  f.state.output = true;
  const desired = obsDesiredScenes('http://127.0.0.1:3000');
  f.state.output = false;
  await managed.prepareManagedCollection!(true, managed);
  seedManagedScenes(f);
  f.state.inputs = desired.map((s) => ({
    inputUuid: `uuid-${s.browserInput}`,
    inputName: s.browserInput,
    inputKind: 'browser_source',
  }));
  for (const s of desired) {
    f.state.inputSettings.set(`uuid-${s.browserInput}`, {
      url: s.browserUrl,
      width: 1920,
      height: 1080,
    });
    f.state.sceneItems.set(s.sceneName, [
      {
        sceneItemId: 1,
        sourceUuid: `uuid-${s.browserInput}`,
        sourceName: s.browserInput,
        sceneItemEnabled: true,
      },
    ]);
  }
  f.state.output = true;
  const diagnostics: string[] = [];
  const adapter = new ObsAdapter(f.store, 'http://127.0.0.1:3000', (stage) =>
    diagnostics.push(stage),
  );
  cleanups.push(() => adapter.close());
  // Browser recovery stays silent while output status is unknown, and never calls PressInputPropertiesButton.
  adapter.startRecovery(() => true);
  await new Promise((r) => setTimeout(r, 30));
  expect(f.state.calls).not.toContain('PressInputPropertiesButton');
  expect(diagnostics.filter((d) => d === 'obs_browser_recovery')).toEqual([]);
  await adapter.outputStatus(false);

  // Browser recovery stays silent while streaming and wakes when stream stops.
  f.state.calls.length = 0;
  adapter.startRecovery(() => true);
  await new Promise((r) => setTimeout(r, 50));
  expect(f.state.calls).not.toContain('PressInputPropertiesButton');
  expect(diagnostics.filter((d) => d === 'obs_browser_recovery')).toEqual([]);

  f.state.output = false;
  f.notify('StreamStateChanged', {
    outputActive: false,
    outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED',
  });
  f.notify('RecordStateChanged', {
    outputActive: false,
    outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED',
  });
  f.notify('ReplayBufferStateChanged', {
    outputActive: false,
    outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED',
  });
  f.notify('VirtualcamStateChanged', {
    outputActive: false,
    outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED',
  });
  await vi.waitFor(() => {
    expect(f.state.calls).toContain('PressInputPropertiesButton');
  });

  // Unknown extra output stays silent, then wakes browser recovery via refresh() readback with zero OBS events.
  f.state.failVirtualCamStatus = true;
  const readbackAdapter = new ObsAdapter(new ObsConfigStore(f.path), 'http://127.0.0.1:3000');
  cleanups.push(() => readbackAdapter.close());
  await readbackAdapter.outputStatus(false);
  f.state.calls.length = 0;
  readbackAdapter.startRecovery(() => true);
  await new Promise((r) => setTimeout(r, 30));
  expect(f.state.calls).not.toContain('PressInputPropertiesButton');
  f.state.failVirtualCamStatus = false;
  await readbackAdapter.outputStatus(false);
  await vi.waitFor(() => {
    expect(f.state.calls).toContain('PressInputPropertiesButton');
  });
  await readbackAdapter.close();

  // Preview reports structured reasons and deduplicates repeated failures.
  expect((await adapter.confidencePreview()).preview?.scene).toBe('赛前等待');
  f.state.nextSceneOnScreenshot = '比赛中';
  expect(await adapter.confidencePreview()).toEqual({ preview: null, reason: 'scene_changing' });
  await f.server.close();
  expect(await adapter.confidencePreview()).toEqual({ preview: null, reason: 'disconnected' });
  expect(await adapter.confidencePreview()).toEqual({ preview: null, reason: 'disconnected' });
  expect(diagnostics.filter((s) => s === 'obs_confidence_preview')).toHaveLength(1);
});

it('adopts existing dedicated collection, preserves extra scenes, conflicting custom sources, and filters', async () => {
  const f = await rig();
  const desired = obsDesiredScenes('http://127.0.0.1:17777');
  const gameplay = desired.find((s) => s.id === 'gameplay')!;
  f.scenes.set(OBS_COLLECTION, [desired[0]!.sceneName, gameplay.sceneName, '个人保留场景']);
  f.state.collection = OBS_COLLECTION;
  f.state.scene = desired[0]!.sceneName;
  f.state.inputs = [
    { inputUuid: 'cap-uuid', inputName: '游戏画面', inputKind: 'game_capture' },
    { inputUuid: 'custom-uuid', inputName: '个人水印', inputKind: 'image_source' },
    { inputUuid: 'conflict-uuid', inputName: '赛后画面', inputKind: 'image_source' },
    ...desired
      .filter((s) => s.id !== 'match_result')
      .map((s, i) => ({
        inputUuid: 'b-' + i,
        inputName: s.browserInput,
        inputKind: 'browser_source',
      })),
  ];
  f.state.sceneItems.set(gameplay.sceneName, [
    { sceneItemId: 10, sourceUuid: 'custom-uuid', sourceName: '个人水印', sceneItemEnabled: true },
    { sceneItemId: 11, sourceUuid: 'custom-uuid', sourceName: '个人水印', sceneItemEnabled: true },
    { sceneItemId: 12, sourceUuid: 'cap-uuid', sourceName: '游戏画面', sceneItemEnabled: true },
    { sceneItemId: 13, sourceUuid: 'cap-uuid', sourceName: '游戏画面', sceneItemEnabled: true },
  ]);
  const removedIds: number[] = [];
  const managed = await f.bind(async (type, data) => {
    if (type === 'RemoveSceneItem') removedIds.push(Number(data?.sceneItemId));
    return f.rpc.call(type, data);
  });
  await managed.prepareManagedCollection!(true, managed);
  await managed.pruneManagedResources!(managed);

  expect(f.scenes.get(OBS_COLLECTION)).toContain('个人保留场景');
  expect(removedIds).not.toContain(10);
  expect(removedIds).not.toContain(11);
  expect(removedIds).toEqual([13]);
  expect(f.writes).not.toContain('RemoveInput');
  expect(f.writes).not.toContain('RemoveScene');
  expect(f.writes).not.toContain('RemoveSourceFilter');
});

it.each([false, true])(
  'repairs owned scenes and audio without stopping outputs (explicit reset: %s)',
  async (reset) => {
    const f = await rig();
    const personal = [...f.scenes.get('个人')!];
    const baseUrl = 'http://127.0.0.1:3000';
    const desired = obsDesiredScenes(baseUrl);
    const waiting = desired[0]!.sceneName;
    f.scenes.set(OBS_COLLECTION, [waiting, '旧的自定义场景']);
    f.state.collection = OBS_COLLECTION;
    f.state.scene = '旧的自定义场景';
    f.state.inputs = [
      { inputName: '用户贴片', inputUuid: 'custom', inputKind: 'image_source' },
      ...(reset
        ? [{ inputName: '麦克风', inputUuid: 'old-mic', inputKind: 'wasapi_input_capture' }]
        : []),
    ];
    f.state.sceneItems.set(waiting, [
      { sceneItemId: 1, sourceName: '用户贴片', sourceUuid: 'custom', sceneItemEnabled: true },
    ]);
    f.state.output = true;
    const routing = new ObsAudioRouting(join(dirname(f.path), 'audio-routing.json'));
    const prefs = await routing.preferences();
    await routing.save(prefs, {
      ...prefs,
      desktopMicrophone: {
        inputUuid: 'old-mic',
        inputKind: 'wasapi_input_capture',
        collection: OBS_COLLECTION,
        endpoint: `ws://127.0.0.1:${(await f.store.read()).port}`,
      },
    });
    const adapter = new ObsAdapter(f.store, baseUrl, undefined, routing);
    const provider = new ObsMusicProvider(f.store);
    cleanups.push(
      () => adapter.close(),
      () => provider.close(),
    );
    const music = new MusicStore(dirname(f.path));
    await music.load();
    await adapter.prepare(
      () => 'bp',
      () => true,
      (valid, guard) =>
        provider.session((device) => device.prepareResources(music, 'bgm', valid), guard),
      reset,
    );
    expect(new Set(f.scenes.get(OBS_COLLECTION))).toEqual(
      new Set([
        ...desired.map(({ sceneName }) => sceneName),
        ...(!reset ? ['旧的自定义场景'] : []),
      ]),
    );
    expect(f.state.inputs.some(({ inputName }) => inputName === '用户贴片')).toBe(!reset);
    expect({
      mic: (await routing.preferences()).desktopMicrophone?.inputUuid,
      music: music.state.sources.bgm,
      scene: f.state.scene,
      stopRequests: f.writes.filter((type) => type.startsWith('Stop')),
    }).toEqual({
      mic: '麦克风',
      music: '音乐',
      scene: reset ? '地图禁选' : '旧的自定义场景',
      stopRequests: [],
    });
    expect(f.scenes.get('个人')).toEqual(personal);
  },
);

it('resets each input once and reads remaining items after OBS removes its references', async () => {
  const f = await rig();
  const [waiting] = seedManagedScenes(f);
  f.state.collection = OBS_COLLECTION;
  const browser = {
    inputUuid: 'waiting-old',
    inputName: waiting!.browserInput,
    inputKind: 'browser_source',
  };
  const microphone = {
    inputUuid: 'global',
    inputName: '全局麦克风',
    inputKind: 'wasapi_input_capture',
  };
  f.state.inputs = [browser, microphone];
  f.state.sceneItems.set(waiting!.sceneName, [
    {
      sceneItemId: 1,
      sourceUuid: browser.inputUuid,
      sourceName: browser.inputName,
      sceneItemEnabled: true,
    },
    {
      sceneItemId: 2,
      sourceUuid: microphone.inputUuid,
      sourceName: microphone.inputName,
      sceneItemEnabled: true,
    },
  ]);
  const removedInputs: unknown[] = [];
  const removedItems: unknown[] = [];
  const managed = await f.bind(async (type, data) => {
    if (type === 'GetSpecialInputs') return { mic1: microphone.inputName };
    if (type === 'RemoveInput') {
      const uuid = data?.inputUuid;
      removedInputs.push(uuid);
      for (const [name, items] of f.state.sceneItems)
        f.state.sceneItems.set(
          name,
          items.filter((item) => item.sourceUuid !== uuid),
        );
    }
    if (type === 'RemoveSceneItem') removedItems.push(data?.sceneItemId);
    return f.rpc.call(type, data);
  });

  await managed.resetManagedCollection!(managed);

  expect(removedInputs).toEqual([browser.inputUuid]);
  expect(removedItems).toEqual([2]);
  expect(f.state.inputs).toEqual([microphone]);
});

it.each(['replacement', 'missing', 'external', 'conflict'] as const)(
  'reobserves the waiting browser after OBS 600 (%s)',
  async (outcome) => {
    const f = await rig();
    const [waiting] = seedManagedScenes(f);
    const name = waiting!.browserInput;
    const old = { inputUuid: 'waiting-old', inputName: name, inputKind: 'browser_source' };
    const replacement = { ...old, inputUuid: 'waiting-new' };
    f.state.collection = OBS_COLLECTION;
    f.state.inputs = [old];
    const created: unknown[] = [];
    const settingsWrites: unknown[] = [];
    const settingsReads: unknown[] = [];
    const managed = await f.bind(async (type, data) => {
      if (type === 'GetInputSettings') {
        settingsReads.push(data?.inputUuid);
        if (data?.inputUuid === old.inputUuid) {
          if (outcome === 'external') f.state.collection = '个人';
          else if (outcome === 'conflict')
            f.state.inputs = [{ ...replacement, inputKind: 'image_source' }];
          else f.state.inputs = outcome === 'replacement' ? [replacement] : [];
          throw Object.assign(new Error('Input not found'), { code: 600 });
        }
      }
      if (type === 'CreateInput') created.push(data?.inputName);
      if (type === 'SetInputSettings') settingsWrites.push(data?.inputUuid);
      return f.rpc.call(type, data);
    });
    await managed.observeManagedResources!();

    const repair = repairObsConfiguration(managed, 'http://127.0.0.1:3000');
    if (outcome === 'external' || outcome === 'conflict') {
      await expect(repair).rejects.toThrow('无法确认 OBS 专用集合状态');
      expect(created).toEqual([]);
      expect(settingsWrites).toEqual([]);
      return;
    }
    await repair;

    expect(created.includes(name)).toBe(outcome === 'missing');
    expect(settingsReads.includes(replacement.inputUuid)).toBe(outcome === 'replacement');
    expect(settingsWrites.includes(replacement.inputUuid)).toBe(outcome === 'replacement');
    expect(await managed.managedInputIdentity!(name)).toEqual({
      uuid: outcome === 'replacement' ? replacement.inputUuid : name,
      kind: 'browser_source',
    });
  },
);

it('refuses switching collection while streaming or recording is active, but allows live repair inside verified collection', async () => {
  const f = await rig();
  f.scenes.set(OBS_COLLECTION, ['赛前等待']);
  f.state.output = true;
  const managed = await f.bind();
  await expect(managed.prepareManagedCollection!(true, managed)).rejects.toThrow('正在运行');
  expect(f.state.collection).toBe('个人');
  expect(f.writes).toEqual([]);

  f.state.output = false;
  f.scenes.delete(OBS_COLLECTION);
  await managed.prepareManagedCollection!(true, managed);

  f.state.output = true;
  f.writes.length = 0;
  await managed.prepareManagedCollection!(true, managed);
  await expect(managed.pruneManagedResources!(managed)).resolves.toBeUndefined();
  expect(f.state.output).toBe(true);
  expect(f.writes.some((type) => type.startsWith('Stop'))).toBe(false);
});

function createLiveRepairRig(options: {
  missingBrowserId?: string;
  staleBrowserInput?: string;
  gameplayItems?: Record<string, unknown>[];
  customInputs?: Record<string, unknown>[];
  pruneManaged?: (removedIds: number[], sceneItems: Map<string, Record<string, unknown>[]>) => void;
}) {
  const desired = obsDesiredScenes('http://127.0.0.1:17777');
  const calls: { type: string; data?: Record<string, unknown> | undefined }[] = [];
  const inputs: Record<string, unknown>[] = [
    { inputUuid: 'cap-u', inputName: '游戏画面', inputKind: 'game_capture' },
    ...(options.customInputs ?? []),
    ...desired
      .filter((s) => s.id !== options.missingBrowserId)
      .map((s, i) => ({
        inputUuid: 'b-' + i,
        inputName: s.browserInput,
        inputKind: 'browser_source',
      })),
  ];
  const sceneItems = new Map<string, Record<string, unknown>[]>(
    desired.map((s) => [
      s.sceneName,
      s.id === 'gameplay' && options.gameplayItems
        ? options.gameplayItems
        : s.id === options.missingBrowserId
          ? [
              {
                sourceName: '游戏画面',
                sourceUuid: 'cap-u',
                sceneItemId: 1,
                sceneItemEnabled: true,
                sceneItemIndex: 0,
              },
            ]
          : s.sources.map((src, idx) => ({
              sourceName: src,
              sourceUuid: inputs.find((i) => i.inputName === src)?.inputUuid ?? src,
              sceneItemId: idx + 1,
              sceneItemEnabled: true,
              sceneItemIndex: idx,
            })),
    ]),
  );
  const removedIds: number[] = [];
  let fixedStale = false;
  const obs: ObsRpc = {
    managedResourceConflicts: async () => [],
    managedResourcesDrift: async () => false,
    pruneManagedResources: async () => {
      options.pruneManaged?.(removedIds, sceneItems);
    },
    call: async (type, data) => {
      calls.push({ type, data });
      if (type === 'GetSceneCollectionList') return { currentSceneCollectionName: OBS_COLLECTION };
      if (type === 'GetCurrentProgramScene')
        return { currentProgramSceneName: '比赛中', currentProgramSceneUuid: '比赛中' };
      if (type === 'GetSceneList')
        return { scenes: desired.map((s) => ({ sceneUuid: s.sceneName, sceneName: s.sceneName })) };
      if (type === 'GetInputList') return { inputs };
      if (type === 'GetSceneItemList')
        return { sceneItems: sceneItems.get(String(data?.sceneName)) ?? [] };
      if (type === 'GetInputSettings') {
        const name =
          data?.inputName ?? inputs.find((input) => input.inputUuid === data?.inputUuid)?.inputName;
        if (name === '游戏画面')
          return {
            inputSettings: {
              capture_mode: 'window',
              window: 'Counter-Strike 2:SDL_app:cs2.exe',
              priority: 2,
            },
          };
        if (options.staleBrowserInput && name === options.staleBrowserInput) {
          const matched = desired.find((s) => s.browserInput === name);
          return {
            inputSettings: {
              url: fixedStale ? matched?.browserUrl : 'http://127.0.0.1:17777/stale',
              width: 1920,
              height: 1080,
            },
          };
        }
        const matched = desired.find((s) => s.browserInput === name);
        return { inputSettings: { url: matched?.browserUrl, width: 1920, height: 1080 } };
      }
      if (type === 'SetInputSettings' && data?.inputName === options.staleBrowserInput) {
        fixedStale = true;
        return {};
      }
      if (type === 'GetInputPropertiesListPropertyItems')
        return {
          propertyItems: [{ itemEnabled: true, itemValue: 'Counter-Strike 2:SDL_app:cs2.exe' }],
        };
      if (type === 'GetSceneItemTransform') {
        const items = sceneItems.get(String(data?.sceneName)) ?? [];
        const matchedItem = items.find((i) => i.sceneItemId === data?.sceneItemId);
        const isCapture = matchedItem?.sourceName === '游戏画面';
        return {
          sceneItemTransform: isCapture
            ? {
                positionX: 0,
                positionY: 0,
                rotation: 0,
                boundsType: 'OBS_BOUNDS_STRETCH',
                boundsWidth: 1920,
                boundsHeight: 1080,
                cropLeft: 0,
                cropRight: 0,
                cropTop: 0,
                cropBottom: 0,
              }
            : {
                positionX: 0,
                positionY: 0,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                boundsType: 'OBS_BOUNDS_NONE',
                cropLeft: 0,
                cropRight: 0,
                cropTop: 0,
                cropBottom: 0,
              },
        };
      }
      if (type === 'GetSceneTransitionList')
        return {
          transitions: [
            { transitionKind: 'fade_transition' },
            { transitionKind: 'cut_transition' },
          ],
        };
      if (type === 'GetVideoSettings')
        return {
          baseWidth: 1920,
          baseHeight: 1080,
          outputWidth: 1920,
          outputHeight: 1080,
          fpsNumerator: 60,
          fpsDenominator: 1,
        };
      if (type === 'CreateInput') {
        const created = {
          inputUuid: 'b-new',
          inputName: data?.inputName,
          inputKind: data?.inputKind,
        };
        inputs.push(created);
        return { inputUuid: 'b-new' };
      }
      if (type === 'CreateSceneItem') {
        const list = sceneItems.get(String(data?.sceneName)) ?? [];
        list.push({
          sourceName: data?.sourceName,
          sourceUuid: 'b-new',
          sceneItemId: 99,
          sceneItemEnabled: true,
          sceneItemIndex: list.length,
        });
        sceneItems.set(String(data?.sceneName), list);
        return { sceneItemId: 99 };
      }
      return {};
    },
  };
  return { desired, calls, inputs, sceneItems, removedIds, obs };
}

it('does not touch shared game_capture or switch program when only a backup scene is missing a browser source', async () => {
  const { obs, calls } = createLiveRepairRig({ missingBrowserId: 'matchup' });

  await repairObsConfiguration(obs, 'http://127.0.0.1:17777');

  expect(calls.some((c) => c.type === 'SetCurrentProgramScene')).toBe(false);
  expect(calls.some((c) => c.type === 'SetInputSettings' && c.data?.inputName === '游戏画面')).toBe(
    false,
  );
  expect(calls.some((c) => c.type === 'CreateInput' && c.data?.inputName === '对阵画面')).toBe(
    true,
  );
});

it('repairs current gameplay scene in-place without switching scenes and preserves hiddenHud + layer order', async () => {
  const desired = obsDesiredScenes('http://127.0.0.1:17777');
  const gameplay = desired.find((s) => s.id === 'gameplay')!;
  const hudUuid = 'b-' + desired.findIndex((s) => s.id === 'gameplay');
  const hiddenHud = { sceneUuid: '比赛中', inputUuid: hudUuid, itemId: 2 };
  const { obs, calls } = createLiveRepairRig({
    staleBrowserInput: gameplay.browserInput,
    gameplayItems: [
      {
        sourceName: '游戏画面',
        sourceUuid: 'cap-u',
        sceneItemId: 1,
        sceneItemEnabled: true,
        sceneItemIndex: 0,
      },
      {
        sourceName: gameplay.browserInput,
        sourceUuid: hudUuid,
        sceneItemId: 2,
        sceneItemEnabled: false,
        sceneItemIndex: 1,
      },
    ],
  });

  await repairObsConfiguration(
    obs,
    'http://127.0.0.1:17777',
    { items: [{ sceneName: '比赛中', sceneItemId: 2, sourceUuid: hudUuid }] },
    { hiddenHud },
  );

  expect(calls.some((c) => c.type === 'SetCurrentProgramScene')).toBe(false);
  expect(
    calls.some((c) => c.type === 'SetInputSettings' && c.data?.inputName === '比赛中画面'),
  ).toBe(true);
  expect(calls.some((c) => c.type === 'SetSceneItemEnabled' && c.data?.sceneItemId === 2)).toBe(
    false,
  );
  expect(calls.some((c) => c.type === 'SetSceneItemIndex' && c.data?.sceneItemId === 2)).toBe(
    false,
  );
});

it('repairs and prunes duplicate managed sources in-place without switching scenes while keeping custom duplicates', async () => {
  const desired = obsDesiredScenes('http://127.0.0.1:17777');
  const gameplay = desired.find((s) => s.id === 'gameplay')!;
  const hudUuid = 'b-' + desired.findIndex((s) => s.id === 'gameplay');
  const { obs, calls, removedIds } = createLiveRepairRig({
    customInputs: [{ inputUuid: 'custom-u', inputName: '个人水印', inputKind: 'image_source' }],
    gameplayItems: [
      {
        sourceName: '个人水印',
        sourceUuid: 'custom-u',
        sceneItemId: 10,
        sceneItemEnabled: true,
        sceneItemIndex: 0,
      },
      {
        sourceName: '个人水印',
        sourceUuid: 'custom-u',
        sceneItemId: 11,
        sceneItemEnabled: true,
        sceneItemIndex: 1,
      },
      {
        sourceName: '游戏画面',
        sourceUuid: 'cap-u',
        sceneItemId: 1,
        sceneItemEnabled: true,
        sceneItemIndex: 2,
      },
      {
        sourceName: '游戏画面',
        sourceUuid: 'cap-u',
        sceneItemId: 13,
        sceneItemEnabled: true,
        sceneItemIndex: 3,
      },
      {
        sourceName: gameplay.browserInput,
        sourceUuid: hudUuid,
        sceneItemId: 2,
        sceneItemEnabled: true,
        sceneItemIndex: 4,
      },
    ],
    pruneManaged: (removed) => {
      removed.push(13);
    },
  });

  await repairObsConfiguration(obs, 'http://127.0.0.1:17777');

  expect(calls.some((c) => c.type === 'SetCurrentProgramScene')).toBe(false);
  expect(calls.some((c) => c.type === 'RemoveSourceFilter')).toBe(false);
  expect(removedIds).toEqual([13]);
});
