import { assertNoVideoOutput } from './video-transaction.js';
import type { ObsConfigStore } from './config.js';
import type { ObsRpc } from './reconcile.js';
import { OBS_COLLECTION, obsDesiredScenes, obsObjects } from './desired-state.js';
import type {
  MusicDevice,
  MusicDeviceProvider,
  MusicLayer,
  MusicMediaState,
  MusicSourceSetup,
} from '../music/device.js';
import { readMonitorMode, writeMonitorMode } from '../music/monitor-journal.js';

const mediaStates = new Map<unknown, MusicMediaState>([
  ['OBS_MEDIA_STATE_PLAYING', 'playing'],
  ['OBS_MEDIA_STATE_PAUSED', 'paused'],
  ['OBS_MEDIA_STATE_OPENING', 'opening'],
  ['OBS_MEDIA_STATE_BUFFERING', 'buffering'],
  ['OBS_MEDIA_STATE_STOPPED', 'stopped'],
  ['OBS_MEDIA_STATE_ENDED', 'ended'],
  ['OBS_MEDIA_STATE_NONE', 'empty'],
  ['OBS_MEDIA_STATE_ERROR', 'error'],
]);
const mediaMillis = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const mediaSettings = (path: string) => ({
  is_local_file: true,
  local_file: path,
  looping: false,
  restart_on_activate: false,
  close_when_inactive: false,
});

function lostReply(error: unknown): boolean {
  return (
    error instanceof Error && (error.message === 'OBS request timeout' || lostReply(error.cause))
  );
}

const settledMediaAction: Partial<Record<string, readonly string[]>> = {
  play: ['OBS_MEDIA_STATE_PLAYING'],
  pause: ['OBS_MEDIA_STATE_PAUSED'],
  stop: ['OBS_MEDIA_STATE_STOPPED', 'OBS_MEDIA_STATE_ENDED', 'OBS_MEDIA_STATE_NONE'],
};

