import type { FastifyBaseLogger } from 'fastify';
import { RepeatedDiagnostic } from '../support/repeated-diagnostic.js';
import { obsErrorEvidence, obsFailureKind } from '../obs/adapter.js';
import type { GameAudioController } from '../obs/audio-policy-controller.js';
import { gameAudioTruth } from '../obs/audio-policy-truth.js';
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
    record,
  }: {
    director: ProgramDirector;
    sceneController: ProgramSceneController;
    production: Pick<ReturnType<typeof createProduction>, 'sessionValid' | 'automaticAllowed'>;
    obsConfigStore: ObsConfigStore | undefined;
    projectionCoordinator: ProjectionCoordinator;
    gameAudio: GameAudioController | undefined;
    tickMedia: () => void;
    record?: (stage: string, evidence: unknown) => void;
  },
): () => void {
  sceneController.attachDirector(director);
  let previousDecision = '';
  const directorFailure = new RepeatedDiagnostic((stage, evidence) => record?.(stage, evidence));
  const directorTimer = setInterval(() => {
    const sessionValid = production.sessionValid();
    const { program } = projectionCoordinator.getCurrent();
    const scope = {
      matchId: program.match?.matchId ?? null,
      mapName: program.map.name,
      liveSessionId: program.cursor.liveSessionId,
      sourceGeneration: program.cursor.programSourceGeneration,
      mapEpoch: program.cursor.mapEpoch,
    };
    void sceneController
      .reconcileObs(() => sessionValid() && production.automaticAllowed())
      .catch(async (error: unknown) => {
        if (record) return; // The OBS executor records the confirmed outcome and groups failures.
        const config = await obsConfigStore?.read().catch(() => undefined);
        log.warn(
          { stage: 'program_reconciliation', error: obsErrorEvidence(error, config?.password) },
          'OBS program reconciliation pending',
        );
      });
    void director.tick().then(
      () => directorFailure.clear('program_director_recovered'),
      (error: unknown) => {
        director.hold();
        const kind = obsFailureKind(error);
        directorFailure.record('program_director_failed', JSON.stringify([scope, kind]), {
          ...scope,
          kind,
          error: obsErrorEvidence(error),
        });
      },
    );
    if (record) {
      const { mode, next, nextStatus, nextReason, readyToTake, reason } = director.get();
      const evidence = {
        ...scope,
        active: sceneController.get().active,
        mode,
        next,
        nextStatus,
        nextReason,
        readyToTake,
        reason,
      };
      const signature = JSON.stringify(evidence);
      if (signature !== previousDecision) {
        previousDecision = signature;
        record('program_automation_decision', evidence);
      }
    }
    tickMedia();
    if (gameAudio) {
      const projection = projectionCoordinator.getCurrent();
      gameAudio.tick(
        gameAudioTruth(
          projection.program,
          sceneController.get().active,
          production.automaticAllowed() && projection.operator.matchContext.origin !== 'fixture',
        ),
      );
    }
  }, 100);
  directorTimer.unref();
  return () => {
    clearInterval(directorTimer);
    directorFailure.clear();
  };
}
