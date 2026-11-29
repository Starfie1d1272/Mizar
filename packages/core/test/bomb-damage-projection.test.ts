import { expect, it } from 'vitest';
import {
  emptyActiveLineup,
  resolveActiveLineup,
  unboundIdentityResolution,
} from '../src/identity/index.js';
import { projectProgram, selectProgramSafeRuntimeView } from '../src/projection/index.js';
import { createInitialRuntimeState, reduceRuntime } from '../src/runtime/index.js';
import type {
  BombState,
  ObservedPlayer,
  RoundPhase,
  TelemetryObservation,
} from '../src/telemetry/index.js';

const POLICY = { staleAfterMs: 2500 } as const;

function makePlayers(
  specs: ReadonlyArray<{ id: string; side: 'CT' | 'T'; health: number; healthC4Preview?: number }>,
): ObservedPlayer[] {
  return specs.map((p, index) => ({
    sourcePlayerId: p.id,
    displayName: p.id,
    side: p.side,
    observerSlot: index + 1,
    state: {
      health: p.health,
      ...(p.healthC4Preview === undefined ? {} : { healthC4Preview: p.healthC4Preview }),
    },
  }));
}

function makeObservation(options: {
  seq: number;
  nowMs: number;
  roundPhase: RoundPhase;
  bombState: BombState;
  countdownSeconds?: number;
  players: ObservedPlayer[];
}): TelemetryObservation {
  return {
    source: { kind: 'cs2-gsi' },
    receive: {
      sequence: options.seq,
      receivedAt: new Date(options.nowMs).toISOString(),
      receivedMonotonicMs: options.nowMs,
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
      map: { name: 'de_inferno', phase: 'live', roundNumber: 12 },
      round: {
        phase: options.roundPhase,
        ...(options.roundPhase === 'over' ? { winnerSide: 'T' as const } : {}),
      },
      phaseCountdowns: {
        phase: options.roundPhase === 'over' ? 'over' : 'bomb',
        ...(options.countdownSeconds === undefined
          ? {}
          : { endsInSeconds: options.countdownSeconds }),
      },
      bomb: {
        state: options.bombState,
        ...(options.countdownSeconds === undefined
          ? {}
          : { countdownSeconds: options.countdownSeconds }),
      },
      allPlayers: options.players,
      player: options.players[0]!,
    },
  };
}

function stepAndProject(
  prevState: ReturnType<typeof createInitialRuntimeState>,
  prevLineup: ReturnType<typeof emptyActiveLineup>,
  obs: TelemetryObservation,
  nowMs: number,
) {
  const reduced = reduceRuntime(
    prevState,
    {
      kind: 'program-telemetry',
      sourceGeneration: prevState.programSource.generation,
      observation: obs,
    },
    POLICY,
  );
  const runtime = selectProgramSafeRuntimeView(reduced.state);
  const identity = unboundIdentityResolution();
  const activeLineup = resolveActiveLineup({
    sourceGeneration: runtime.cursor.programSourceGeneration,
    mapEpoch: runtime.cursor.mapEpoch,
    allPlayers: obs.telemetry.allPlayers ?? [],
    allPlayersCoverage: obs.coverage.allPlayers,
    identity,
    previous: prevLineup,
  });
  const projection = projectProgram({
    runtime,
    identity,
    activeLineup,
    nowMonotonicMs: nowMs,
    continuityPolicy: POLICY,
  });
  return { state: reduced.state, lineup: activeLineup, projection };
}

const ctSteam64 = (i: number) => `7656119800000000${i + 1}`;
const tSteam64 = (i: number) => `7656119800000001${i + 1}`;

function fullRoster(ctOverrides: ReadonlyArray<{ health: number; healthC4Preview?: number }>) {
  const cts = Array.from({ length: 5 }, (_, i) => {
    const ov = ctOverrides[i];
    return ov
      ? { id: ctSteam64(i), side: 'CT' as const, ...ov }
      : { id: ctSteam64(i), side: 'CT' as const, health: 100, healthC4Preview: 100 };
  });
  const ts = Array.from({ length: 5 }, (_, i) => ({
    id: tSteam64(i),
    side: 'T' as const,
    health: 100,
    healthC4Preview: 100,
  }));
  return makePlayers([...cts, ...ts]);
}