export function createMusicDevice(obs: ObsRpc, guardedPreparation = false): MusicDevice {
  return {
    async mediaStatus({ sourceId }) {
      const status = await obs.call('GetMediaInputStatus', { inputUuid: sourceId });
      return {
        state: mediaStates.get(status.mediaState) ?? 'unknown',
        cursorMs: mediaMillis(status.mediaCursor),
        durationMs: mediaMillis(status.mediaDuration),
      };
    },
    async volume({ sourceId }) {
      const { inputVolumeMul } = await obs.call('GetInputVolume', { inputUuid: sourceId });
      return typeof inputVolumeMul === 'number' && Number.isFinite(inputVolumeMul)
        ? inputVolumeMul
        : undefined;
    },
    async mute({ sourceId }) {
      const { inputMuted } = await obs.call('GetInputMute', { inputUuid: sourceId });
      return typeof inputMuted === 'boolean' ? inputMuted : undefined;
    },
    async monitorMode({ sourceId }) {
      const { monitorType } = await obs.call('GetInputAudioMonitorType', { inputUuid: sourceId });
      return readMonitorMode(monitorType);
    },
    async mediaFile({ sourceId }) {
      const { inputSettings } = await obs.call('GetInputSettings', { inputUuid: sourceId });
      const path = (inputSettings as { local_file?: unknown } | undefined)?.local_file;
      return typeof path === 'string' ? path : undefined;
    },
    async setVolume({ sourceId, gain }) {
      await obs.call('SetInputVolume', { inputUuid: sourceId, inputVolumeMul: gain });
    },
    async setMute({ sourceId, muted }) {
      await obs.call('SetInputMute', { inputUuid: sourceId, inputMuted: muted });
    },
    async setMonitorMode({ sourceId, mode }, onDispatch) {
      await obs.call(
        'SetInputAudioMonitorType',
        { inputUuid: sourceId, monitorType: writeMonitorMode(mode) },
        onDispatch,
      );
    },
    async setMediaCursor({ sourceId, cursorMs }) {
      await obs.call('SetMediaInputCursor', { inputUuid: sourceId, mediaCursor: cursorMs });
    },
    async loadMedia({ sourceId, path }) {
      try {
        await obs.call('SetInputSettings', {
          inputUuid: sourceId,
          overlay: true,
          inputSettings: mediaSettings(path),
        });
      } catch (error) {
        if (!lostReply(error)) throw error;
        const observed = await obs
          .call('GetInputSettings', { inputUuid: sourceId })
          .catch(() => null);
        const settings = observed?.inputSettings as Record<string, unknown> | undefined;
        if (settings?.local_file !== path || settings.is_local_file !== true) throw error;
      }
    },
    async controlMedia({ sourceId, action }) {
      try {
        await obs.call('TriggerMediaInputAction', {
          inputUuid: sourceId,
          mediaAction: `OBS_WEBSOCKET_MEDIA_INPUT_ACTION_${action.toUpperCase()}`,
        });
      } catch (error) {
        if (!lostReply(error)) throw error;
        const observed = await obs
          .call('GetMediaInputStatus', { inputUuid: sourceId })
          .catch(() => null);
        if (!settledMediaAction[action]?.some((state) => state === observed?.mediaState))
          throw error;
      }
    },
    reportsDispatch: Boolean(obs.reportsDispatch),
    guardWrites: (guard) =>
      createMusicDevice(obs.withMutationGuard?.(guard) ?? obs, guardedPreparation),
    checkCalls: (guard, checkAfter) =>
      createMusicDevice(
        {
          ...obs,
          call: (...args) => {
            guard();
            const result = obs.call(...args);
            return checkAfter
              ? result.then((value) => {
                  guard();
                  return value;
                })
              : result;
          },
        },
        guardedPreparation,
      ),
    ownershipScope: async () => obs.ownershipScope?.(),
    hasSource: async (store, layer, valid) =>
      Boolean(await findMusicInput(obs, store, layer, valid)),
    prepareResources: (store, layer, valid) =>
      prepareMusicResources(obs, store, layer, valid, guardedPreparation),
    async outputsStopped() {
      const stream = await obs.call('GetStreamStatus');
      const record = await obs.call('GetRecordStatus');
      return stream.outputActive === false && record.outputActive === false;
    },
  };
}

export class ObsMusicProvider implements MusicDeviceProvider {
  private readonly unsubscribe: (() => void)[];
  private collectionChanges = 0;
  private closed = false;

  constructor(
    private readonly config: ObsConfigStore,
    onMonitorSettingsChanged: () => void = () => {},
    private readonly obsWritesAllowed?: () => boolean,
  ) {
    const { connection } = config;
    const collectionChanging = () => this.collectionChanges++;
    this.unsubscribe = [
      connection.subscribe('InputAudioMonitorTypeChanged', onMonitorSettingsChanged),
      connection.subscribe('CurrentProfileChanged', onMonitorSettingsChanged),
      connection.subscribe('ready', onMonitorSettingsChanged),
      connection.subscribe('ConnectionClosed', collectionChanging),
      connection.subscribe('CurrentSceneCollectionChanging', collectionChanging),
      connection.subscribe('CurrentSceneCollectionChanged', () => {
        collectionChanging();
        onMonitorSettingsChanged();
      }),
    ];
  }

  get managed(): boolean {
    return this.obsWritesAllowed?.() ?? true;
  }

  get collectionRevision(): number {
    return this.collectionChanges;
  }

