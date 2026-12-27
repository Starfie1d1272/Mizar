import { sourceFreshness, type ProgramSourceFreshness } from '../runtime/source-freshness.js';
import type {
  MapPlayerStatsAccumulator,
  RuntimeContinuityPolicy,
  RuntimeObjectiveTimingState,
  RuntimeState,
} from '../runtime/index.js';
import type { TelemetryObservation } from '../telemetry/observation.js';
import { projectionCursorFromRuntimeState, type ProjectionCursor } from './cursor.js';

export type ProgramSafeRuntimeFreshness = ProgramSourceFreshness;

export interface ProgramSafeRuntimeView {
  readonly cursor: ProjectionCursor;
  readonly programSourceLastAccepted: null | {
    readonly receivedAt: string;
    readonly receivedMonotonicMs: number;
  };
  readonly playerStats: MapPlayerStatsAccumulator;
  readonly objectiveTiming: RuntimeObjectiveTimingState;
  readonly telemetry: TelemetryObservation | null;
}

export function selectProgramSafeRuntimeView(state: RuntimeState): ProgramSafeRuntimeView {
  const lastAccepted = state.programSource.lastAccepted;
  const currentGenerationLastAccepted =
    lastAccepted?.generation === state.programSource.generation ? lastAccepted : undefined;
  return {
    cursor: projectionCursorFromRuntimeState(state),
    programSourceLastAccepted:
      currentGenerationLastAccepted === undefined
        ? null
        : {
            receivedAt: currentGenerationLastAccepted.receivedAt,
            receivedMonotonicMs: currentGenerationLastAccepted.receivedMonotonicMs,
          },
    objectiveTiming: state.objectiveTiming,
    playerStats: state.playerStats,
    telemetry:
      currentGenerationLastAccepted === undefined ? null : (state.programTelemetry ?? null),
  };
}

export function getProgramSafeRuntimeFreshness(
  view: ProgramSafeRuntimeView,
  nowMonotonicMs: number,
  policy: RuntimeContinuityPolicy,
): ProgramSafeRuntimeFreshness {
  return sourceFreshness(
    view.telemetry !== null,
    view.programSourceLastAccepted?.receivedMonotonicMs,
    nowMonotonicMs,
    policy.staleAfterMs,
  );
}
