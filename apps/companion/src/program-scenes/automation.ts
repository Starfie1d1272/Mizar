import type { FastifyBaseLogger } from 'fastify';
import { obsErrorEvidence } from '../obs/adapter.js';
import type { GameAudioController } from '../obs/audio-policy-controller.js';
import type { ObsConfigStore } from '../obs/config.js';
import type { ProjectionCoordinator } from '../projections/projection-coordinator.js';
import type { ProgramSceneController } from './controller.js';
import type { ProgramDirector } from './director.js';
import type { createProduction } from './production.js';

export function startProgramAutomation(
  log: FastifyBaseLogger,
  {
    director,
    sceneController,
    production,
    obsConfigStore,
    projectionCoordinator,
    gameAudio,
    tickMedia,
  }: {
    director: ProgramDirector;
    sceneController: ProgramSceneController;
    production: Pick<ReturnType<typeof createProduction>, 'sessionValid' | 'automaticAllowed'>;
    obsConfigStore: ObsConfigStore | undefined;
    projectionCoordinator: ProjectionCoordinator;
    gameAudio: GameAudioController | undefined;
    tickMedia: () => void;
  },
): () => void {
  sceneController.attachDirector(director);
  let directorFailure = false;
  let obsFailure = '';
  const directorTimer = setInterval(() => {
    const sessionValid = production.sessionValid();
    void sceneController
      .reconcileObs(() => sessionValid() && production.automaticAllowed())
      .then(() => {
        if (!sceneController.automaticReassertNeeded()) obsFailure = '';
      })
      .catch(async (error: unknown) => {
        const failure = obsErrorEvidence(
          error,
          (await obsConfigStore?.read().catch(() => undefined))?.password,
        );
        const key = JSON.stringify(failure);
        if (key === obsFailure) return;
        obsFailure = key;
        log.warn(
          {
            event: 'obs',
            stage: 'program_reconciliation',
            diagnostic: {
              error: failure,
            },
          },
          'OBS program reconciliation pending',
        );
      });
    void director.tick().then(
      () => {
        directorFailure = false;
      },
      (error: unknown) => {
        if (!directorFailure) log.warn({ err: error }, 'Program automation tick failed');
        directorFailure = true;
      },
    );
    tickMedia();
    if (gameAudio) {
      const projection = projectionCoordinator.getCurrent();
      const phase = director.get().phase;
      const actual = sceneController.get().observedActive;
      const valid =
        production.automaticAllowed() && projection.operator.matchContext.origin !== 'fixture';
      gameAudio.tick(
        valid && actual === 'halftime' && (phase === 'halftime' || phase === 'overtime_break')
          ? 'halftime'
          : valid && actual === 'gameplay'
            ? 'gameplay'
            : 'unknown',
      );
    }
  }, 100);
  directorTimer.unref();
  return () => clearInterval(directorTimer);
}
