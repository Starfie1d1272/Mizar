import { AUDIO_KINDS, obsRecordArray } from './audio.js';
import type { ObsAudioPreferences } from './audio-routing.js';
import { OBS_CAPTURE_INPUT, OBS_COLLECTION, obsDesiredScenes } from './desired-state.js';
import { CAPTURE_AUDIO_KINDS } from './managed-audio.js';
import { commentaryWindows, isTeamspeak } from './remote-commentary.js';
import type { ObsAudioBinding } from '@mizar/protocol/obs';
import type { ObsRpc } from './reconcile.js';

const processCapture = 'wasapi_process_output_capture';
const gameWindow = 'Counter-Strike 2:SDL_app:cs2.exe';

export async function ensureAudioInput(
  obs: ObsRpc,
  baseUrl: string,
  inputName: string,
  inputKind: string,
  inputSettings: Record<string, unknown>,
): Promise<{ uuid: string; created: boolean }> {
  if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
    throw new Error('audio_collection_changed');
  const inputs = obsRecordArray((await obs.call('GetInputList')).inputs);
  const existing = inputs.find((input) => input.inputName === inputName);
  if (existing) {
    const owned = await obs.managedInputIdentity?.(inputName);
    if (
      typeof existing.inputUuid !== 'string' ||
      existing.inputKind !== inputKind ||
      owned?.uuid !== existing.inputUuid
    )
      throw new Error('audio_binding_changed');
    return { uuid: existing.inputUuid, created: false };
  }
  const { inputUuid } = await obs.call('CreateInput', {
    sceneName: obsDesiredScenes(baseUrl)[0]!.sceneName,
    inputName,
    inputKind,
    inputSettings,
    sceneItemEnabled: false,
  });
  if (typeof inputUuid !== 'string') throw new Error('audio_source_creation_unknown');
  await obs.call('SetInputAudioMonitorType', {
    inputUuid,
    monitorType: 'OBS_MONITORING_TYPE_NONE',
  });
  return { uuid: inputUuid, created: true };
}

export async function prepareAudioBindings(
  obs: ObsRpc,
  endpoint: string,
  baseUrl: string,
  state: ObsAudioPreferences,
) {
  const inputs = obsRecordArray((await obs.call('GetInputList')).inputs);
  const binding = (inputUuid: string, inputKind: string): ObsAudioBinding => ({
    inputUuid,
    inputKind,
    endpoint,
    collection: OBS_COLLECTION,
  });
  const registered = async (saved: ObsAudioBinding | null, name: string) => {
    if (!saved || saved.collection !== OBS_COLLECTION || saved.endpoint !== endpoint) return null;
    if (inputs.some((it) => it.inputUuid === saved.inputUuid && it.inputKind === saved.inputKind))
      return saved;
    const managed = await obs.managedInputIdentity?.(name);
    if (
      managed &&
      inputs.some((it) => it.inputUuid === managed.uuid && it.inputKind === managed.kind)
    )
      return binding(managed.uuid, managed.kind);
    throw new Error('audio_binding_changed');
  };
  const desktop = await ensureAudioInput(obs, baseUrl, '桌面声音', 'wasapi_output_capture', {
    device_id: 'default',
  });
  const mic = await registered(
    state.mode === 'desktop'
      ? (state.desktopMicrophone ?? state.bindings.microphone)
      : (state.bindings.microphone ?? state.desktopMicrophone),
    '麦克风',
  );
  const createdMic = mic
    ? null
    : await ensureAudioInput(obs, baseUrl, '麦克风', 'wasapi_input_capture', {
        device_id: 'default',
      });
  const microphone = mic ?? binding(createdMic!.uuid, 'wasapi_input_capture');
  const bindings = { ...state.bindings };
  if (state.mode === 'independent') {
    bindings.microphone = microphone;
    bindings.game = await registered(bindings.game, '游戏声音');
    if (!bindings.game) {
      const capture = inputs.find(
        (input) => input.inputName === OBS_CAPTURE_INPUT && input.inputKind === 'game_capture',
      );
      const configured =
        capture &&
        (
          (await obs.call('GetInputSettings', { inputUuid: capture.inputUuid })).inputSettings as
            Record<string, unknown> | undefined
        )?.window;
      const window =
        typeof configured === 'string' && configured.split(':').at(-1)?.toLowerCase() === 'cs2.exe'
          ? configured
          : gameWindow;
      const source = await ensureAudioInput(obs, baseUrl, '游戏声音', processCapture, {
        window,
        priority: 2,
      });
      bindings.game = binding(source.uuid, processCapture);
    }
  }
  return {
    preferences: {
      ...state,
      desktop: binding(desktop.uuid, 'wasapi_output_capture'),
      desktopMicrophone: state.mode === 'desktop' ? microphone : state.desktopMicrophone,
      bindings,
    },
    microphone,
    microphoneDefault: Boolean(createdMic?.created) || (!mic && state.desktopMicrophone === null),
  };
}

/** Resolve only the selected application, a unique TeamSpeak window, or an exact existing UUID. */
export async function resolveCommentary(
  obs: ObsRpc,
  endpoint: string,
  baseUrl: string,
  state: ObsAudioPreferences,
): Promise<{ binding: ObsAudioBinding; window?: string } | null> {
  const preference = state.commentary;
  if (preference.mode === 'disabled') return null;
  if (preference.mode === 'existingInput') {
    if (
      preference.binding.collection !== OBS_COLLECTION ||
      preference.binding.endpoint !== endpoint
    )
      return null;
    const inputs = obsRecordArray((await obs.call('GetInputList')).inputs);
    const input = inputs.find((row) => row.inputUuid === preference.binding.inputUuid);
    const kind = String(input?.inputKind);
    return AUDIO_KINDS.has(kind) || CAPTURE_AUDIO_KINDS.has(kind)
      ? { binding: { ...preference.binding, inputKind: kind } }
      : null;
  }
  const { uuid } = await ensureAudioInput(obs, baseUrl, '其他解说', processCapture, {});
  const windows = await commentaryWindows(obs, uuid);
  const settings = (await obs.call('GetInputSettings', { inputUuid: uuid })).inputSettings as
    Record<string, unknown> | undefined;
  const candidates = windows.filter(({ window }) =>
    preference.mode === 'application' ? window === preference.window : isTeamspeak(window),
  );
  const target =
    candidates.find(({ window }) => window === settings?.window) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (!target) return null;
  return {
    binding: { inputUuid: uuid, inputKind: processCapture, endpoint, collection: OBS_COLLECTION },
    ...(target.window !== settings?.window ? { window: target.window } : {}),
  };
}
