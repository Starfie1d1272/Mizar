import type { ProgramProjectionInput } from './program.js';
import { getProgramSafeRuntimeFreshness } from './program-safe-runtime.js';

export type BombDamagePlayer = { readonly sourcePlayerId: string } & (
  | { readonly status: 'unavailable'; readonly reason: string }
  | {
      readonly status: 'predicted';
      readonly damage: number;
      readonly hpAfter: number;
      readonly lethal: boolean;
    }
);

export interface BombDamageProjection {
  readonly status: 'available' | 'unavailable';
  readonly reason: string | null;
  readonly players: readonly BombDamagePlayer[];
}

export function projectBombDamage(input: ProgramProjectionInput): BombDamageProjection {
  const unavailable = (reason: string): BombDamageProjection => ({
    status: 'unavailable',
    reason,
    players: [],
  });
  const { runtime, activeLineup } = input;
  const observation = runtime.telemetry;
  if (
    getProgramSafeRuntimeFreshness(runtime, input.nowMonotonicMs, input.continuityPolicy) !==
    'fresh'
  ) {
    return unavailable('stale');
  }
  const telemetry = observation?.telemetry;
  if (observation?.coverage.bomb !== 'present' || observation.coverage.allPlayers !== 'present') {
    return unavailable('coverage');
  }
  if (telemetry?.bomb?.state !== 'planted' && telemetry?.bomb?.state !== 'defusing') {
    return unavailable('inactive');
  }
  if (
    runtime.objectiveTiming.sourceGeneration !== runtime.cursor.programSourceGeneration ||
    runtime.objectiveTiming.mapEpoch !== runtime.cursor.mapEpoch ||
    runtime.objectiveTiming.lastAcceptedReceiveSequence !== runtime.cursor.programReceiveSequence ||
    activeLineup.sourceGeneration !== runtime.cursor.programSourceGeneration ||
    activeLineup.mapEpoch !== runtime.cursor.mapEpoch ||
    activeLineup.state !== 'complete' ||
    input.identity.state === 'mismatch'
  ) {
    return unavailable('context');
  }
  const players = [...activeLineup.ct, ...activeLineup.t]
    .slice(0, 10)
    .map((entry): BombDamagePlayer => {
      const player = entry.observed;
      const health = player?.state?.health;
      if (entry.lineupEvidence !== 'current' || !player || health === undefined || health <= 0) {
        return {
          sourcePlayerId: entry.sourcePlayerId,
          status: 'unavailable',
          reason: 'player-input',
        };
      }
      const preview = player.state?.healthC4Preview;
      if (preview === undefined || !Number.isInteger(preview) || preview < 0) {
        return {
          sourcePlayerId: entry.sourcePlayerId,
          status: 'unavailable',
          reason: 'preview-unavailable',
        };
      }
      if (preview > health) {
        return {
          sourcePlayerId: entry.sourcePlayerId,
          status: 'unavailable',
          reason: 'preview-invalid',
        };
      }
      const hpAfter = preview;
      const damage = health - hpAfter;
      return {
        sourcePlayerId: entry.sourcePlayerId,
        status: 'predicted',
        damage,
        hpAfter,
        lethal: hpAfter === 0,
      };
    });
  return {
    status: 'available',
    reason: null,
    players,
  };
}
