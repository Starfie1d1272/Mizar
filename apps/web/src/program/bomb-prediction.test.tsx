// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  emptyActiveLineup,
  resolveActiveLineup,
  unboundIdentityResolution,
} from '@mizar/core/identity';
import { projectProgram, selectProgramSafeRuntimeView } from '@mizar/core/projection';
import { createInitialRuntimeState, reduceRuntime } from '@mizar/core/runtime';
import type {
  BombState,
  ObservedPlayer,
  RoundPhase,
  TelemetryObservation,
} from '@mizar/core/telemetry';
import { getBuiltinResolvedPreset } from '@mizar/hud-config';
import {
  PlayerRail,
  buildMatchHeaderPresentation,
  buildObjectiveCenterPresentation,
} from '@mizar/hud-view';
import { LOCAL_PROTOCOL_VERSION, PROGRAM_SCHEMA_VERSION } from '@mizar/protocol';
import { programSnapshotSchema, type ProgramSnapshot } from '@mizar/protocol/program';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const POLICY = { staleAfterMs: 2500 } as const;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function makeRoster(): ObservedPlayer[] {
  const cts: ObservedPlayer[] = Array.from({ length: 5 }, (_, i) => ({
    sourcePlayerId: `7656119800000000${i + 1}`,
    displayName: `CT${i + 1}`,
    side: 'CT',
    observerSlot: i + 1,
    state: { health: 100, healthC4Preview: i === 0 ? 35 : 100 },
  }));
  const ts: ObservedPlayer[] = Array.from({ length: 5 }, (_, i) => ({
    sourcePlayerId: `7656119800000001${i + 1}`,
    displayName: `T${i + 1}`,
    side: 'T',
    observerSlot: i + 6,
    state: { health: 100, healthC4Preview: 100 },
  }));
  return [...cts, ...ts];
}

function makeObservation(options: {
  seq: number;
  nowMs: number;
  roundPhase: RoundPhase;
  bombState: BombState;
  countdownSeconds?: number;
}): TelemetryObservation {
  const players = makeRoster();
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
      allPlayers: players,
      player: players[0]!,
    },
  };
}

function projectSnapshot(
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
  const lineup = resolveActiveLineup({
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
    activeLineup: lineup,
    nowMonotonicMs: nowMs,
    continuityPolicy: POLICY,
  });
  const snapshot: ProgramSnapshot = programSnapshotSchema.parse({
    type: 'snapshot',
    protocolVersion: LOCAL_PROTOCOL_VERSION,
    channel: 'program',
    schemaVersion: PROGRAM_SCHEMA_VERSION,
    channelSeq: obs.receive.sequence,
    cursor: projection.cursor,
    payload: {
      status: projection.status,
      bombDamage: {
        ...projection.bombDamage,
        players: projection.bombDamage.players.map((p) => ({ ...p })),
      },
      match: projection.match,
      teams: projection.teams,
      teamEconomy: projection.teamEconomy,
      series: projection.series,
      map: projection.map,
      round: projection.round,
      clock: projection.clock,
      observedPlayerSourceId: projection.observedPlayerSourceId,
      players: projection.players,
      bomb: projection.bomb,
      coverage: projection.coverage,
    },
  });
  return { state: reduced.state, lineup, snapshot };
}

describe('Real runtime -> projection -> HUD bomb prediction', () => {
  it('handles live+planted -> over+planted (>10s hidden, <=10s shown, header danger false) -> exploded handoff', () => {
    const preset = getBuiltinResolvedPreset();
    const settings = preset.widgets['team-ct-rail'];
    const placement = preset.layout.widgets['team-ct-rail'];
    const box = { left: 0, top: 0, width: 440, height: 478 };

    const s1 = projectSnapshot(
      createInitialRuntimeState('prod-1'),
      emptyActiveLineup(),
      makeObservation({
        seq: 1,
        nowMs: 1000,
        roundPhase: 'live',
        bombState: 'planted',
        countdownSeconds: 20,
      }),
      1050,
    );
    const s2OverFar = projectSnapshot(
      s1.state,
      s1.lineup,
      makeObservation({
        seq: 2,
        nowMs: 6000,
        roundPhase: 'over',
        bombState: 'planted',
        countdownSeconds: 15,
      }),
      6050,
    );

    const headerFar = buildMatchHeaderPresentation(s2OverFar.snapshot.payload);
    const objFar = buildObjectiveCenterPresentation(
      s2OverFar.snapshot.payload,
      headerFar.teamA,
      headerFar.teamB,
    );
    expect(objFar.mode).toBe('normal');
    expect(objFar.danger).toBe(false);

    act(() => {
      root.render(
        <PlayerRail
          design="current"
          resolvedPreset={preset}
          widgetId="team-ct-rail"
          placement={placement}
          box={box}
          settings={settings}
          snapshot={s2OverFar.snapshot}
        />,
      );
    });
    expect(container.querySelector('.player-rail__bomb-prediction')).toBeNull();

    const s3OverNear = projectSnapshot(
      s2OverFar.state,
      s2OverFar.lineup,
      makeObservation({
        seq: 3,
        nowMs: 15000,
        roundPhase: 'over',
        bombState: 'planted',
        countdownSeconds: 6,
      }),
      15050,
    );
    const headerNear = buildMatchHeaderPresentation(s3OverNear.snapshot.payload);
    const objNear = buildObjectiveCenterPresentation(
      s3OverNear.snapshot.payload,
      headerNear.teamA,
      headerNear.teamB,
    );
    expect(objNear.mode).toBe('normal');
    expect(objNear.danger).toBe(false);

    act(() => {
      root.render(
        <PlayerRail
          design="current"
          resolvedPreset={preset}
          widgetId="team-ct-rail"
          placement={placement}
          box={box}
          settings={settings}
          snapshot={s3OverNear.snapshot}
        />,
      );
    });
    const bar = container.querySelector('.player-rail__bomb-prediction');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('aria-label')).toBe('C4 HP preview: 65 damage, 35 HP remaining');

    const s4Exploded = projectSnapshot(
      s3OverNear.state,
      s3OverNear.lineup,
      makeObservation({ seq: 4, nowMs: 21100, roundPhase: 'over', bombState: 'exploded' }),
      21150,
    );
    act(() => {
      root.render(
        <PlayerRail
          design="current"
          resolvedPreset={preset}
          widgetId="team-ct-rail"
          placement={placement}
          box={box}
          settings={settings}
          snapshot={s4Exploded.snapshot}
        />,
      );
    });
    const echo = container.querySelector('[data-bomb-estimate-echo]');
    expect(echo).not.toBeNull();
    expect(echo?.getAttribute('data-bomb-estimate-echo')).toBe('surviving');
  });
});