it('projects healthC4Preview including 0 lethal, missing, and fail-closed preview > health', () => {
  const s0 = createInitialRuntimeState('prod-1');
  const l0 = emptyActiveLineup();
  const { projection } = stepAndProject(
    s0,
    l0,
    makeObservation({
      seq: 1,
      nowMs: 1000,
      roundPhase: 'live',
      bombState: 'planted',
      countdownSeconds: 8,
      players: fullRoster([
        { health: 80, healthC4Preview: 25 },
        { health: 60, healthC4Preview: 0 },
        { health: 100 },
        { health: 50, healthC4Preview: 75 },
      ]),
    }),
    1050,
  );

  expect(projection.bombDamage.status).toBe('available');
  expect(projection.bombDamage.players.slice(0, 4)).toEqual([
    { sourcePlayerId: ctSteam64(0), status: 'predicted', damage: 55, hpAfter: 25, lethal: false },
    { sourcePlayerId: ctSteam64(1), status: 'predicted', damage: 60, hpAfter: 0, lethal: true },
    { sourcePlayerId: ctSteam64(2), status: 'unavailable', reason: 'preview-unavailable' },
    { sourcePlayerId: ctSteam64(3), status: 'unavailable', reason: 'preview-invalid' },
  ]);
});

it('keeps explosion countdown and bombDamage across live -> over+planted save phase, then clears on over+exploded', () => {
  const players = fullRoster([{ health: 100, healthC4Preview: 40 }]);
  const s0 = createInitialRuntimeState('prod-1');
  const l0 = emptyActiveLineup();

  const live = stepAndProject(
    s0,
    l0,
    makeObservation({
      seq: 1,
      nowMs: 1000,
      roundPhase: 'live',
      bombState: 'planted',
      countdownSeconds: 12,
      players,
    }),
    1050,
  );
  expect(live.projection.bomb?.explosion?.remainingSeconds).toBeCloseTo(11.95, 2);
  expect(live.projection.bombDamage.status).toBe('available');

  const saveOver = stepAndProject(
    live.state,
    live.lineup,
    makeObservation({
      seq: 2,
      nowMs: 4000,
      roundPhase: 'over',
      bombState: 'planted',
      countdownSeconds: 9,
      players,
    }),
    4050,
  );
  expect(saveOver.projection.round?.phase).toBe('over');
  expect(saveOver.projection.bomb?.state).toBe('planted');
  expect(saveOver.projection.bomb?.action).toBeNull();
  expect(saveOver.projection.bomb?.explosion?.remainingSeconds).toBeCloseTo(8.95, 2);
  expect(saveOver.projection.bombDamage.status).toBe('available');
  expect(saveOver.projection.bombDamage.players[0]).toEqual({
    sourcePlayerId: ctSteam64(0),
    status: 'predicted',
    damage: 60,
    hpAfter: 40,
    lethal: false,
  });

  const saveOverOmittedCountdown = stepAndProject(
    saveOver.state,
    saveOver.lineup,
    makeObservation({
      seq: 3,
      nowMs: 4200,
      roundPhase: 'over',
      bombState: 'planted',
      players,
    }),
    4250,
  );
  expect(saveOverOmittedCountdown.projection.bomb?.explosion?.remainingSeconds).toBeCloseTo(
    8.75,
    2,
  );
  expect(saveOverOmittedCountdown.projection.bombDamage.status).toBe('available');

  const exploded = stepAndProject(
    saveOverOmittedCountdown.state,
    saveOverOmittedCountdown.lineup,
    makeObservation({
      seq: 4,
      nowMs: 5000,
      roundPhase: 'over',
      bombState: 'exploded',
      players,
    }),
    5050,
  );
  expect(exploded.projection.bomb?.state).toBe('exploded');
  expect(exploded.projection.bomb?.explosion).toBeNull();
  expect(exploded.projection.bombDamage).toEqual({
    status: 'unavailable',
    reason: 'inactive',
    players: [],
  });
});
