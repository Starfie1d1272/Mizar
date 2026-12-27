import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import type { MusicPreviewRequest } from '@mizar/protocol/music';
import { desiredMusicMonitorMode, type MusicTruth } from '../src/music/cues.js';
import type { MusicDevice, MusicMonitorMode } from '../src/music/device.js';
import { MusicDirector } from '../src/music/director.js';
import { MusicStore } from '../src/music/store.js';
import { checkObsAudio } from '../src/obs/audio.js';
import { ensureAudioInput } from '../src/obs/audio-setup.js';
import { reconcileManagedAudio } from '../src/obs/managed-audio.js';
import { readAudioDevices, setAudioDevice } from '../src/obs/audio-device-settings.js';
import { OBS_COLLECTION, obsDesiredScenes } from '../src/obs/desired-state.js';
import { createMusicDevice } from '../src/obs/music-device.js';

async function createMusicRig(
  t: import('vitest').TestContext,
  truth: () => MusicTruth,
  overrides: Partial<MusicDevice> & { epoch?: () => number; onClose?: () => void } = {},
) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mizar-music-rig-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const store = new MusicStore(directory);
  await store.load();
  const device: Partial<MusicDevice> = {
    hasSource: async () => true,
    monitorMode: async () => 'monitor-and-output',
    setMonitorMode: async () => {},
    mediaStatus: async () => ({ state: 'stopped', cursorMs: 0, durationMs: 0 }),
    mute: async () => false,
    volume: async () => 1,
    mediaFile: async () => '',
    loadMedia: async () => {},
    controlMedia: async () => {},
    setVolume: async () => {},
    setMute: async () => {},
    outputsStopped: async () => true,
    prepareResources: async () => {},
    ...overrides,
    checkCalls: () => device as unknown as MusicDevice,
    guardWrites: () => device as unknown as MusicDevice,
  };
  let now = 1000;
  const director = new MusicDirector(
    store,
    {
      collectionRevision: 1,
      session: (run) => run(device as unknown as MusicDevice, overrides.epoch?.() ?? 1),
      close: async () => overrides.onClose?.(),
    },
    truth,
    () => now,
  );
  return {
    directory,
    store,
    director,
    tick: (stepMs = 500) => ((now += stepMs), director.tick()),
    now: () => now,
  };
}