  async session<T>(
    run: (device: MusicDevice, epoch: number) => Promise<T>,
    guard?: (rpc: ObsRpc) => ObsRpc,
  ): Promise<T> {
    const { connection } = this.config;
    const assertOwnership = () => {
      if (!guard && this.managed === false) throw new Error('music_cancelled');
    };
    assertOwnership();
    try {
      await connection.connect();
    } catch (error) {
      throw new Error('music_obs_unavailable', { cause: error });
    }
    const { endpoint, epoch } = connection;
    if (!endpoint || !connection.connected) throw new Error('music_obs_unavailable');
    const collection = this.collectionRevision;
    const assertCurrent = () => {
      assertOwnership();
      if (this.closed || collection !== this.collectionRevision) throw new Error('music_cancelled');
      if (!connection.connected || connection.epoch !== epoch)
        throw new Error('music_obs_unavailable');
    };
    const reads = new Map<string, Record<string, unknown>>();
    const rpc = await this.config.managedResources.bind(
      {
        reportsDispatch: true,
        observationContext: () => connection.observationContext(),
        call: async (type, data, onDispatch) => {
          assertCurrent();
          const cacheable =
            data === undefined && (type === 'GetSceneCollectionList' || type === 'GetInputList');
          if (cacheable && reads.has(type)) return reads.get(type)!;
          if (!/^Get[A-Z]/.test(type)) reads.clear();
          try {
            const result = await connection.call(type, data, {
              epoch,
              timeoutMs: 2000,
              ...(onDispatch ? { onDispatch } : {}),
            });
            assertCurrent();
            if (cacheable) reads.set(type, result);
            return result;
          } catch (error) {
            assertCurrent();
            const code = (error as { code?: unknown } | undefined)?.code;
            const failure =
              code === 600
                ? 'music_source_missing'
                : code === 207
                  ? 'music_obs_not_ready'
                  : 'music_playback_failed';
            throw new Error(failure, { cause: error });
          }
        },
      },
      endpoint,
      'http://127.0.0.1:3000',
    );
    return run(createMusicDevice(guard?.(rpc) ?? rpc, guard !== undefined), epoch);
  }

  async close() {
    this.closed = true;
    for (const unsubscribe of this.unsubscribe) unsubscribe();
  }
}

async function findMusicInput(
  obs: ObsRpc,
  store: Pick<MusicSourceSetup, 'state'>,
  layer: MusicLayer,
  valid: () => boolean,
): Promise<string | null> {
  if (!valid()) throw new Error('music_cancelled');
  if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
    throw new Error('music_collection_inactive');
  const uuid = store.state.sources[layer];
  if (!uuid) return null;
  const inputs = (await obs.call('GetInputList')).inputs;
  if (!Array.isArray(inputs)) throw new Error('music_source_conflict');
  const matches = inputs.filter((input) => input.inputUuid === uuid);
  if (!valid()) throw new Error('music_cancelled');
  if (!matches.length) return null;
  if (
    matches.length !== 1 ||
    matches[0].inputKind !== 'ffmpeg_source' ||
    typeof matches[0].inputName !== 'string'
  )
    throw new Error('music_source_conflict');
  return matches[0].inputName;
}

const audioOnlyTransform = { boundsType: 'OBS_BOUNDS_NONE', scaleX: 0, scaleY: 0 };
function isAudioOnlyTransform(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const transform = value as Record<string, unknown>;
  return (
    transform.boundsType === audioOnlyTransform.boundsType &&
    transform.scaleX === 0 &&
    transform.scaleY === 0
  );
}

