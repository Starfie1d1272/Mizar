import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'vitest';
import { ObsAudioCoordinator } from '../src/obs/audio-coordinator.js';
import { ObsAudioRouting } from '../src/obs/audio-routing.js';
import { ObsConfigStore } from '../src/obs/config.js';
import { OBS_COLLECTION, obsDesiredScenes, obsSceneName } from '../src/obs/desired-state.js';
import { reconcileManagedAudio } from '../src/obs/managed-audio.js';
import type { ObsRpc } from '../src/obs/reconcile.js';

const baseUrl = 'http://127.0.0.1:3000';
const endpoint = 'ws://127.0.0.1:4455';
const scenes = obsDesiredScenes(baseUrl).map(({ sceneName }) => sceneName);
type SceneItem = {
  sourceUuid: string;
  sourceName: string;
  sceneItemId: number;
  sceneItemEnabled: boolean;
  isGroup?: boolean;
};

function audioGraph(captureKind = 'game_capture') {
  const inputs = [
    ['desktop', '桌面声音', 'wasapi_output_capture'],
    ['game', '游戏声音', 'wasapi_process_output_capture'],
    ['commentary', '其他解说', 'wasapi_process_output_capture'],
    ['mic', '麦克风', 'wasapi_input_capture'],
    ['capture', '游戏画面', captureKind],
  ].map(([inputUuid, inputName, inputKind]) => ({
    inputUuid: inputUuid!,
    inputName: inputName!,
    inputKind: inputKind!,
  }));
  const sceneItems = new Map<string, SceneItem[]>(
    scenes.map((name) => [
      name,
      inputs.map(({ inputName, inputUuid }, index) => ({
        sourceUuid: inputUuid,
        sourceName: inputName,
        sceneItemId: index,
        sceneItemEnabled: ['desktop', 'capture'].includes(inputUuid),
      })),
    ]),
  );
  const groups = new Map<string, SceneItem[]>();
  const calls: string[] = [];
  let captureAudio: boolean | undefined = false;
  let failed: 'lost-response' | 'ignored' | undefined;
  const obs: ObsRpc = {
    managedInputIdentity: async (name) => {
      const input = inputs.find(({ inputName }) => inputName === name);
      return input ? { uuid: input.inputUuid, kind: input.inputKind } : null;
    },
    call: async (type, data) => {
      const scene = String(data?.sceneName);
      switch (type) {
        case 'GetVersion':
          return {
            availableRequests: [
              'GetInputList',
              'GetInputSettings',
              'GetSceneCollectionList',
              'GetSpecialInputs',
              'GetSceneList',
              'GetSceneItemList',
            ],
          };
        case 'GetSceneCollectionList':
          return { currentSceneCollectionName: OBS_COLLECTION };
        case 'GetInputList':
          return { inputs };
        case 'GetSceneList':
          return { scenes: [...sceneItems.keys()].map((sceneName) => ({ sceneName })) };
        case 'GetCurrentProgramScene':
          return { currentProgramSceneName: scenes[0] };
        case 'GetSpecialInputs':
          return {};
        case 'GetInputPropertiesListPropertyItems':
          return {
            propertyItems: [
              { itemValue: 'Caster:Window:caster.exe', itemName: 'Caster', itemEnabled: true },
            ],
          };
        case 'GetInputSettings':
          assert.equal(data?.inputUuid, 'capture');
          calls.push(`read:capture:${captureAudio}`);
          return { inputSettings: { capture_audio: captureAudio } };
        case 'GetInputDefaultSettings':
          return { defaultInputSettings: {} };
        case 'SetInputSettings':
          assert.equal(data?.inputUuid, 'capture');
          captureAudio = (data?.inputSettings as { capture_audio: boolean }).capture_audio;
          calls.push(`set:capture:${captureAudio}`);
          return {};
        case 'GetSceneItemList':
          calls.push(`read:${scene}:${sceneItems.get(scene)![0]!.sceneItemEnabled}`);
          return { sceneItems: structuredClone(sceneItems.get(scene)) };
        case 'GetGroupSceneItemList':
          return { sceneItems: structuredClone(groups.get(scene)) };
        case 'SetSceneItemEnabled': {
          const item = sceneItems
            .get(scene)!
            .find(({ sceneItemId }) => sceneItemId === data?.sceneItemId)!;
          const enabled = Boolean(data?.sceneItemEnabled);
          calls.push(`set:${item.sourceUuid}:${enabled}`);
          if (failed !== 'ignored') item.sceneItemEnabled = enabled;
          if (failed === 'lost-response') throw new Error('OBS request timeout');
          return {};
        }
        default:
          throw new Error(`unexpected OBS request: ${type}`);
      }
    },
  };
  return {
    obs,
    calls,
    sceneItems,
    groups,
    inputs,
    fail: (value: typeof failed) => {
      failed = value;
    },
    setCaptureAudio: (value: boolean | undefined) => {
      captureAudio = value;
    },
  };
}

