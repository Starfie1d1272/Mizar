import type { FastifyInstance } from 'fastify';
import type { BpSession } from '../bp/controller.js';
import type { BpPresentationMode } from '../bp/presentation-settings.js';
import type { registerBroadcastOwners } from '../broadcast-config/live-owners.js';
import type { LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import type { ObsNativeEvidence } from '../obs/native-evidence.js';
import { registerObsRoutes } from '../obs/routes.js';
import type { createObsRuntime } from '../obs/runtime.js';
import type { ProjectionCoordinator } from '../projections/projection-coordinator.js';
import type { SessionJournal } from '../infrastructure/logging/session-journal.js';
import { ProgramSceneController } from './controller.js';
import type { createProduction } from './production.js';

import { obsFailureKind } from '../obs/prepare-readiness.js';
import type { ObsConnection } from '../obs/connection.js';
import { obsSceneName } from '../obs/desired-state.js';
import { RepeatedDiagnostic } from '../infrastructure/logging/repeated-diagnostic.js';

type ObsRuntime = ReturnType<typeof createObsRuntime>;

export function createProgramScenes(
  projections: ProjectionCoordinator,
  bpSession: BpSession,
  obs: ObsRuntime['adapter'],
  readBpPresentationMode: () => BpPresentationMode,
  connection?: ObsConnection,
  journal?: SessionJournal,
) {
  const failures = new RepeatedDiagnostic((stage, evidence) => journal?.record(stage, evidence));
  return new ProgramSceneController(
    projections,
    bpSession,
    obs &&
      (async (id, options) => {
        if (!journal) return obs.switchScene(id, options);
        const { program } = projections.getCurrent();
        const scope = {
          matchId: program.match?.matchId ?? null,
          cursor: program.cursor,
          mapName: program.map.name,
          target: id,
          targetScene: obsSceneName(id),
        };
        let observed: { sceneName: string; epoch: number } | undefined;
        const stopObserving = connection?.subscribe(
          'CurrentProgramSceneChanged',
          ({ sceneName }) => {
            observed = { sceneName, epoch: connection.epoch };
          },
        );
        try {
          await obs.switchScene(id, options);
          failures.clear('obs_scene_switch_recovered');
          journal.record('obs_scene_switch', {
            ...scope,
            actual: scope.targetScene,
            result: 'confirmed',
          });
        } catch (error) {
          if (options.valid?.() === false) throw error;
          const detail = error as { code?: unknown; message?: unknown } | null;
          const reason =
            typeof detail?.code === 'number' || typeof detail?.code === 'string'
              ? detail.code
              : detail?.message === 'OBS 未切入目标场景。'
                ? 'scene_not_selected'
                : obsFailureKind(error);
          failures.record(
            'obs_scene_switch',
            JSON.stringify([scope.matchId, scope.cursor.mapEpoch, id, reason]),
            {
              ...scope,
              result: 'unconfirmed',
              actual: observed && observed.epoch === connection?.epoch ? observed.sceneName : null,
              reason,
            },
          );
          throw error;
        } finally {
          stopObserving?.();
        }
      }),
    obs && ((options) => obs.switchToWaitingForExit(options)),
    obs && ((visible, valid) => obs.setBpCompactVisible(visible, valid)),
    readBpPresentationMode,
    () => obs?.gameBackgroundReady() ?? Promise.resolve(false),
    () => !obs || obs.collectionState === 'managed',
  );
}

export function connectProgramScenes(
  app: FastifyInstance,
  options: {
    obsAdapter: ObsRuntime['adapter'];
    obsConfigStore: ObsRuntime['configStore'];
    gameAudio: ObsRuntime['gameAudio'];
    media: ReturnType<typeof registerBroadcastOwners> | undefined;
    sceneController: ProgramSceneController;
    production: ReturnType<typeof createProduction>;
    originPolicy: LocalWebOriginPolicy;
    readObsCaptureEvidence: (() => Promise<ObsNativeEvidence>) | undefined;
    sessionJournal?: SessionJournal | undefined;
  },
) {
  const { obsAdapter, obsConfigStore, gameAudio, media, sceneController, production } = options;
  if (!obsAdapter || !obsConfigStore) return;
  if (media) {
    sceneController.onMatchupStarted((revision, mapName) => {
      media.music.opening(
        'opening:' + revision,
        media.camera.store.map(mapName)?.openingSound ?? undefined,
      );
      media.camera.opening();
    });
  }
  obsAdapter.onBpDisconnect(() =>
    sceneController.compactDisconnected(production.automaticAllowed()),
  );
  obsAdapter.onProgramChanged((kind, scene) => {
    // Local, consent-free summary so an unexpected OBS drop is visible in the support bundle.
    if (kind === 'disconnected')
      options.sessionJournal?.record('obs_native_disconnect', {
        reason: 'program_disconnected',
        scene: sceneController.get().active,
        automaticAllowed: production.automaticAllowed(),
      });
    sceneController.obsProgramChanged(kind, scene);
    production.invalidateObsExit();
  });
  obsAdapter.onConfigurationChanged(() => {
    sceneController.obsConfigurationChanged();
  });
  app.addHook('onListen', () => {
    obsAdapter.waitForAutomaticAudioConnection();
    return Promise.resolve();
  });
  registerObsRoutes(app, {
    originPolicy: options.originPolicy,
    configStore: obsConfigStore,
    adapter: obsAdapter,
    ...(gameAudio ? { gameAudio } : {}),
    prepareMusic: async (valid, guard) => {
      await media?.prepareMusic(valid, guard);
    },
    ...(options.readObsCaptureEvidence
      ? { readCaptureEvidence: options.readObsCaptureEvidence }
      : {}),
    activeScene: () => sceneController.get().active,
    preparationValid: (revision) => production.preparationValid(revision),
    preparationCancelled: production.isPreparationCancelled,
    outputStartValidity: production.outputStartValidity,
  });
}