/** Explicit preparation repairs only resources owned by the current managed collection. */
async function prepareMusicResources(
  obs: ObsRpc,
  store: MusicSourceSetup,
  layer: MusicLayer,
  valid: () => boolean,
  guardedPreparation: boolean,
): Promise<void> {
  const assertCurrent = () => {
    if (!valid()) throw new Error('music_cancelled');
  };
  // The preparation session supplies the write policy for an in-place reset.
  const writer = guardedPreparation ? obs : (obs.withMutationGuard?.(assertCurrent) ?? obs);
  const write: ObsRpc['call'] = async (type, data) => {
    if (!guardedPreparation) await assertNoVideoOutput(obs);
    assertCurrent();
    return writer.call(type, data, assertCurrent);
  };
  assertCurrent();
  if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
    throw new Error('music_collection_inactive');
  const name = layer === 'bgm' ? '音乐' : '音效';
  const registered = await obs.managedInputIdentity?.(name);
  const expected = store.state.sources[layer];
  const inputs = (await obs.call('GetInputList')).inputs;
  const scenes = (await obs.call('GetSceneList')).scenes;
  if (!Array.isArray(inputs) || !Array.isArray(scenes)) throw new Error('music_source_conflict');
  const targets: string[] = [];
  for (const { sceneName } of obsDesiredScenes('http://127.0.0.1:3000')) {
    const scene = scenes.find((item) => item.sceneName === sceneName);
    if (typeof scene?.sceneUuid !== 'string') continue;
    const identity = await obs.managedInputIdentity?.(sceneName);
    if (
      !obs.managedInputIdentity ||
      (identity?.kind === 'scene' && identity.uuid === scene.sceneUuid)
    )
      targets.push(scene.sceneUuid);
  }
  if (!targets.length) throw new Error('music_scenes_missing');

  const known = expected ? inputs.find((input) => input.inputUuid === expected) : undefined;
  const managed = registered
    ? inputs.find((input) => input.inputUuid === registered.uuid)
    : undefined;
  if (
    (known && managed && known !== managed) ||
    (registered && registered.kind !== 'ffmpeg_source')
  )
    throw new Error('music_source_conflict');
  const found = managed ?? known;
  if (
    (found && found.inputKind !== 'ffmpeg_source') ||
    inputs.some((input) => input.inputName === name && input !== found)
  )
    throw new Error('music_source_conflict');

  let uuid: unknown = found?.inputUuid;
  if (found) {
    if (found.inputName !== name)
      await write('SetInputName', { inputUuid: uuid, newInputName: name });
  } else {
    const created = await write('CreateInput', {
      sceneUuid: targets[0],
      inputName: name,
      inputKind: 'ffmpeg_source',
      inputSettings: mediaSettings(''),
      sceneItemEnabled: false,
    });
    uuid = created.inputUuid;
  }
  if (typeof uuid !== 'string') throw new Error('music_obs_version');

  for (const sceneUuid of targets) {
    assertCurrent();
    const { sceneItems } = await obs.call('GetSceneItemList', { sceneUuid });
    if (!Array.isArray(sceneItems)) throw new Error('music_source_conflict');
    const matches = obsObjects(sceneItems).filter((item) => item.sourceUuid === uuid);
    if (matches.length > 1) throw new Error('music_source_conflict');
    const item = matches[0];
    const sceneItemId =
      item?.sceneItemId ??
      (await write('CreateSceneItem', { sceneUuid, sourceUuid: uuid, sceneItemEnabled: false }))
        .sceneItemId;
    if (typeof sceneItemId !== 'number' || !Number.isInteger(sceneItemId))
      throw new Error('music_source_conflict');
    const ref = { sceneUuid, sceneItemId };
    const transform =
      item?.sceneItemTransform ??
      (item && (await obs.call('GetSceneItemTransform', ref)).sceneItemTransform);
    if (!isAudioOnlyTransform(transform)) {
      await write('SetSceneItemTransform', { ...ref, sceneItemTransform: audioOnlyTransform });
      // OBS can report success before the actual transform is observed. Keep an
      // incomplete item disabled so media with album art never reaches Program.
      if (!isAudioOnlyTransform((await obs.call('GetSceneItemTransform', ref)).sceneItemTransform))
        throw new Error('music_source_conflict');
    }
    if (item?.sceneItemEnabled !== true)
      await write('SetSceneItemEnabled', { ...ref, sceneItemEnabled: true });
  }
  assertCurrent();
  if (expected !== uuid) {
    const inputUuid = uuid;
    await store.commitSourceReplacement(layer, (state) => {
      state.sources[layer] = inputUuid;
    });
  }
}