async function audioCoordinator(t: TestContext, obs: ObsRpc) {
  const directory = await mkdtemp(join(tmpdir(), 'mizar-mode-switch-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const configStore = new ObsConfigStore(join(directory, 'obs.json'));
  t.onTestFinished(() => configStore.connection.close());
  const path = join(directory, 'obs.json.audio-routing.json');
  const routing = new ObsAudioRouting(path);
  let recoveryRequests = 0;
  const coordinator = (audioRouting: ObsAudioRouting) =>
    new ObsAudioCoordinator({
      configStore,
      audioRouting,
      browserBaseUrl: baseUrl,
      diagnostic: () => {},
      observe: (read) => read(),
      serial: (run) => run(),
      configurationMutation: (run) => run(),
      withObs: (run) => run(obs, endpoint),
      withReadObs: (run) => run(obs, endpoint),
      observationValidity: () => () => true,
      requestRecovery: () => {
        recoveryRequests++;
      },
    });
  return { path, routing, coordinator, recoveryRequests: () => recoveryRequests };
}

test('closes and confirms each old audio path before enabling the target, in both modes', async () => {
  const rig = audioGraph();
  const independent = { game: 'game', commentary: 'commentary', microphone: 'mic' };
  const desktop = { desktop: 'desktop', microphone: 'mic' };
  await reconcileManagedAudio(rig.obs, baseUrl, independent);
  const firstGame = rig.calls.indexOf('set:game:true');
  assert(firstGame > rig.calls.lastIndexOf('set:desktop:false'));
  for (const name of scenes) {
    const checked = rig.calls.indexOf(`read:${name}:false`);
    assert(checked > rig.calls.lastIndexOf('set:desktop:false') && checked < firstGame);
  }
  assert(rig.sceneItems.get(scenes[0]!)?.[3]?.sceneItemEnabled === false);

  rig.calls.length = 0;
  rig.setCaptureAudio(true);
  await reconcileManagedAudio(rig.obs, baseUrl, desktop);
  const firstDesktop = rig.calls.indexOf('set:desktop:true');
  assert(firstDesktop > rig.calls.lastIndexOf('set:game:false'));
  assert(firstDesktop > rig.calls.lastIndexOf('set:commentary:false'));
  assert(firstDesktop > rig.calls.indexOf('read:capture:false'));
  assert(rig.sceneItems.get(scenes[0]!)?.[4]?.sceneItemEnabled === true);

  rig.calls.length = 0;
  await reconcileManagedAudio(rig.obs, baseUrl, desktop);
  assert(!rig.calls.some((call) => call.startsWith('set:')));
});

test('holds the new path on uncertain close and converges from OBS state on retry', async () => {
  const rig = audioGraph();
  const target = { game: 'game', commentary: 'commentary', microphone: 'mic' };
  rig.fail('ignored');
  await assert.rejects(
    reconcileManagedAudio(rig.obs, baseUrl, target),
    /audio_old_path_unconfirmed/,
  );
  assert(!rig.calls.includes('set:game:true'));
  rig.fail('lost-response');
  await assert.rejects(reconcileManagedAudio(rig.obs, baseUrl, target), /OBS request timeout/);
  assert(!rig.calls.includes('set:game:true'));
  rig.fail(undefined);
  await reconcileManagedAudio(rig.obs, baseUrl, target, true);
  for (const items of rig.sceneItems.values()) {
    assert.equal(items[0]!.sceneItemEnabled, false);
    assert.equal(items[1]!.sceneItemEnabled, true);
    assert.equal(items[2]!.sceneItemEnabled, true);
    assert.equal(items[3]!.sceneItemEnabled, true);
  }
});

test('rejects a disabled window capture binding before turning off desktop audio', async () => {
  const rig = audioGraph('window_capture');
  rig.sceneItems.get(obsSceneName('gameplay'))![4]!.sceneItemEnabled = false;
  await assert.rejects(
    reconcileManagedAudio(rig.obs, baseUrl, { commentary: 'capture', microphone: 'mic' }),
    /audio_selection_changed/,
  );
  assert(!rig.calls.some((call) => call.startsWith('set:')));
  assert([...rig.sceneItems.values()].every(([desktop]) => desktop?.sceneItemEnabled));
});

test('preflights before saving a mode and recovers the saved mode after a write failure', async (t) => {
  const rig = audioGraph();
  const { path, routing, coordinator, recoveryRequests } = await audioCoordinator(t, rig.obs);
  const initial = await routing.preferences();
  const saved = await routing.save(initial, { ...initial, commentary: { mode: 'disabled' } });
  const before = await readFile(path.replace(/\.json$/, '.v2.json'), 'utf8');
  const audio = coordinator(routing);
  rig.setCaptureAudio(undefined);
  await assert.rejects(
    audio.switchAudioMode(saved.revision, 'independent'),
    /audio_response_unknown/,
  );
  assert.equal(await readFile(path.replace(/\.json$/, '.v2.json'), 'utf8'), before);
  assert.equal(recoveryRequests(), 0);
  assert(!rig.calls.some((call) => call.startsWith('set:')));

  rig.setCaptureAudio(false);
  rig.fail('lost-response');
  await assert.rejects(audio.switchAudioMode(saved.revision, 'independent'), /OBS request timeout/);
  assert.equal((await new ObsAudioRouting(path).preferences()).mode, 'independent');
  assert.equal(audio.warningSnapshot().setup?.code, 'audio_mode_pending');
  assert.equal(recoveryRequests(), 1);

  rig.fail(undefined);
  assert.equal(await audio.recoverCommentary(rig.obs, endpoint), true);
  assert.equal(audio.warningSnapshot().setup, undefined);
  assert(
    [...rig.sceneItems.values()].every(
      ([desktop, game]) => !desktop?.sceneItemEnabled && game?.sceneItemEnabled,
    ),
  );

  const applications = await audio.listCommentaryApplications();
  assert.equal(applications.candidates[0]?.label, 'Caster');
  assert.deepEqual(await audio.listCommentaryApplications(), applications);
  const selected = await audio.selectCommentaryApplication(
    applications.candidates[0]!.uuid,
    applications.revision,
  );
  assert.deepEqual(selected.preference, {
    mode: 'application',
    window: 'Caster:Window:caster.exe',
  });
});

test('shared and duplicate paths, and unknown capture audio, reject before saving a mode', async (t) => {
  const rig = audioGraph();
  const { path, routing, coordinator, recoveryRequests } = await audioCoordinator(t, rig.obs);
  const initial = await routing.preferences();
  const saved = await routing.save(initial, { ...initial, commentary: { mode: 'disabled' } });
  const audio = coordinator(routing);
  const before = await readFile(path.replace(/\.json$/, '.v2.json'), 'utf8');
  const reject = async (error: RegExp) => {
    await assert.rejects(audio.switchAudioMode(saved.revision, 'independent'), error);
    assert.equal(await readFile(path.replace(/\.json$/, '.v2.json'), 'utf8'), before);
    assert(!rig.calls.some((call) => call.startsWith('set:')));
    assert.equal(recoveryRequests(), 0);
  };
  const managed = rig.sceneItems.get(obsSceneName('gameplay'))!;
  const groupItem = {
    sourceUuid: 'shared',
    sourceName: '共享分组',
    sceneItemId: 10,
    sceneItemEnabled: true,
    isGroup: true,
  };
  rig.groups.set(groupItem.sourceName, [managed[0]!]);
  rig.sceneItems.set('个人', [groupItem]);
  managed.push(groupItem);
  await reject(/audio_nested_shared_path/);
  managed.pop();

  managed.push({ ...managed[1]!, sceneItemId: 10 });
  await reject(/audio_duplicate_path/);
  managed.pop();

  rig.setCaptureAudio(true);
  rig.sceneItems.set('个人', [managed[4]!]);
  await reject(/audio_nested_shared_path/);
  rig.setCaptureAudio(undefined);
  await reject(/audio_response_unknown/);
});

test('a restarted coordinator recovers desktop mixing from disk with no in-memory warning', async (t) => {
  const rig = audioGraph();
  rig.inputs.splice(2, 1);
  for (const items of rig.sceneItems.values()) items.splice(2, 1);
  const { path, routing, coordinator } = await audioCoordinator(t, rig.obs);
  const initial = await routing.preferences();
  const independent = await routing.save(initial, {
    ...initial,
    mode: 'independent',
  });
  await reconcileManagedAudio(rig.obs, baseUrl, { game: 'game', microphone: 'mic' });
  rig.fail('lost-response');
  await assert.rejects(
    coordinator(routing).switchAudioMode(independent.revision, 'desktop'),
    /OBS request timeout/,
  );

  const restartedRouting = new ObsAudioRouting(path);
  assert.equal((await restartedRouting.preferences()).mode, 'desktop');
  const restarted = coordinator(restartedRouting);
  assert.deepEqual(restarted.warningSnapshot(), {});
  rig.fail(undefined);
  assert.equal(await restarted.recoverCommentary(rig.obs, endpoint), true);
  assert(
    [...rig.sceneItems.values()].every(
      ([desktop, game]) => desktop?.sceneItemEnabled && !game?.sceneItemEnabled,
    ),
  );
  rig.calls.length = 0;
  assert.equal(await restarted.recoverCommentary(rig.obs, endpoint), true);
  assert(!rig.calls.some((call) => call.startsWith('set:')));
});

test('merges the old commentary preference once and saves only current preference fields', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-obs-audio-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'obs.json.audio-routing.json');
  const commentaryPath = join(dir, 'obs.json.commentary.json');
  const revision = randomUUID();
  const game = {
    endpoint,
    collection: OBS_COLLECTION,
    inputUuid: 'game',
    inputKind: 'wasapi_process_output_capture',
  };
  const commentary = { mode: 'application', window: 'Caster:Window:caster.exe' };
  await writeFile(
    path,
    JSON.stringify({
      revision,
      desktop: null,
      bindings: { game, remoteCommentary: null, microphone: null },
      transition: { targetDesktop: {} },
      waitingIndependent: { id: 'old' },
      collectionTransfer: { id: 'old' },
    }),
  );
  await writeFile(
    commentaryPath,
    JSON.stringify({ revision: randomUUID(), preference: commentary }),
  );
  const routing = new ObsAudioRouting(path);
  const upgraded = await routing.preferences();
  assert.equal(upgraded.revision, revision);
  assert.equal(upgraded.mode, 'independent');
  assert.deepEqual(upgraded.commentary, commentary);
  assert.deepEqual(upgraded.bindings.game, game);
  await routing.save(upgraded, upgraded);
  assert.deepEqual(
    Object.keys(JSON.parse(await readFile(path.replace(/\.json$/, '.v2.json'), 'utf8'))).sort(),
    [
      'bindings',
      'commentary',
      'desktop',
      'desktopMicrophone',
      'mode',
      'preferredMicrophone',
      'revision',
      'schemaVersion',
    ],
  );
  await writeFile(commentaryPath, 'obsolete');
  const reloaded = await new ObsAudioRouting(path).preferences();
  assert.deepEqual(reloaded.commentary, commentary);
  assert.deepEqual(reloaded.bindings.game, game);
  const routingStatus = await new ObsAudioRouting(path).read(
    {
      managedInputIdentity: async (name) =>
        name === '游戏声音' ? { uuid: 'owned-game', kind: game.inputKind } : null,
      call: async (type) => {
        if (type === 'GetSceneCollectionList')
          return { currentSceneCollectionName: OBS_COLLECTION };
        if (type === 'GetInputList')
          return {
            inputs: [
              { inputUuid: 'game', inputKind: game.inputKind, inputName: '用户的游戏捕获' },
              { inputUuid: 'owned-game', inputKind: game.inputKind, inputName: '游戏声音' },
            ],
          };
        throw new Error(`unexpected OBS request: ${type}`);
      },
    },
    endpoint,
  );
  assert.equal(routingStatus.bindings.game?.valid, false);
  assert.deepEqual(
    routingStatus.candidates.map(({ uuid }) => uuid),
    ['owned-game'],
  );
});
