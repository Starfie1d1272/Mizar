import type { FastifyInstance } from 'fastify';
import { ObsConfigStore } from './config.js';
import { ObsAudioRouting } from './audio-routing.js';
import { GameAudioController } from './audio-policy-controller.js';
import { ObsAdapter, obsErrorEvidence } from './adapter.js';
import { ObsVideoTransaction } from './video-transaction.js';
import { ObsCaptureWarmup } from './capture-warmup.js';

export function createObsRuntime(
  app: FastifyInstance,
  options: { configPath: string | undefined; httpOrigin: string; appVersion: string },
) {
  const { configPath } = options;
  if (configPath === undefined)
    return {
      configStore: undefined,
      adapter: undefined,
      gameAudio: undefined,
      audioRouting: undefined,
      confirmStartup: undefined,
    };
  const configStore = new ObsConfigStore(configPath);
  const audioRouting = new ObsAudioRouting(`${configPath}.audio-routing.json`);
  const adapter = new ObsAdapter(
    configStore,
    options.httpOrigin,
    (stage, error) =>
      app.log.warn(
        { event: 'obs', stage, result: 'failure', diagnostic: { error } },
        'OBS request failed',
      ),
    audioRouting,
    new ObsVideoTransaction(`${configPath}.video-transaction.json`),
    new ObsCaptureWarmup(),
    options.appVersion,
  );
  const gameAudio = configPath
    ? new GameAudioController(
        audioRouting,
        configStore,
        `${configPath}.game-audio.json`,
        () => adapter.collectionState === 'managed',
      )
    : undefined;
  if (gameAudio)
    app.addHook('onReady', async () => {
      await gameAudio
        .load()
        .catch((error) => app.log.error({ err: error }, '游戏音频策略加载失败'));
    });
  const connection = configStore.connection;
  const stopEvidence = [
    connection.subscribe('CurrentSceneCollectionChanging', ({ sceneCollectionName }) =>
      app.log.info(
        {
          stage: 'obs_collection_change',
          phase: 'changing',
          collection: sceneCollectionName,
          connectionEpoch: connection.epoch,
        },
        'OBS scene collection changing',
      ),
    ),
    connection.subscribe('CurrentSceneCollectionChanged', ({ sceneCollectionName }) =>
      app.log.info(
        {
          stage: 'obs_collection_change',
          phase: 'changed',
          collection: sceneCollectionName,
          connectionEpoch: connection.epoch,
        },
        'OBS scene collection observed',
      ),
    ),
    connection.subscribe('CurrentProgramSceneChanged', ({ sceneName, sceneUuid }) =>
      app.log.info(
        {
          stage: 'obs_program_scene_observed',
          sceneName,
          sceneUuid,
          connectionEpoch: connection.epoch,
        },
        'OBS program scene observed',
      ),
    ),
  ];
  app.addHook('onClose', async () => {
    for (const stop of stopEvidence) stop();
  });
  app.addHook('onReady', async () => {
    await adapter
      .restoreVideo()
      .then(() => adapter.restoreProgram())
      .catch(async (error: unknown) =>
        app.log.warn(
          {
            event: 'obs',
            stage: 'production_recovery',
            diagnostic: { error: obsErrorEvidence(error, (await configStore.read())?.password) },
          },
          'OBS production recovery pending',
        ),
      );
  });
  const confirmStartup = async () => {
    const operations = await Promise.allSettled([
      configStore.managedResources.confirmStartup(),
      audioRouting.confirmStartup(),
      gameAudio?.confirmStartup(),
    ]);
    for (const operation of operations)
      if (operation.status === 'rejected')
        app.log.warn(
          {
            event: 'obs',
            stage: 'legacy_config_retirement',
            diagnostic: obsErrorEvidence(operation.reason),
          },
          'OBS 旧配置留待下次启动清理',
        );
  };
  return { configStore, adapter, gameAudio, audioRouting, confirmStartup };
}
