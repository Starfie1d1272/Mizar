export { projectionCursorFromRuntimeState } from './cursor.js';
export {
  getProgramSafeRuntimeFreshness,
  selectProgramSafeRuntimeView,
} from './program-safe-runtime.js';
export { projectObserverAssist, ObserverHintTimeline } from './observer-assist.js';
export { ProgramClockTracker } from './program-clock.js';
export type { ProgramClockSample } from './program-clock.js';
export {
  completedSeriesMapForProgram,
  projectProgram,
  projectSeries,
  shouldNeutralizeGameplayProjection,
} from './program.js';
export { seriesWinnerSide } from './series-winner.js';
export {
  observedPlayerDisplayName,
  livePlayerDisplayName,
  matchPlayerDisplayName,
} from './player-display-name.js';
export { derivePlayerLifeState } from './player-life-state.js';
export {
  getProjectionIdentityCapabilities,
  getProjectionIdentityState,
  isProjectionIdentityCurrent,
} from './identity.js';
export type { ProjectionCursor } from './cursor.js';
export type { PlayerLifeState } from './player-life-state.js';
export type {
  ProgramSafeRuntimeFreshness,
  ProgramSafeRuntimeView,
} from './program-safe-runtime.js';
export type { ObserverAssistProjection } from './observer-assist.js';
export type {
  ProgramBombProjection,
  ProgramBombActionProjection,
  ProgramObjectiveClockProjection,
  ProgramMatchStatsProjection,
  ProgramPlayerProjection,
  ProgramPlayerStateProjection,
  ProgramProjection,
  ProgramProjectionInput,
  ProgramRegulationBreakPlayerProjection,
  ProgramRegulationBreakProjection,
  ProgramRoundHistoryItem,
  ProgramSeriesEntrant,
  ProgramSeriesMap,
  ProgramSeriesProjection,
  ProgramTeamPresentation,
  ProgramTeamPresentationCanonical,
  ProgramTeamPresentationNeutral,
  ProgramWeaponProjection,
  ProgramVetoStep,
} from './program.js';
export { projectBp } from './bp.js';
export { inspectBp } from './bp.js';
export type {
  BpProjection,
  BpCard,
  BpEntrant,
  BpSideChoice,
  BpStep,
  BpProjectionReadiness,
  BpProjectionResult,
} from './bp.js';
export { DEFAULT_LOCAL_BP_MAP_POOL, LOCAL_BP_MAP_CATALOG, localBpSequence } from './bp-sequence.js';
export { DEFAULT_BO3_BP_RULES, type Bo3BpRules } from './bp-sequence.js';
export type { BpSequenceAction } from './bp-sequence.js';

export { projectBombDamage } from './bomb-damage.js';
export type { BombDamageProjection } from './bomb-damage.js';
export { projectPlayerEquipment, projectTeamEconomy } from './equipment.js';
export type {
  EquipmentCatalog,
  EquipmentLookup,
  EquipmentMetadata,
  PlayerEquipmentContext,
  PlayerEquipmentProjection,
  TeamEconomyPlayer,
  TeamEconomyProjection,
  UtilityCounts,
} from './equipment.js';
