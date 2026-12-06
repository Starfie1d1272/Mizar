import type { FastifyInstance } from 'fastify';
import type { ProgramPhase } from '@mizar/protocol/program-scenes';
import type { ScheduleWindow } from '@mizar/core/match-context';
import type { MatchContextBinding, MatchContextController } from '../match-context/index.js';
import type { RivalHubConnection } from '../match-context/rivalhub-connection.js';
import { hasLineupMismatchOnly } from '../output/lineup-mismatch.js';
import {
  registerBroadcastStatsRoutes,
  registerHistoricalStatsProgramRoute,
  registerHistoricalStatsPresentationRoute,
} from '../match-context/rivalhub-routes.js';
import type {
  ProjectionBundle,
  ProjectionCoordinator,
} from '../projections/projection-coordinator.js';
import type { ProgramSceneController } from './controller.js';
import { ProductionGuidanceStore, registerProductionGuidance } from './guidance.js';
import { ProgramPresentationStore } from './presentation.js';

export function registerProgramPresentation(
  app: FastifyInstance,
  options: {
    projections: Pick<ProjectionCoordinator, 'getCurrent' | 'subscribePresentation'>;
    readBinding: () => MatchContextBinding | undefined;
    readDocument: () => ReturnType<MatchContextController['getActiveDocumentEnvelope']> | undefined;
    readLocalSchedule: (competitionId: string) => ScheduleWindow | null | undefined;
    readTrialActive: () => boolean;
    connection: RivalHubConnection | undefined;
    readPhase: () => ProgramPhase;
    readScene: () => ReturnType<ProgramSceneController['get']>['active'];
    record?: (stage: string, evidence: unknown) => void;
    recordProjection: (bundle: ProjectionBundle, binding: MatchContextBinding | undefined) => void;
  },
) {
  const { projections, readBinding, connection } = options;
  const guidance = new ProductionGuidanceStore();
  registerProductionGuidance(app, guidance, {
    getBinding: readBinding,
    getProjection: () => projections.getCurrent(),
    readPhase: options.readPhase,
  });
  const presentation = new ProgramPresentationStore();
  let recordedBreakKey = '';
  const unsubscribe = projections.subscribePresentation((bundle) => {
    const binding = readBinding();
    presentation.update(
      bundle.program,
      binding?.manifest.revision ?? 'initial',
      hasLineupMismatchOnly(bundle, binding) ? binding?.context : undefined,
    );
    const halftime = presentation.getBreakStatistics();
    const breakKey = halftime
      ? JSON.stringify([
          halftime.matchId,
          halftime.cursor.producerInstanceId,
          halftime.cursor.liveSessionId,
          halftime.cursor.mapEpoch,
          halftime.mapOrder,
          halftime.boundary ?? 'halftime',
        ])
      : '';
    if (options.record && halftime && breakKey !== recordedBreakKey) {
      recordedBreakKey = breakKey;
      try {
        const summary = (side: 'a' | 'b') =>
          halftime.players[side].map(({ kills, assists, deaths, statistics }) => ({
            kills,
            assists,
            deaths,
            completed: statistics.completed,
          }));
        options.record('program_break_statistics_generated', {
          matchId: halftime.matchId,
          cursor: halftime.cursor,
          mapName: halftime.mapName,
          mapOrder: halftime.mapOrder,
          boundary: halftime.boundary ?? 'halftime',
          settledRounds: halftime.boundary === 'overtime_break' ? 24 : 12,
          score: halftime.score,
          summary: { a: summary('a'), b: summary('b') },
        });
      } catch {
        // Evidence is read after the frozen summary has committed.
      }
    }
    try {
      guidance.update(bundle, binding);
    } catch (err) {
      app.log.warn({ err }, 'Program guidance update failed');
    }
    try {
      options.recordProjection(bundle, binding);
    } catch (err) {
      app.log.warn({ err }, 'Program diagnostic observation failed');
    }
  });
  const getProgram = () => {
    const envelope = options.readDocument();
    const document = envelope?.freshness === 'fresh' ? envelope.document : null;
    const schedule = options.readTrialActive()
      ? undefined
      : envelope?.source === 'local' && document?.competition
        ? options.readLocalSchedule(document.competition.competitionId)
        : connection?.getSchedule();
    return presentation.get(document, schedule);
  };
  app.get('/local/v1/program-presentation', (_request, reply) =>
    reply.header('cache-control', 'no-store').send(getProgram()),
  );
  registerHistoricalStatsPresentationRoute(app, { connection, getBinding: readBinding });
  registerHistoricalStatsProgramRoute(app, {
    connection,
    getBinding: readBinding,
    getProgram,
    getScene: options.readScene,
  });
  registerBroadcastStatsRoutes(app, { connection, getBinding: readBinding });
  return { presentation, unsubscribe };
}
