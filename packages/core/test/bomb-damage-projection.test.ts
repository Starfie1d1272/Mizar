import { expect, it } from 'vitest';
import { projectBombDamage } from '../src/projection/bomb-damage.js';
import type { ProgramProjectionInput } from '../src/projection/program.js';
import type { BombState, RoundPhase } from '../src/telemetry/index.js';

function makeInput(options: {
  bombState: BombState;
  roundPhase?: RoundPhase;
  players: ReadonlyArray<{ id: string; health: number; healthC4Preview?: number }>;
}): ProgramProjectionInput {
  const observedPlayers = options.players.map((p) => ({
    sourcePlayerId: p.id,
    displayName: p.id,
    side: 'CT' as const,
    state: {
      health: p.health,
      ...(p.healthC4Preview === undefined ? {} : { healthC4Preview: p.healthC4Preview }),
    },
  }));
  return {
    nowMonotonicMs: 1050,
    continuityPolicy: { staleAfterMs: 2500 },
    identity: {
      state: 'matched',
      sideMapping: { a: 'CT', b: 'T' },
      capabilities: { canonicalTeamBranding: false, canonicalPlayerNames: false },
    } as unknown as ProgramProjectionInput['identity'],
    activeLineup: {
      state: 'complete',
      sourceGeneration: 1,
      mapEpoch: 1,
      ct: observedPlayers.map((observed) => ({
        sourcePlayerId: observed.sourcePlayerId,
        lineupEvidence: 'current' as const,
        observed,
      })),
      t: [],
    } as unknown as ProgramProjectionInput['activeLineup'],
    runtime: {
      cursor: {
        producerInstanceId: 'p1',
        liveSessionId: 's1',
        runtimeSeq: 10,
        programSourceGeneration: 1,
        programReceiveSequence: 10,
        mapEpoch: 1,
      },
      programSourceLastAccepted: {
        receivedAt: '2026-11-29T00:00:00.000Z',
        receivedMonotonicMs: 1000,
      },
      objectiveTiming: {
        sourceGeneration: 1,
        mapEpoch: 1,
        lastAcceptedReceiveSequence: 10,
      } as unknown as ProgramProjectionInput['runtime']['objectiveTiming'],
      playerStats: {} as ProgramProjectionInput['runtime']['playerStats'],
      telemetry: {
        receive: {
          sequence: 10,
          receivedAt: '2026-11-29T00:00:00.000Z',
          receivedMonotonicMs: 1000,
        },
        coverage: {
          provider: 'present',
          map: 'present',
          round: 'present',
          phaseCountdowns: 'present',
          player: 'present',
          allPlayers: 'present',
          bomb: 'present',
          grenades: 'absent',
        },
        telemetry: {
          round: options.roundPhase ? { phase: options.roundPhase } : undefined,
          bomb: { state: options.bombState },
          allPlayers: observedPlayers,
        },
      },
    } as unknown as ProgramProjectionInput['runtime'],
  };
}

it('projects damage from healthC4Preview including 0 lethal and missing preview', () => {
  const projection = projectBombDamage(
    makeInput({
      bombState: 'planted',
      roundPhase: 'live',
      players: [
        { id: 'p-survive', health: 80, healthC4Preview: 25 },
        { id: 'p-lethal', health: 60, healthC4Preview: 0 },
        { id: 'p-missing', health: 100 },
      ],
    }),
  );
  expect(projection.status).toBe('available');
  expect(projection.players).toEqual([
    { sourcePlayerId: 'p-survive', status: 'predicted', damage: 55, hpAfter: 25, lethal: false },
    { sourcePlayerId: 'p-lethal', status: 'predicted', damage: 60, hpAfter: 0, lethal: true },
    { sourcePlayerId: 'p-missing', status: 'unavailable', reason: 'preview-unavailable' },
  ]);
});

it('keeps projecting during round.phase === over when bomb is planted (save/escape)', () => {
  const projection = projectBombDamage(
    makeInput({
      bombState: 'planted',
      roundPhase: 'over',
      players: [{ id: 'p-save', health: 100, healthC4Preview: 40 }],
    }),
  );
  expect(projection.status).toBe('available');
  expect(projection.players).toEqual([
    { sourcePlayerId: 'p-save', status: 'predicted', damage: 60, hpAfter: 40, lethal: false },
  ]);
});

it('stops projecting once bomb.state === exploded', () => {
  const projection = projectBombDamage(
    makeInput({
      bombState: 'exploded',
      roundPhase: 'over',
      players: [{ id: 'p-1', health: 100, healthC4Preview: 0 }],
    }),
  );
  expect(projection).toEqual({
    status: 'unavailable',
    reason: 'inactive',
    players: [],
  });
});
