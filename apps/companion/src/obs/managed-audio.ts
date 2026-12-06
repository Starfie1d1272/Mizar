import { AUDIO_KINDS, assertManagedGlobalAudioSilent, obsRecordArray } from './audio.js';
import { inspectAudioSceneGraph } from './audio-scene-graph.js';
import {
  OBS_CAPTURE_INPUT,
  OBS_COLLECTION,
  obsDesiredScenes,
  obsSceneName,
} from './desired-state.js';
import type { ObsRpc } from './reconcile.js';

export const CAPTURE_AUDIO_KINDS = new Set(['game_capture', 'window_capture']);

type AudioTarget = { desktop?: string; game?: string; commentary?: string; microphone: string };

export async function preflightManagedAudio(
  obs: ObsRpc,
  baseUrl: string,
  mode: 'desktop' | 'independent',
  target: Partial<AudioTarget>,
  commentaryWindowInputUuid?: string,
  microphoneDefault = false,
) {
  if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
    throw new Error('audio_collection_changed');
  const inputs = obsRecordArray((await obs.call('GetInputList')).inputs);
  await assertManagedGlobalAudioSilent(obs);
  const sceneNames = obsDesiredScenes(baseUrl).map((scene) => scene.sceneName);
  const graph = await inspectAudioSceneGraph(obs, sceneNames);
  const ids = Object.values(target).filter((uuid): uuid is string => typeof uuid === 'string');
  if (new Set(ids).size !== ids.length) throw new Error('audio_binding_duplicate');
  const wanted = ids.map((uuid) => {
    const input = inputs.find((row) => row.inputUuid === uuid);
    if (
      !input ||
      typeof input.inputName !== 'string' ||
      (!AUDIO_KINDS.has(String(input.inputKind)) &&
        !CAPTURE_AUDIO_KINDS.has(String(input.inputKind)))
    )
      throw new Error('audio_selection_changed');
    return {
      uuid,
      name: input.inputName,
      visual: CAPTURE_AUDIO_KINDS.has(String(input.inputKind)),
    };
  });
  for (const { uuid, visual } of wanted) {
    if (
      visual &&
      !graph.some(
        ({ activeManagedRoots, items }) =>
          activeManagedRoots.has(obsSceneName('gameplay')) &&
          items.some((item) => item.sourceUuid === uuid && item.sceneItemEnabled),
      )
    )
      throw new Error('audio_selection_changed');
  }

  const direct = graph.filter(
    (container) => !container.group && sceneNames.includes(container.name),
  );
  const micState = (items: (typeof direct)[number]['items']) =>
    items.find((item) => item.sourceUuid === target.microphone)?.sceneItemEnabled;
  const currentScene = (await obs.call('GetCurrentProgramScene')).currentProgramSceneName;
  const active = direct.find((container) => container.name === currentScene);
  const microphoneEnabled =
    microphoneDefault ||
    ((active && micState(active.items)) ??
      direct.map(({ items }) => micState(items)).find((enabled) => enabled !== undefined) ??
      false);

  const managedIdentities = obs.managedInputIdentity
    ? new Set(
        (
          await Promise.all(
            [OBS_CAPTURE_INPUT, '桌面声音', '麦克风', '游戏声音', '其他解说'].map((name) =>
              obs.managedInputIdentity!(name),
            ),
          )
        ).flatMap((role) => (role ? [role.uuid] : [])),
      )
    : new Set(inputs.map((row) => row.inputUuid));
  const audioById = new Map(
    inputs
      .filter((row) => managedIdentities.has(row.inputUuid))
      .map((row) => [row.inputUuid, row.inputKind]),
  );
  const off = graph.flatMap((container) => {
    if (!container.managedRoots.size) return [];
    const root = direct.includes(container);
    return container.items
      .filter((item) => {
        if (!item.sceneItemEnabled || !AUDIO_KINDS.has(String(audioById.get(item.sourceUuid))))
          return false;
        const disable =
          !root ||
          !ids.includes(item.sourceUuid) ||
          item.sourceUuid === commentaryWindowInputUuid ||
          (item.sourceUuid === target.microphone && !microphoneEnabled);
        if (disable && container.otherRoots.size) throw new Error('audio_nested_shared_path');
        return disable;
      })
      .map((item) => ({ container, item }));
  });
  for (const container of direct) {
    if (container.otherRoots.size) throw new Error('audio_nested_shared_path');
    for (const uuid of ids)
      if (container.items.filter((item) => item.sourceUuid === uuid).length > 1)
        throw new Error('audio_duplicate_path');
  }

  const captures: { inputUuid: string; wanted: boolean; read: () => Promise<boolean> }[] = [];
  for (const input of inputs) {
    if (
      !managedIdentities.has(input.inputUuid) ||
      !CAPTURE_AUDIO_KINDS.has(String(input.inputKind)) ||
      typeof input.inputUuid !== 'string'
    )
      continue;
    // Changing capture_audio applies to the source everywhere, including nested references.
    const inputUuid = input.inputUuid;
    const uses = graph.filter((container) =>
      container.items.some((item) => item.sourceUuid === inputUuid),
    );
    if (!uses.some(({ managedRoots }) => managedRoots.size)) continue;
    const wanted = mode === 'independent' && ids.includes(inputUuid);
    const read = async () => {
      const value = (await obs.call('GetInputSettings', { inputUuid })).inputSettings as
        Record<string, unknown> | undefined;
      if (!value) throw new Error('audio_response_unknown');
      const enabled =
        value.capture_audio === undefined
          ? (
              (await obs.call('GetInputDefaultSettings', { inputKind: input.inputKind }))
                .defaultInputSettings as Record<string, unknown> | undefined
            )?.capture_audio
          : value.capture_audio;
      if (typeof enabled !== 'boolean') throw new Error('audio_response_unknown');
      return enabled;
    };
    const before = await read();
    if (before === wanted) continue;
    if (uses.some(({ otherRoots }) => otherRoots.size)) throw new Error('audio_nested_shared_path');
    captures.push({ inputUuid, wanted, read });
  }
  return { direct, wanted, microphoneEnabled, off, captures };
}