test('music shutdown awaits active OBS work and cancels queued monitor changes', async (t) => {
  let markPreparing!: () => void;
  let release!: () => void;
  const preparing = new Promise<void>((resolve) => {
    markPreparing = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let providerClosed = false;
  let monitorWrites = 0;
  const { director, store } = await createMusicRig(
    t,
    () => {
      throw new Error('unexpected telemetry read during shutdown');
    },
    {
      prepareResources: async () => {
        markPreparing();
        await blocked;
      },
      setMonitorMode: async () => {
        monitorWrites++;
      },
      onClose: () => {
        providerClosed = true;
      },
    },
  );
  await store.update((state) => {
    state.sources.bgm = 'bgm-uuid';
  });
  const prepare = assert.rejects(director.prepare(), /music_cancelled/);
  await preparing;
  const monitor = director.monitor(false);
  const close = director.close();
  assert.equal(providerClosed, false);
  release();
  await Promise.all([prepare, monitor, close]);
  assert.equal(providerClosed, true);
  assert.equal(monitorWrites, 0);
  assert.equal(store.state.monitorPreference, true);
});

test('default device, custom scene items, auto-prepare stinger, audition lifecycle, and single-layer fault isolation', async (t) => {
  // 1. Default device switching & custom scene items in checkObsAudio / audio convergence.
  const scenes = obsDesiredScenes('http://127.0.0.1:3000').map((s) => ({ sceneName: s.sceneName }));
  const inputs: { inputName: string; inputKind: string; inputUuid: string }[] = [
    { inputName: 'Custom Camera', inputKind: 'dshow_input', inputUuid: 'custom-cam' },
  ];
  const monitorTypes = new Map<string, string>();
  const deviceIds = new Map<string, string>();
  const sceneItems = new Map<
    string,
    { sourceName: string; sourceUuid: string; sceneItemId: number; sceneItemEnabled: boolean }[]
  >();
  for (const s of scenes) {
    sceneItems.set(s.sceneName, [
      {
        sourceName: 'Custom Camera',
        sourceUuid: 'custom-cam',
        sceneItemId: 1,
        sceneItemEnabled: true,
      },
    ]);
  }
  let nextItemId = 2;
  const obs = {
    ownershipScope: async () => 'scope-1',
    managedInputIdentity: async (name: string) => {
      const found = inputs.find((i) => i.inputName === name);
      return found ? { uuid: found.inputUuid, kind: found.inputKind } : null;
    },
    call: async (method: string, params: Record<string, unknown> = {}) => {
      if (method === 'GetSceneCollectionList')
        return { currentSceneCollectionName: OBS_COLLECTION };
      if (method === 'GetSceneList') return { scenes };
      if (method === 'GetInputList') return { inputs };
      if (method === 'GetSpecialInputs') return {};
      if (method === 'GetStreamStatus') return { outputActive: false };
      if (method === 'GetRecordStatus') return { outputActive: false };
      if (method === 'GetOutputList') return { outputs: [] };
      if (method === 'GetProfileParameter') return { parameterValue: '1' };
      if (method === 'GetCurrentProgramScene')
        return { currentProgramSceneName: scenes[0]!.sceneName };
      if (method === 'GetSceneItemList')
        return { sceneItems: sceneItems.get(params.sceneName as string) ?? [] };
      if (method === 'CreateInput') {
        const uuid = `uuid-${inputs.length + 1}`;
        const row = {
          inputName: params.inputName as string,
          inputKind: params.inputKind as string,
          inputUuid: uuid,
        };
        inputs.push(row);
        deviceIds.set(uuid, 'default');
        monitorTypes.set(uuid, 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT');
        sceneItems.get(params.sceneName as string)!.push({
          sourceName: row.inputName,
          sourceUuid: uuid,
          sceneItemId: nextItemId++,
          sceneItemEnabled: Boolean(params.sceneItemEnabled),
        });
        return { inputUuid: uuid, sceneItemId: nextItemId - 1 };
      }
      if (method === 'CreateSceneItem') {
        const found = inputs.find((i) => i.inputName === params.sourceName)!;
        const itemId = nextItemId++;
        sceneItems.get(params.sceneName as string)!.push({
          sourceName: found.inputName,
          sourceUuid: found.inputUuid,
          sceneItemId: itemId,
          sceneItemEnabled: Boolean(params.sceneItemEnabled),
        });
        return { sceneItemId: itemId };
      }
      if (method === 'SetSceneItemEnabled') {
        const list = sceneItems.get(params.sceneName as string) ?? [];
        const item = list.find((entry) => entry.sceneItemId === params.sceneItemId);
        if (item) item.sceneItemEnabled = Boolean(params.sceneItemEnabled);
        return {};
      }
      if (method === 'SetInputAudioMonitorType') {
        monitorTypes.set(params.inputUuid as string, params.monitorType as string);
        return {};
      }
      if (method === 'GetInputAudioMonitorType')
        return {
          monitorType: monitorTypes.get(params.inputUuid as string) ?? 'OBS_MONITORING_TYPE_NONE',
        };
      if (method === 'GetInputSettings') {
        const uuid =
          (params.inputUuid as string | undefined) ??
          inputs.find((i) => i.inputName === params.inputName)!.inputUuid;
        return { inputSettings: { device_id: deviceIds.get(uuid) ?? 'default' } };
      }
      if (method === 'SetInputSettings') {
        deviceIds.set(
          params.inputUuid as string,
          (params.inputSettings as { device_id: string }).device_id,
        );
        return {};
      }
      if (method === 'GetInputPropertiesListPropertyItems')
        return {
          propertyItems: [
            { itemName: 'Default', itemValue: 'default', itemEnabled: true },
            { itemName: 'Speakers', itemValue: 'speakers-id', itemEnabled: true },
          ],
        };
      if (method === 'GetInputMute') return { inputMuted: false };
      if (method === 'GetInputVolume') return { inputVolumeMul: 1 };
      if (method === 'GetInputAudioTracks') return { inputAudioTracks: { '1': true } };
      throw new Error(`Unexpected OBS call: ${method}`);
    },
  };

  const desktop = await ensureAudioInput(
    obs,
    'http://127.0.0.1:3000',
    '桌面声音',
    'wasapi_output_capture',
    { device_id: 'default' },
  );
  const microphone = await ensureAudioInput(
    obs,
    'http://127.0.0.1:3000',
    '麦克风',
    'wasapi_input_capture',
    { device_id: 'default' },
  );
  await reconcileManagedAudio(
    obs,
    'http://127.0.0.1:3000',
    {
      desktop: desktop.uuid,
      microphone: microphone.uuid,
    },
    true,
  );
  assert.equal(monitorTypes.get(desktop.uuid), 'OBS_MONITORING_TYPE_NONE');
  assert.equal(monitorTypes.get(microphone.uuid), 'OBS_MONITORING_TYPE_NONE');
  const initialDevices = await readAudioDevices(obs as never);
  const switched = await setAudioDevice(obs as never, {
    revision: initialDevices.revision,
    role: 'desktop',
    deviceId: 'speakers-id',
  });
  const backToDefault = await setAudioDevice(obs as never, {
    revision: switched.revision,
    role: 'desktop',
    deviceId: 'default',
  });
  assert.equal(backToDefault.devices.find((d) => d.role === 'desktop')?.deviceId, 'default');
  assert.deepEqual(
    (await checkObsAudio(obs as never)).filter((f) => f.code !== 'audio_stream_tracks_unknown'),
    [],
  );

  // 2. Auto-prepare missing stinger, monitor_unavailable failure + retry, stop polling + restore, and single-layer fault isolation.
  const track = { id: `${'f'.repeat(64)}.mp3`, name: 'Track', startMs: 0, endMs: null, gain: 1 };
  let stingerPrepared = false;
  let stingerState: 'stopped' | 'playing' = 'stopped';
  let stingerStopPolls = 0;
  let stingerRestarts = 0;
  let stingerMode: MusicMonitorMode = 'off';
  let bgmMode: MusicMonitorMode = 'off';
  let stingerFile = '';
  let stingerVol = 1;
  let failStingerWrite = true;
  let failBgmRead = false;
  let outputsIdle = true;
  let phase: MusicTruth['phase'] = 'warmup';
  const rig = await createMusicRig(
    t,
    () => ({
      active: 'waiting',
      phase,
      production: true,
      program: {
        map: { name: 'de_test', phase: 'warmup', roundNumber: 0, score: { ct: 0, t: 0 } },
        cursor: { mapEpoch: 1 },
        match: { matchId: 'm1' },
        series: {
          bindingState: 'bound',
          currentMapOrder: 1,
          entrants: { a: { entryId: 'a' }, b: { entryId: 'b' } },
        },
        clock: null,
        status: { context: 'fresh', telemetry: 'fresh', identity: 'matched' },
      } as MusicTruth['program'],
    }),
    {
      hasSource: async (_s, layer) => layer === 'bgm' || stingerPrepared,
      prepareResources: async (s, layer) => {
        if (layer === 'stinger') {
          stingerPrepared = true;
          await s.commitSourceReplacement(layer, (state) => {
            state.sources.stinger = 'stinger-uuid';
          });
        }
      },
      outputsStopped: async () => outputsIdle,
      ownershipScope: async () => 'owned-collection',
      mediaFile: async () => stingerFile,
      volume: async () => stingerVol,
      setVolume: async ({ gain }) => {
        stingerVol = gain;
      },
      monitorMode: async ({ sourceId }) => {
        if (sourceId === 'bgm-uuid') {
          if (failBgmRead) throw new Error('bgm_read_failed');
          return bgmMode;
        }
        return stingerMode;
      },
      setMonitorMode: async ({ sourceId, mode }) => {
        if (sourceId === 'stinger-uuid') {
          if (failStingerWrite) throw new Error('obs_monitor_write_failed');
          stingerMode = mode;
        } else {
          bgmMode = mode;
        }
      },
      loadMedia: async ({ path }) => {
        stingerFile = path;
      },
      controlMedia: async ({ action }) => {
        if (action === 'restart') {
          stingerState = 'playing';
          stingerRestarts++;
        }
        if (action === 'stop') stingerStopPolls = 0;
      },
      mediaStatus: async ({ sourceId }) => {
        if (sourceId === 'stinger-uuid' && stingerState === 'playing') {
          stingerStopPolls++;
          if (stingerStopPolls >= 2) stingerState = 'stopped';
        }
        return {
          state: sourceId === 'stinger-uuid' ? stingerState : 'stopped',
          cursorMs: 100,
          durationMs: 10_000,
        };
      },
    },
  );
  rig.store.trackPath = async () => '/tmp/fake-track.mp3';
  await rig.store.update((s) => {
    s.monitorPreference = false;
    s.sources.bgm = 'bgm-uuid';
  });

  const makeReq = (operation: number, action: 'start' | 'stop' = 'start'): MusicPreviewRequest => ({
    action,
    owner: '11111111-1111-4111-8111-111111111111',
    token: '22222222-2222-4222-8222-222222222222',
    operation,
    expiresAt: rig.now() + 3000,
    group: 'waiting',
    track,
    volume: 1,
    fadeInMs: 0,
    fadeOutMs: 0,
    confirmed: false,
  });

  // First preview auto-prepares missing stinger, hits monitor write failure, and fails cleanly.
  await rig.director.previewRequest(makeReq(1, 'start'));
  assert.equal(stingerPrepared, true);
  assert.equal(rig.director.get().preview?.phase, 'failed');

  // Retry succeeds even when BGM monitor read fails (single-layer isolation).
  failStingerWrite = false;
  failBgmRead = true;
  await rig.director.previewRequest(makeReq(2, 'start'));
  assert.equal(stingerMode, 'monitor-and-output');
  assert.equal(rig.director.get().monitor, 'unknown');

  // Explicit stop polls OBS media status and restores stinger to monitorPreference=false.
  await rig.director.command('stop');
  assert.equal(stingerState, 'stopped');
  assert.equal(stingerMode, 'off');

  // Resume, start preview again, then cancel via stop request -> restores stinger to off.
  await rig.director.command('resume');
  await rig.director.previewRequest(makeReq(3, 'start'));
  assert.equal(stingerMode, 'monitor-and-output');
  await rig.director.previewRequest(makeReq(4, 'stop'));
  await rig.tick();
  assert.equal(stingerMode, 'off');

  // Waiting for live-stream confirmation keeps stinger monitor at monitorPreference (off).
  await rig.director.command('resume');
  outputsIdle = false;
  await rig.director.previewRequest(makeReq(5, 'start'));
  assert.equal(rig.director.get().preview?.phase, 'confirmation');
  assert.equal(stingerMode, 'off');
  await rig.director.previewRequest(makeReq(6, 'stop'));
  outputsIdle = true;

  // The actual opening Take starts after the Director enters gameplay.
  phase = 'gameplay';
  rig.director.opening('opening:active', track);
  await assert.rejects(
    rig.director.previewRequest(makeReq(7, 'start')),
    /music_preview_opening_busy/,
  );
  const priorRestarts = stingerRestarts;
  await rig.tick(250);
  assert.equal(stingerRestarts, priorRestarts + 1);
  assert.ok(rig.store.state.consumed.includes('opening:active'));
  rig.director.opening('opening:active', track);
  await rig.tick(250);
  assert.equal(stingerRestarts, priorRestarts + 1);

  for (let i = 0; i < 64; i++) await rig.store.consume(`opening:${i}`);
  await rig.store.consume('opening:63');
  const reloaded = new MusicStore(rig.directory);
  await reloaded.load();
  assert.equal(reloaded.state.consumed.length, 64);
  assert.equal(new Set(reloaded.state.consumed).size, 64);
  assert.ok(!reloaded.state.consumed.includes('opening:active'));
});

test('monitorPreference is the single source of truth across mixed/failed writes and decouples mixer from routing', async (t) => {
  assert.equal(desiredMusicMonitorMode(true), 'monitor-and-output');
  assert.equal(desiredMusicMonitorMode(false), 'off');

  let bgmMode: MusicMonitorMode = 'off';
  let stingerMode: MusicMonitorMode = 'off';
  let failStingerReadback = true;
  let vol = 1;
  let inProduction = true;
  const rig = await createMusicRig(
    t,
    () => ({
      active: 'waiting',
      phase: 'prematch',
      production: inProduction,
      program: {
        map: { name: 'de_test', phase: null },
        cursor: { mapEpoch: 1 },
        match: null,
        clock: null,
        status: { telemetry: 'fresh' },
      } as MusicTruth['program'],
    }),
    {
      volume: async () => vol,
      setVolume: async ({ gain }) => {
        vol = gain;
      },
      monitorMode: async ({ sourceId }) => (sourceId === 'bgm-uuid' ? bgmMode : stingerMode),
      setMonitorMode: async ({ sourceId, mode }) => {
        if (sourceId === 'bgm-uuid') bgmMode = mode;
        else if (!failStingerReadback) stingerMode = mode;
      },
    },
  );
  await rig.store.update((s) => {
    s.sources.bgm = 'bgm-uuid';
    s.sources.stinger = 'stinger-uuid';
  });

  // prepare() immediately applies monitorPreference to prepared sources.
  await rig.director.prepare(undefined, (run) =>
    run({
      hasSource: async () => true,
      prepareResources: async () => {},
      monitorMode: async ({ sourceId }: { sourceId?: string | null }) =>
        sourceId === 'bgm-uuid' ? bgmMode : stingerMode,
      setMonitorMode: async ({
        sourceId,
        mode,
      }: {
        sourceId?: string | null;
        mode: MusicMonitorMode;
      }) => {
        if (sourceId === 'bgm-uuid') bgmMode = mode;
        else if (!failStingerReadback) stingerMode = mode;
      },
    } as unknown as MusicDevice),
  );
  assert.equal(bgmMode, 'monitor-and-output');
  assert.equal(rig.director.get().monitor, 'mixed');

  // Explicit monitor(true) updates bgm even when stinger readback fails (mixed -> rejects).
  bgmMode = 'off';
  await assert.rejects(rig.director.monitor(true), /music_monitor_unconfirmed/);
  assert.equal(bgmMode, 'monitor-and-output');
  assert.equal(rig.director.get().monitorPreference, true);

  // Establish connected state first, then verify outside production (settings phase) connected tick() still syncs mismatched monitor.
  failStingerReadback = false;
  await rig.tick();
  assert.equal(rig.director.get().connection, 'connected');
  assert.equal(rig.director.get().monitor, 'enabled');

  inProduction = false;
  bgmMode = 'off';
  // Simulate drift observed via monitor(false) failure or external change:
  await assert.rejects(
    (async () => {
      failStingerReadback = true;
      await rig.director.monitor(false);
    })(),
    /music_monitor_unconfirmed/,
  );
  assert.equal(rig.director.get().monitor, 'mixed');
  failStingerReadback = false;
  await rig.tick();
  assert.equal(bgmMode, 'off');
  assert.equal(stingerMode, 'off');
  assert.equal(rig.director.get().monitor, 'disabled');

  // Restore monitorPreference=true for mixer check below.
  await rig.director.monitor(true);

  // Mixer channel works independently of OBS audio routing.
  await rig.director.setMixer(0.4, false);
  assert.equal(rig.director.mixerStatus().channel.volume, 0.4);
  assert.equal('desktopIncludesMusic' in rig.director.mixerStatus(), false);

  await rig.tick();
  assert.equal(rig.director.get().connection, 'idle');
  stingerMode = 'off';
  rig.director.noteMonitorSettingsChanged();
  await rig.tick();
  assert.equal(stingerMode, 'monitor-and-output');
});

test('legacy music state keeps controls and drops retired source initialization', async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mizar-legacy-upgrade-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const store = new MusicStore(directory);
  await store.load();
  await writeFile(
    join(directory, 'state.json'),
    JSON.stringify({
      ...store.state,
      monitorDisablePending: true,
      previewMonitorLeases: [
        {
          uuid: 'stinger-uuid',
          scope: 'owned-collection',
          before: 'OBS_MONITORING_TYPE_NONE',
          applied: 'OBS_MONITORING_TYPE_MONITOR_ONLY',
          phase: 'restoring',
        },
      ],
      desktopMonitorOriginal: {
        bgm: { uuid: 'bgm-uuid', mode: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' },
        stinger: null,
      },
      sourceInitialization: [{ layer: 'bgm', phase: 'create' }],
      master: 0.6,
      monitorConfigured: { bgm: 'bgm-uuid', stinger: null },
    }),
    'utf8',
  );
  const reloaded = new MusicStore(directory);
  await reloaded.load();
  assert.equal(reloaded.ready, true);
  assert.equal('monitorDisablePending' in reloaded.state, false);
  assert.equal('previewMonitorLeases' in reloaded.state, false);

  assert.equal('sourceInitialization' in reloaded.state, false);
  assert.equal(reloaded.state.master, 0.6);
  await reloaded.update((state) => {
    state.muted = true;
  });
  assert.equal(
    'sourceInitialization' in JSON.parse(await readFile(join(directory, 'state.json'), 'utf8')),
    false,
  );
});

test('legacy runtime source scopes do not block reusing or replacing a managed music input', async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mizar-music-scope-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const store = new MusicStore(directory);
  const { config, configRevision: revision, ...runtime } = store.state;
  const path = join(directory, 'runtime.json');
  await writeFile(
    path,
    JSON.stringify({
      ...runtime,
      sources: { bgm: 'existing-bgm', stinger: null },
      sourceScopes: { bgm: 'old-collection-scope', stinger: null },
    }),
  );
  await store.bindPersistence({
    read: async () => ({ config, revision, automaticEnabled: true }),
    commit: async () => assert.fail('Unexpected music configuration write'),
  });
  assert.equal(store.ready, true);

  let uuid = 'existing-bgm';
  const sceneName = obsDesiredScenes('http://127.0.0.1:3000')[0]!.sceneName;
  const device = createMusicDevice({
    ownershipScope: async () => 'current-collection-scope',
    managedInputIdentity: async (name) =>
      name === sceneName ? { uuid: 'scene', kind: 'scene' } : { uuid, kind: 'ffmpeg_source' },
    async call(method) {
      switch (method) {
        case 'GetSceneCollectionList':
          return { currentSceneCollectionName: OBS_COLLECTION };
        case 'GetInputList':
          return { inputs: [{ inputUuid: uuid, inputName: '音乐', inputKind: 'ffmpeg_source' }] };
        case 'GetSceneList':
          return { scenes: [{ sceneName, sceneUuid: 'scene' }] };
        case 'GetSceneItemList':
          return {
            sceneItems: [
              {
                sourceUuid: uuid,
                sceneItemId: 1,
                sceneItemEnabled: true,
                sceneItemTransform: { boundsType: 'OBS_BOUNDS_NONE', scaleX: 0, scaleY: 0 },
              },
            ],
          };
        default:
          assert.fail(`Unexpected OBS call: ${method}`);
      }
    },
  });
  assert.equal(await device.hasSource(store, 'bgm', () => true), true);
  await device.prepareResources(store, 'bgm', () => true);
  assert.equal(store.state.sources.bgm, 'existing-bgm');

  uuid = 'replacement-bgm';
  await device.prepareResources(store, 'bgm', () => true);
  assert.equal(store.state.sources.bgm, uuid);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.sources.bgm, uuid);
  assert.equal('sourceScopes' in saved, false);
});

test('automatic music recovers after an offline connection, and manual pause and seek fail safely', async (t) => {
  // Offline OBS produces zero automatic RPCs and recovers cleanly on reconnect.
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mizar-music-offline-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const store = new MusicStore(directory);
  await store.load();
  await store.update((s) => {
    s.sources.bgm = 'owned-source';
  });
  let now = 0;
  let obsOffline = true;
  let sessionAttempts = 0;
  let rpcCalls = 0;
  const device = createMusicDevice({
    ownershipScope: async () => 'owned-collection',
    async call(method) {
      rpcCalls++;
      if (method === 'GetSceneCollectionList')
        return { currentSceneCollectionName: OBS_COLLECTION };
      if (method === 'GetInputList')
        return {
          inputs: [{ inputUuid: 'owned-source', inputName: 'BGM', inputKind: 'ffmpeg_source' }],
        };
      if (method === 'GetInputAudioMonitorType')
        return { monitorType: 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT' };
      if (method === 'GetInputVolume') return { inputVolumeMul: 0.5 };
      if (method === 'GetInputMute') return { inputMuted: false };
      if (method === 'GetMediaInputStatus')
        return { mediaState: 'OBS_MEDIA_STATE_STOPPED', mediaCursor: 0, mediaDuration: 0 };
      return {};
    },
  });
  const offlineDirector = new MusicDirector(
    store,
    {
      session: (run) => {
        sessionAttempts++;
        if (obsOffline) return Promise.reject(new Error('music_obs_unavailable'));
        return run(device, 1);
      },
      close: async () => {},
    },
    () =>
      ({
        active: 'waiting',
        phase: 'prematch',
        production: true,
        program: {
          map: { name: 'de_test', phase: null },
          cursor: { mapEpoch: 1 },
          match: null,
          clock: null,
          status: { telemetry: 'fresh' },
        },
      }) as MusicTruth,
    () => now,
  );
  now += 250;
  await offlineDirector.tick();
  assert.equal(sessionAttempts, 1);
  assert.equal(rpcCalls, 0);
  assert.equal(offlineDirector.get().connection, 'unavailable');

  obsOffline = false;
  now += 4999;
  await offlineDirector.tick();
  assert.equal(sessionAttempts, 1);
  now += 1;
  await offlineDirector.tick();
  assert.equal(offlineDirector.get().connection, 'connected');
  assert.equal(offlineDirector.get().failure, null);
  now += 250;
  await offlineDirector.tick();
  assert.equal(sessionAttempts, 3);

  // Manual pause & seek fail closed to unknown control on write failure.
  const track = { id: `${'c'.repeat(64)}.mp3`, name: 'Track', startMs: 0, endMs: null, gain: 1 };
  let bgmState: 'playing' | 'paused' = 'playing';
  let bgmCursor = 500;
  let failSeek = false;
  const rig = await createMusicRig(
    t,
    () => ({
      active: 'waiting',
      phase: 'warmup',
      production: true,
      program: {
        map: { name: 'de_test', phase: 'warmup', roundNumber: 0, score: { ct: 0, t: 0 } },
        cursor: { mapEpoch: 1 },
        match: { matchId: 'm1' },
        clock: null,
        status: { context: 'fresh', telemetry: 'fresh', identity: 'matched' },
      } as MusicTruth['program'],
    }),
    {
      hasSource: async (_s, layer) => layer === 'bgm',
      mediaFile: async () => '/tmp/fake-track.mp3',
      mediaStatus: async () => ({ state: bgmState, cursorMs: bgmCursor, durationMs: 10_000 }),
      controlMedia: async ({ action }) => {
        if (action === 'pause') bgmState = 'paused';
        else if (action === 'play' || action === 'restart') bgmState = 'playing';
      },
      setMediaCursor: async ({ cursorMs }) => {
        if (failSeek) throw new Error('obs_seek_lost');
        bgmCursor = cursorMs;
      },
    },
  );
  rig.store.trackPath = async () => '/tmp/fake-track.mp3';
  await rig.store.update((s) => {
    s.sources.bgm = 'bgm-uuid';
    s.config.groups.waiting = { ...s.config.groups.waiting, enabled: true, tracks: [track] };
  });
  await rig.director.manualPlay('waiting', track.id);
  await rig.director.manualPause(true);
  assert.equal(rig.director.get().playback, 'paused');
  await rig.director.manualPause(false);
  assert.equal(rig.director.get().playback, 'playing');
  const key = rig.store.state.bgm!.key;
  await rig.director.seek(3000, key);
  assert.equal(rig.director.get().cursorMs, 3000);
  failSeek = true;
  await assert.rejects(rig.director.seek(4000, key), /obs_seek_lost/);
  assert.equal(rig.director.get().playback, 'unknown');
  assert.equal(rig.director.get().held, false);
  failSeek = false;
  await rig.tick();
  assert.equal(rig.director.get().playback, 'playing');
  await rig.director.seek(4000, key);
  assert.equal(rig.director.get().cursorMs, 4000);
});

test('OBS external control yields only the current phase while explicit stop stays stopped', async (t) => {
  type Phase = MusicTruth['phase'];
  let phase: Phase = 'warmup';
  let mediaState: 'stopped' | 'playing' | 'paused' = 'stopped';
  let mediaVolume = 1;
  let mediaMuted = false;
  let loadedFile = '';
  const writes: string[] = [];
  const waitingTrack = {
    id: `${'a'.repeat(64)}.mp3`,
    name: 'Waiting',
    startMs: 0,
    endMs: null,
    gain: 1,
  };
  const halftimeTrack = {
    id: `${'b'.repeat(64)}.mp3`,
    name: 'Halftime',
    startMs: 0,
    endMs: null,
    gain: 1,
  };
  const rig = await createMusicRig(
    t,
    () => ({
      active: 'gameplay',
      phase,
      production: true,
      program: {
        map: { name: 'de_test', phase: 'live', roundNumber: 6, score: { ct: 3, t: 3 } },
        cursor: { mapEpoch: 1 },
        match: { matchId: 'm1' },
        series: {
          bindingState: 'bound',
          currentMapOrder: 1,
          entrants: { a: { entryId: 'a' }, b: { entryId: 'b' } },
        },
        clock: { phase: 'live', endsInSeconds: 60 },
        status: { context: 'fresh', telemetry: 'fresh', identity: 'matched' },
      } as MusicTruth['program'],
    }),
    {
      hasSource: async (_s, layer) => layer === 'bgm',
      mediaFile: async () => loadedFile,
      loadMedia: async ({ path }) => {
        loadedFile = path;
      },
      mediaStatus: async () => ({ state: mediaState, cursorMs: 0, durationMs: 10_000 }),
      mute: async () => mediaMuted,
      volume: async () => mediaVolume,
      setMute: async ({ muted }) => {
        writes.push('setMute');
        mediaMuted = muted;
      },
      setVolume: async ({ gain }) => {
        writes.push('setVolume');
        mediaVolume = gain;
      },
      controlMedia: async ({ action }) => {
        if (action === 'restart' || action === 'play') mediaState = 'playing';
        else if (action === 'pause') mediaState = 'paused';
        else if (action === 'stop') mediaState = 'stopped';
      },
    },
  );
  rig.store.trackPath = async (id) =>
    id === waitingTrack.id ? '/tmp/waiting.mp3' : '/tmp/halftime.mp3';
  await rig.store.update((s) => {
    s.sources.bgm = 'bgm-uuid';
    s.config.groups.waiting = {
      ...s.config.groups.waiting,
      enabled: true,
      tracks: [waitingTrack],
    };
    s.config.groups.halftime = {
      ...s.config.groups.halftime,
      enabled: true,
      tracks: [halftimeTrack],
    };
  });

  await rig.tick();
  assert.equal(rig.store.state.bgm?.track.id, waitingTrack.id);
  assert.equal(mediaState, 'playing');

  // An external pause is respected for the current phase and never persisted.
  mediaState = 'paused';
  writes.length = 0;
  await rig.tick();
  assert.equal(rig.director.get().held, true);
  assert.equal(rig.store.state.held, false);
  assert.equal(rig.store.state.holdReason, undefined);
  assert.deepEqual(writes, []);

  // The next phase resumes automatic music even while OBS is still paused.
  phase = 'halftime';
  for (let i = 0; i < 6; i++) await rig.tick(1000);
  assert.equal(rig.director.get().held, false);
  assert.equal(mediaState, 'playing');
  assert.equal(rig.store.state.bgm?.track.id, halftimeTrack.id);

  // External mute also yields only for the current phase; the next phase
  // restores the mixer according to Mizar's own mute state.
  mediaMuted = true;
  writes.length = 0;
  await rig.tick();
  assert.equal(rig.director.get().held, true);
  assert.equal(rig.store.state.held, false);
  assert.deepEqual(writes, []);
  phase = 'warmup';
  for (let i = 0; i < 6; i++) await rig.tick(1000);
  assert.equal(rig.director.get().held, false);
  assert.equal(mediaMuted, false);
  assert.equal(mediaState, 'playing');
  assert.equal(rig.store.state.bgm?.track.id, waitingTrack.id);

  // Explicit stop survives further phase changes until resume.
  await rig.director.command('stop');
  assert.equal(rig.store.state.held, true);
  assert.equal(rig.store.state.holdReason, 'stop');
  phase = 'gameplay';
  for (let i = 0; i < 4; i++) await rig.tick(1000);
  assert.equal(rig.director.get().held, true);
  assert.equal(rig.store.state.holdReason, 'stop');
  await rig.director.command('resume');
  assert.equal(rig.store.state.held, false);
  await rig.tick(1000);
  assert.equal(rig.director.get().held, false);
});

test('legacy external hold is released on startup recovery', async (t) => {
  const rig = await createMusicRig(t, () => ({
    active: 'waiting',
    phase: 'prematch',
    production: false,
    program: {
      map: { name: null, phase: null },
      cursor: { mapEpoch: 1 },
      match: null,
      clock: null,
      status: { telemetry: 'fresh' },
    } as MusicTruth['program'],
  }));
  await rig.store.update((s) => {
    s.held = true;
    s.holdReason = 'external';
    s.stingerHeld = true;
  });
  assert.equal(rig.director.get().held, true);
  await rig.tick();
  assert.equal(rig.store.state.held, false);
  assert.equal(rig.store.state.holdReason, undefined);
  assert.equal(rig.store.state.stingerHeld, undefined);
  assert.equal(rig.director.get().held, false);
});

test('music prepares an owned audio-only source idempotently after a lost transform response', async (t) => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mizar-music-prepare-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const store = new MusicStore(directory);
  await store.load();

  const desired = obsDesiredScenes('http://127.0.0.1:3000');
  const scenes = [
    { sceneName: desired[0]!.sceneName, sceneUuid: 'owned-scene' },
    { sceneName: desired[1]!.sceneName, sceneUuid: 'unowned-scene' },
  ];
  let sourceCreated = false;
  let active = false;
  let failTransformOnce = true;
  let transform = { boundsType: 'OBS_BOUNDS_NONE', scaleX: 1, scaleY: 1 };
  const writes: string[] = [];
  const device = createMusicDevice({
    ownershipScope: async () => 'owned-collection',
    managedInputIdentity: async (name) => {
      if (name === scenes[0]!.sceneName) return { uuid: 'owned-scene', kind: 'scene' };
      if (name === '音乐' && sourceCreated) return { uuid: 'owned-bgm', kind: 'ffmpeg_source' };
      return null;
    },
    async call(method, data) {
      switch (method) {
        case 'GetSceneCollectionList':
          return { currentSceneCollectionName: OBS_COLLECTION };
        case 'GetSceneList':
          return { scenes };
        case 'GetInputList':
          return {
            inputs: sourceCreated
              ? [{ inputName: '音乐', inputUuid: 'owned-bgm', inputKind: 'ffmpeg_source' }]
              : [],
          };
        case 'GetOutputList':
          return { outputs: [] };
        case 'CreateInput':
          assert.equal(data?.sceneUuid, 'owned-scene');
          assert.equal(data?.sceneItemEnabled, false);
          assert.equal(sourceCreated, false);
          sourceCreated = true;
          writes.push(method);
          return { inputUuid: 'owned-bgm', sceneItemId: 3 };
        case 'GetSceneItemList':
          assert.equal(data?.sceneUuid, 'owned-scene');
          return {
            sceneItems: [
              {
                sourceUuid: 'owned-bgm',
                sceneItemId: 3,
                sceneItemEnabled: active,
                sceneItemTransform: transform,
              },
            ],
          };
        case 'GetSceneItemTransform':
          return { sceneItemTransform: transform };
        case 'SetSceneItemTransform':
          assert.equal(active, false);
          transform = data?.sceneItemTransform as typeof transform;
          writes.push(method);
          if (failTransformOnce) {
            failTransformOnce = false;
            throw new Error('lost response');
          }
          return {};
        case 'SetSceneItemEnabled':
          assert.deepEqual(transform, { boundsType: 'OBS_BOUNDS_NONE', scaleX: 0, scaleY: 0 });
          active = true;
          writes.push(method);
          return {};
        default:
          throw new Error(`Unexpected OBS call: ${method}`);
      }
    },
  });
  await assert.rejects(
    device.prepareResources(store, 'bgm', () => true),
    /lost response/,
  );
  assert.equal(store.state.sources.bgm, null);
  assert.equal(active, false);

  await device.prepareResources(store, 'bgm', () => true);
  await device.prepareResources(store, 'bgm', () => true);
  assert.equal(active, true);
  assert.equal(store.state.sources.bgm, 'owned-bgm');
  assert.deepEqual(writes, ['CreateInput', 'SetSceneItemTransform', 'SetSceneItemEnabled']);
});
