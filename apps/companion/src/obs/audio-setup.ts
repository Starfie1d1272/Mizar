import { AUDIO_KINDS, obsRecordArray } from './audio.js';
import type { ObsAudioPreferences } from './audio-routing.js';
import { OBS_CAPTURE_INPUT, OBS_COLLECTION, obsDesiredScenes } from './desired-state.js';
import { CAPTURE_AUDIO_KINDS } from './managed-audio.js';
import { commentaryWindows, isTeamspeak } from './remote-commentary.js';
import type { ObsAudioBinding } from '@mizar/protocol/obs';
import type { ObsRpc } from './reconcile.js';

const processCapture = 'wasapi_process_output_capture';
const desktopRole = ['桌面声音', 'wasapi_output_capture'] as const;
const microphoneRole = ['麦克风', 'wasapi_input_capture'] as const;
const gameRole = ['游戏声音', processCapture] as const;
const commentaryInput = '其他解说';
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

export async function planAudioBindings(
  obs: ObsRpc,
  endpoint: string,
  state: ObsAudioPreferences,
  reset = false,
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
    if (reset || (managed?.uuid === saved.inputUuid && managed.kind === saved.inputKind))
      return null;
    throw new Error('audio_binding_changed');
  };
  const managed = async ([name, kind]: readonly [string, string]) => {
    const existing = inputs.find((input) => input.inputName === name);
    if (!existing) return null;
    const role = await obs.managedInputIdentity?.(name);
    if (
      !role ||
      role.uuid !== existing.inputUuid ||
      role.kind !== kind ||
      existing.inputKind !== kind
    )
      throw new Error('audio_binding_changed');
    return binding(role.uuid, kind);
  };
  const desktop = await managed(desktopRole);
  const savedMicrophone = await registered(
    state.mode === 'desktop'
      ? (state.desktopMicrophone ?? state.bindings.microphone)
      : (state.bindings.microphone ?? state.desktopMicrophone),
    '麦克风',
  );
  const microphone = savedMicrophone ?? (await managed(microphoneRole));
  const game =
    state.mode === 'independent'
      ? ((await registered(state.bindings.game, '游戏声音')) ?? (await managed(gameRole)))
      : null;
  const capture =
    !game && state.mode === 'independent'
      ? inputs.find(
          (input) => input.inputName === OBS_CAPTURE_INPUT && input.inputKind === 'game_capture',
        )
      : undefined;
  const configured = capture
    ? (
        (await obs.call('GetInputSettings', { inputUuid: capture.inputUuid })).inputSettings as
          Record<string, unknown> | undefined
      )?.window
    : undefined;
  const window =
    typeof configured === 'string' && configured.split(':').at(-1)?.toLowerCase() === 'cs2.exe'
      ? configured
      : gameWindow;

  return {
    desktop,
    microphone,
    game,
    async prepare(baseUrl: string) {
      const create = async (
        [name, kind]: readonly [string, string],
        settings: Record<string, unknown>,
      ) => {
        const { uuid } = await ensureAudioInput(obs, baseUrl, name, kind, settings);
        return binding(uuid, kind);
      };
      const desktopInput = desktop ?? (await create(desktopRole, { device_id: 'default' }));
      const mic = microphone ?? (await create(microphoneRole, { device_id: 'default' }));
      const bindings = { ...state.bindings };
      if (state.mode === 'independent') {
        bindings.microphone = mic;
        bindings.game = game ?? (await create(gameRole, { window, priority: 2 }));
      }
      return {
        preferences: {
          ...state,
          desktop: desktopInput,
          desktopMicrophone: state.mode === 'desktop' ? mic : state.desktopMicrophone,
          bindings,
        },
        microphone: mic,
        microphoneDefault: !microphone || (!savedMicrophone && state.desktopMicrophone === null),
      };
    },
  };
}

/** Resolve only the selected application, a unique TeamSpeak window, or an exact existing UUID. */
export async function resolveCommentary(
  obs: ObsRpc,
  endpoint: string,
  state: ObsAudioPreferences,
): Promise<
  { binding: ObsAudioBinding; window?: string } | { binding: null; window: string } | null
> {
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
  const inputs = obsRecordArray((await obs.call('GetInputList')).inputs);
  const ownedProcessSource = async (name: string) => {
    const role = await obs.managedInputIdentity?.(name);
    const input = inputs.find((input) => input.inputName === name);
    if (!input) return undefined;
    if (
      !role ||
      role.kind !== processCapture ||
      input.inputUuid !== role.uuid ||
      input.inputKind !== role.kind
    )
      throw new Error('audio_binding_changed');
    return role.uuid;
  };
  const uuid = await ownedProcessSource(commentaryInput);
  // A previously prepared desktop collection may not have a process source yet.
  const probe = uuid ?? (await ownedProcessSource(gameRole[0]));
  const capture = !probe ? await obs.managedInputIdentity?.(OBS_CAPTURE_INPUT) : undefined;
  const source =
    probe ??
    (capture?.kind === 'game_capture' &&
    inputs.some((input) => input.inputUuid === capture.uuid && input.inputKind === capture.kind)
      ? capture.uuid
      : undefined);
  if (!source) return null;
  const windows = await commentaryWindows(obs, source);
  const settings = uuid
    ? ((await obs.call('GetInputSettings', { inputUuid: uuid })).inputSettings as
        Record<string, unknown> | undefined)
    : undefined;
  const candidates = windows.filter(({ window }) =>
    preference.mode === 'application' ? window === preference.window : isTeamspeak(window),
  );
  const target =
    candidates.find(({ window }) => window === settings?.window) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (!target) return null;
  if (!uuid) return { binding: null, window: target.window };
  return {
    binding: { inputUuid: uuid, inputKind: processCapture, endpoint, collection: OBS_COLLECTION },
    ...(target.window !== settings?.window ? { window: target.window } : {}),
  };
}