/** Close and verify all competing paths before opening any target path. */
export async function reconcileManagedAudio(
  obs: ObsRpc,
  baseUrl: string,
  target: AudioTarget,
  microphoneDefault = false,
  commentaryWindow?: { inputUuid: string; window: string },
  createdDuringRepair?: ReadonlySet<string>,
): Promise<void> {
  const { direct, wanted, microphoneEnabled, off, captures } = await preflightManagedAudio(
    obs,
    baseUrl,
    target.desktop ? 'desktop' : 'independent',
    target,
    commentaryWindow?.inputUuid,
    microphoneDefault,
  );
  if (
    createdDuringRepair &&
    (captures.length || off.some(({ item }) => !createdDuringRepair.has(item.sourceUuid)))
  ) {
    throw new Error('audio_mode_needs_operator');
  }
  const setCapture = async ({ inputUuid, wanted, read }: (typeof captures)[number]) => {
    await obs.call('SetInputSettings', {
      inputUuid,
      inputSettings: { capture_audio: wanted },
      overlay: true,
    });
    if ((await read()) !== wanted) throw new Error('audio_capture_path_unconfirmed');
  };
  for (const { container, item } of off) {
    await obs.call('SetSceneItemEnabled', {
      sceneName: container.name,
      sceneItemId: item.sceneItemId,
      sceneItemEnabled: false,
    });
  }
  for (const container of new Set(off.map(({ container }) => container))) {
    const rows = obsRecordArray(
      (
        await obs.call(container.group ? 'GetGroupSceneItemList' : 'GetSceneItemList', {
          sceneName: container.name,
        })
      ).sceneItems,
    );
    if (
      off.some(
        ({ container: owner, item }) =>
          owner === container &&
          !rows.some(
            (row) =>
              row.sceneItemId === item.sceneItemId &&
              row.sourceUuid === item.sourceUuid &&
              row.sceneItemEnabled === false,
          ),
      )
    )
      throw new Error('audio_old_path_unconfirmed');
  }
  for (const capture of captures.filter(({ wanted }) => !wanted)) await setCapture(capture);
  await assertManagedGlobalAudioSilent(obs);

  if (commentaryWindow) {
    const { inputUuid, window } = commentaryWindow;
    await obs.call('SetInputSettings', {
      inputUuid,
      inputSettings: { window, priority: 2 },
      overlay: true,
    });
  }
  for (const capture of captures.filter(({ wanted }) => wanted)) await setCapture(capture);
  for (const container of direct) {
    for (const { uuid, name, visual } of wanted) {
      if (visual) continue;
      const enabled = uuid !== target.microphone || microphoneEnabled;
      const item = container.items.find((row) => row.sourceUuid === uuid);
      if (!item) {
        await obs.call('CreateSceneItem', {
          sceneName: container.name,
          sourceName: name,
          sceneItemEnabled: enabled,
        });
      } else if (
        enabled &&
        (!createdDuringRepair || createdDuringRepair.has(uuid)) &&
        (!item.sceneItemEnabled || uuid === commentaryWindow?.inputUuid)
      ) {
        await obs.call('SetSceneItemEnabled', {
          sceneName: container.name,
          sceneItemId: item.sceneItemId,
          sceneItemEnabled: true,
        });
      }
    }
  }
}
