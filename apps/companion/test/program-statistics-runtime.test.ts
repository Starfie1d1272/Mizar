import { describe, expect, it, vi } from 'vitest';
import type { TelemetryObservation } from '@mizar/core/telemetry';
import { createProgramRuntime } from '../src/runtime/program-runtime.js';
import { createProjectionCoordinator } from '../src/projections/projection-coordinator.js';
import { createCstvSourceManagers } from '../src/telemetry/cstv-source-manager.js';
import { readFileSync } from 'node:fs';
import type { MatchContext } from '@mizar/core/match-context';
import { createSeriesProgress, syncSeriesProgress } from '@mizar/core/series-progress';
import { projectSeries } from '@mizar/core/projection';
import type { ProgramProjection, ProgramRegulationBreakProjection } from '@mizar/core/projection';

const ids = Array.from(
  { length: 10 },
  (_, i) => `765611980000000${String(i + 1).padStart(2, '0')}`,
);
function frame(sequence: number, phase: 'freezetime' | 'live' | 'over'): TelemetryObservation {
  return {
    receive: { sequence, receivedAt: '2026-01-01T00:00:00Z', receivedMonotonicMs: sequence },
    source: { kind: 'cs2-gsi' },
    coverage: {
      provider: 'present',
      map: 'present',
      round: 'present',
      phaseCountdowns: 'absent',
      player: 'absent',
      allPlayers: 'present',
      bomb: 'absent',
      grenades: 'absent',
    },
    telemetry: {
      map: { name: 'de_mirage', phase: 'live', roundNumber: 0 },
      round: { phase },
      allPlayers: ids.map((sourcePlayerId, i) => ({
        sourcePlayerId,
        side: i < 5 ? 'CT' : 'T',
        activity: 'playing',
        observerSlot: (i % 5) + 1,
        state: {
          health: i === 5 && phase === 'over' ? 0 : 100,
          roundTotalDamage: i === 0 ? 80 : 0,
          money: 3000,
          equipValue: 2500,
        },
        matchStats: { kills: i === 0 ? 1 : 0, assists: 0, deaths: i === 5 ? 1 : 0 },
        weapons: [{ sourceWeaponId: 'weapon_0', name: 'weapon_ak47', state: 'active' }],
      })),
    },
  };
}

describe('program statistics integration', () => {
  it('binds a unique later planned map without inventing earlier results', () => {
    const context: MatchContext = JSON.parse(
      readFileSync(
        new URL('../../../packages/protocol/test/fixtures/match-document-v1.json', import.meta.url),
        'utf8',
      ),
    );
    const planned: MatchContext = {
      ...context,
      status: 'in_progress',
      maps: ['de_ancient', 'de_mirage'].map((mapName, index) => ({
        mapId: `planned-${index + 1}`,
        mapOrder: index + 1,
        mapName,
        pickedByEntryId: null,
        teamAStartSide: null,
        scoreA: null,
        scoreB: null,
        completedAt: null,
      })),
    };
    const observe = (mapName: string, input = createSeriesProgress(planned)) =>
      syncSeriesProgress(input, {
        observation: {
          sourceGeneration: 0,
          mapEpoch: 1,
          mapName,
          roundNumber: 6,
          score: { ct: 4, t: 2 },
          roundWins: [],
        },
        events: [],
        sideProof: null,
      }).progress;
    const progress = observe('de_mirage');
    const projected = projectSeries(planned, progress)!;
    expect(projected.currentMapOrder).toBe(2);
    expect(projected.maps[1]?.mapId).toBe('planned-2');
    expect(projected.score).toEqual({ a: null, b: null });
    expect(projectSeries(planned, observe('de_ancient'))?.score).toEqual({ a: 0, b: 0 });
    expect(projected.maps[0]).toMatchObject({
      status: 'pending',
      finalScore: null,
      winnerEntryId: null,
    });
    expect(progress.score).toEqual({ a: 0, b: 0 });
    expect(observe('de_nuke').currentMapOrder).toBeNull();
    expect(observe('de_ancient', progress).currentMapOrder).toBeNull();
  });
  it('publishes a verified round through Core and wire without inventing a GSI sequence', async () => {
    const runtime = createProgramRuntime('verified-round');
    const sources = createCstvSourceManagers({});
    vi.spyOn(sources.program, 'getHealth').mockReturnValue({
      role: 'program',
      state: 'live',
      generation: 2,
      mapName: 'de_mirage',
    });
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: sources,
      nowMonotonicMs: () => 10,
    });
    for (const [index, phase] of (['freezetime', 'live', 'over'] as const).entries()) {
      coordinator.afterRuntimeMutation(runtime.acceptObservation(frame(index + 1, phase)));
    }
    const acceptTrustedRoundEvents = (
      input: Parameters<typeof runtime.acceptTrustedRoundEvents>[0],
    ) => {
      const result = runtime.acceptTrustedRoundEvents(input, sources.program.getHealth());
      if (!result) return false;
      coordinator.afterRuntimeMutation(result);
      return true;
    };
    const before = coordinator.getPublisher('program').getCurrent()!;
    expect(
      before.payload.players.find((p) => p.sourcePlayerId === ids[0])?.statistics.completed
        .rating2Approx.value,
    ).toBeNull();
    const events = {
      mapEpoch: runtime.getCurrentState().map.epoch,
      roundNumberHint: 0,
      coverage: 'complete' as const,
      source: {
        role: 'program' as const,
        generation: 2,
        ticksPerSecond: 64,
        startTick: 100,
        endTick: 200,
      },
      deaths: [
        {
          kind: 'player-death' as const,
          cursor: {
            kind: 'cs2-cstv' as const,
            role: 'program' as const,
            generation: 2,
            sequence: 1,
            tick: 150,
            ticksPerSecond: 64,
            observedAt: '2026-01-01T00:00:00Z',
            observedMonotonicMs: 3,
            mapName: 'de_mirage',
          },
          victim: { sourcePlayerId: ids[5]! },
          attacker: { sourcePlayerId: ids[0]! },
        },
      ],
    };
    expect(
      acceptTrustedRoundEvents({
        programSourceGeneration: 1,
        mapName: 'de_mirage',
        events,
      }),
    ).toBe(false);
    expect(
      acceptTrustedRoundEvents({
        programSourceGeneration: 0,
        mapName: 'de_nuke',
        events,
      }),
    ).toBe(false);
    expect(
      acceptTrustedRoundEvents({
        programSourceGeneration: 0,
        mapName: 'de_mirage',
        events,
      }),
    ).toBe(true);
    const after = coordinator.getPublisher('program').getCurrent()!;
    expect(after.cursor.programReceiveSequence).toBe(before.cursor.programReceiveSequence);
    expect(after.cursor.runtimeSeq).toBeGreaterThan(before.cursor.runtimeSeq);
    const player = after.payload.players.find((p) => p.sourcePlayerId === ids[0])!;
    expect(player.statistics.completed.rating2Approx.value).not.toBeNull();
    expect(player.statistics.completed.rating2Approx.basis.rounds).toBe(1);
    expect(
      acceptTrustedRoundEvents({
        programSourceGeneration: 0,
        mapName: 'de_mirage',
        events,
      }),
    ).toBe(false);
    runtime.advanceProgramSourceGeneration({ utc: '2026-01-01T00:00:00Z', monotonicMs: 11 });
    expect(
      acceptTrustedRoundEvents({
        programSourceGeneration: 0,
        mapName: 'de_mirage',
        events,
      }),
    ).toBe(false);
    await coordinator.close();
  });
});

it('freezes halftime and permits only same-execution final evidence to settle', async () => {
  const { readFileSync } = await import('node:fs');
  const { createMapPlayerStatsAccumulator, projectPlayerStatistics } =
    await import('@mizar/core/runtime');
  const { ProgramPresentationStore } = await import('../src/program-scenes/presentation.js');
  const fixture = JSON.parse(
    readFileSync(
      new URL(
        '../../web/src/program/fixtures/generated/real-program-fixtures.generated.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as {
    fixtures: Record<
      string,
      {
        snapshot: {
          cursor: import('@mizar/core/projection').ProgramProjection['cursor'];
          payload: import('@mizar/core/projection').ProgramProjection;
        };
      }
    >;
  };
  const captured = fixture.fixtures['real-gameover']!.snapshot;
  const base = {
    ...captured.payload,
    cursor: captured.cursor,
    status: {
      context: 'fresh' as const,
      telemetry: 'fresh' as const,
      identity: 'matched' as const,
    },
    players: captured.payload.players.map((p) => ({
      ...p,
      statistics: projectPlayerStatistics(
        createMapPlayerStatsAccumulator(),
        p.sourcePlayerId,
        undefined,
        null,
      ),
    })),
  };
  const store = new ProgramPresentationStore();
  const mapOrder = base.series?.maps.find((map) => map.mapName === base.map.name)?.mapOrder;
  const settledRound = (roundNumber: number) => ({
    roundNumber,
    winnerSide: 'CT' as const,
    winnerEntryId: null,
    winCondition: 'elimination' as const,
  });
  const halftime = {
    ...base,
    series: {
      ...base.series!,
      status: 'live' as const,
      bindingState: 'bound' as const,
      currentMapOrder: mapOrder ?? null,
      maps: base.series!.maps.map((map) =>
        map.mapOrder === mapOrder ? { ...map, status: 'current' as const, finalScore: null } : map,
      ),
    },
    map: {
      ...base.map,
      phase: 'live' as const,
      roundNumber: 12,
      score: { ct: 6, t: 6 },
      roundHistory: { completeness: 'partial' as const, rounds: [settledRound(12)] },
    },
    round: { phase: 'over' as const, winnerSide: 'CT' as const },
    clock: null,
  };
  const entryForSide = (side: 'CT' | 'T') => {
    const team = side === 'CT' ? base.teams.ct : base.teams.t;
    return team.mode === 'canonical'
      ? team.entryId
      : base.series!.entrants[side === 'CT' ? 'a' : 'b'].entryId;
  };
  const settledMetrics = (
    player: ProgramProjection['players'][number],
    adr: number,
    rating2Approx: number,
  ): ProgramProjection['players'][number]['statistics'] => ({
    ...player.statistics,
    completed: {
      ...player.statistics.completed,
      adr: { ...player.statistics.completed.adr, value: adr, reason: null },
      rating2Approx: {
        ...player.statistics.completed.rating2Approx,
        value: rating2Approx,
        reason: null,
      },
    },
  });
  const regulationBreak = (
    boundary: ProgramRegulationBreakProjection['boundary'],
    score: { ct: number; t: number },
    statistics: (
      player: ProgramProjection['players'][number],
    ) => ProgramProjection['players'][number]['statistics'] = (player) => player.statistics,
  ): ProgramRegulationBreakProjection => ({
    boundary,
    mapEpoch: halftime.cursor.mapEpoch,
    score,
    players: halftime.players.flatMap((player) => {
      if (player.side === 'unknown') return [];
      const metrics = statistics(player);
      return [
        {
          sourcePlayerId: player.sourcePlayerId,
          entryId: entryForSide(player.side),
          side: player.side,
          displayName: player.displayName,
          avatarUrl: player.avatarUrl,
          kills: metrics.scoreboard.kills.value,
          assists: metrics.scoreboard.assists.value,
          deaths: metrics.scoreboard.deaths.value,
          statistics: metrics,
        },
      ];
    }),
  });
  const recovery = new ProgramPresentationStore();
  const halftimeBreak = regulationBreak('halftime', { ct: 6, t: 6 });
  recovery.update({ ...halftime, regulationBreaks: { halftime: halftimeBreak } }, 'r');
  const frozen = recovery.get().halftime;
  expect(frozen).toBeDefined();
  if (!frozen) throw new Error('expected halftime summary');
  expect(frozen.boundary).toBe('halftime');
  expect(frozen.score).toEqual({ a: 6, b: 6 });
  expect(frozen.players.a).toHaveLength(5);
  expect(frozen.players.b).toHaveLength(5);

  // A late trusted Core projection settles the same boundary; the presentation
  // follows the completed Core break rather than a stale live snapshot.
  const settledBreak = regulationBreak('halftime', { ct: 6, t: 6 }, (player) =>
    settledMetrics(player, 80, 1.25),
  );
  recovery.update(
    {
      ...halftime,
      cursor: { ...halftime.cursor, runtimeSeq: halftime.cursor.runtimeSeq + 1 },
      round: { phase: 'live', winnerSide: 'unknown' },
      players: halftime.players.map((p) => ({ ...p, displayName: 'second half' })),
      regulationBreaks: { halftime: settledBreak },
    },
    'r',
  );
  const settled = recovery.get().halftime;
  expect(settled?.boundary).toBe('halftime');
  const corePlayer = halftime.players.find((player) => player.side === 'CT');
  expect(corePlayer).toBeDefined();
  if (!corePlayer) throw new Error('expected a CT player');
  const projected = settled?.players.a.find((player) => player.id === corePlayer.sourcePlayerId);
  expect(projected).toBeDefined();
  expect(projected?.name).toBe(corePlayer.displayName);
  expect(projected?.statistics.completed.adr.value).toBe(80);
  expect(projected?.statistics.completed.rating2Approx.value).toBe(1.25);

  const overtime = {
    ...halftime,
    map: {
      ...halftime.map,
      roundNumber: 24,
      score: { ct: 12, t: 12 },
      roundHistory: { completeness: 'partial' as const, rounds: [settledRound(24)] },
    },
  };
  recovery.update(
    {
      ...overtime,
      regulationBreaks: {
        halftime: settledBreak,
        overtime_break: regulationBreak('overtime_break', { ct: 12, t: 12 }),
      },
    },
    'r',
  );
  expect(recovery.get().halftime?.boundary).toBe('overtime_break');
  expect(recovery.get().halftime?.score).toEqual({ a: 12, b: 12 });
  recovery.update(
    {
      ...halftime,
      cursor: { ...halftime.cursor, mapEpoch: halftime.cursor.mapEpoch + 1 },
      map: { ...halftime.map, roundNumber: 0, score: { ct: 0, t: 0 } },
      regulationBreaks: { halftime: halftimeBreak },
    },
    'r',
  );
  expect(recovery.get().halftime).toBeNull();
  store.update(base, 'r');
  const final = store.get().completed[0]!;
  expect(final.players.a.length).toBeGreaterThan(0);
  const first = final.players.a[0]!;
  const updated = {
    ...base,
    cursor: { ...base.cursor, runtimeSeq: base.cursor.runtimeSeq + 1 },
    players: base.players.map((p) =>
      p.sourcePlayerId !== first.id
        ? p
        : {
            ...p,
            statistics: {
              ...p.statistics,
              completed: {
                ...p.statistics.completed,
                adr: {
                  ...p.statistics.completed.adr,
                  value: 80,
                  reason: null,
                  basis: {
                    ...p.statistics.completed.adr.basis,
                    rounds: 1,
                    coverage: 'complete' as const,
                  },
                },
              },
            },
          },
    ),
  };
  store.update(
    { ...updated, cursor: { ...updated.cursor, mapEpoch: updated.cursor.mapEpoch + 1 } },
    'r',
  );
  expect(store.get().completed[0]).toEqual(final);
  store.update(updated, 'r');
  expect(store.get().completed[0]!.players.a[0]!.statistics.completed.adr.value).toBe(80);
  expect(store.get().completed[0]!.cursor.programReceiveSequence).toBe(
    final.cursor.programReceiveSequence,
  );
});

it('freezes R12 regulation break in Core without R13 contamination and clears on new mapEpoch', async () => {
  const { createMapPlayerStatsAccumulator, reduceMapPlayerStats, projectPlayerStatistics } =
    await import('@mizar/core/runtime');
  const makeObs = (
    sequence: number,
    phase: 'freezetime' | 'live' | 'over',
    roundNumber: number,
    score: { ct: number; t: number },
    damage0: number,
    kills0: number,
    swapped = false,
  ): TelemetryObservation => ({
    receive: { sequence, receivedAt: '2026-01-01T00:00:00Z', receivedMonotonicMs: sequence },
    source: { kind: 'cs2-gsi' },
    coverage: {
      provider: 'present',
      map: 'present',
      round: 'present',
      phaseCountdowns: 'absent',
      player: 'absent',
      allPlayers: 'present',
      bomb: 'absent',
      grenades: 'absent',
    },
    telemetry: {
      map: {
        name: 'de_mirage',
        phase: 'live',
        roundNumber,
        sides: { ct: { score: score.ct }, t: { score: score.t } },
      },
      round: { phase },
      allPlayers: ids.map((sourcePlayerId, i) => ({
        sourcePlayerId,
        side: swapped ? (i < 5 ? 'T' : 'CT') : i < 5 ? 'CT' : 'T',
        activity: 'playing',
        observerSlot: (i % 5) + 1,
        state: {
          health: 100,
          roundTotalDamage: i === 0 ? damage0 : 0,
          money: 3000,
          equipValue: 2500,
        },
        matchStats: { kills: i === 0 ? kills0 : 0, assists: 0, deaths: 0 },
      })),
    },
  });

  let acc = createMapPlayerStatsAccumulator(1);
  // Settle R12 (6:6) with 100 damage and 10 kills for player 0.
  acc = reduceMapPlayerStats(acc, {
    mapEpoch: 1,
    continuity: 'baseline',
    observation: makeObs(1, 'freezetime', 11, { ct: 5, t: 6 }, 0, 9),
  });
  acc = reduceMapPlayerStats(acc, {
    mapEpoch: 1,
    continuity: 'contiguous',
    observation: makeObs(2, 'live', 11, { ct: 5, t: 6 }, 100, 10),
  });
  acc = reduceMapPlayerStats(acc, {
    mapEpoch: 1,
    continuity: 'contiguous',
    observation: makeObs(3, 'over', 12, { ct: 6, t: 6 }, 100, 10),
  });
  const frozen = acc.regulationBreaks?.halftime;
  expect(frozen).toBeDefined();
  expect(frozen!.score).toEqual({ ct: 6, t: 6 });
  expect(frozen!.players[ids[0]!]?.kills).toBe(10);
  expect(frozen!.players[ids[0]!]?.side).toBe('CT');
  expect(frozen!.completedRounds).toHaveLength(1);

  // R13 starts after side-swap and player 0 deals 250 damage & gets 3 more kills.
  acc = reduceMapPlayerStats(acc, {
    mapEpoch: 1,
    continuity: 'contiguous',
    observation: makeObs(4, 'freezetime', 12, { ct: 6, t: 6 }, 0, 10, true),
  });
  acc = reduceMapPlayerStats(acc, {
    mapEpoch: 1,
    continuity: 'contiguous',
    observation: makeObs(5, 'live', 12, { ct: 6, t: 6 }, 250, 13, true),
  });
  acc = reduceMapPlayerStats(acc, {
    mapEpoch: 1,
    continuity: 'contiguous',
    observation: makeObs(6, 'over', 13, { ct: 7, t: 6 }, 250, 13, true),
  });

  // Frozen halftime fact remains completely uncontaminated by R13.
  const stillFrozen = acc.regulationBreaks?.halftime;
  expect(stillFrozen).toBeDefined();
  if (!stillFrozen) throw new Error('expected halftime break');
  expect(stillFrozen).toEqual(frozen);
  const frozenPlayer = stillFrozen.players[ids[0]!]!;
  const frozenStats = projectPlayerStatistics(
    {
      mapEpoch: stillFrozen.mapEpoch,
      countedCompletedRounds: stillFrozen.countedCompletedRounds,
      coverage: stillFrozen.coverage,
      currentRound: null,
      completedDamageBySteam64: stillFrozen.completedDamageBySteam64,
      completedRounds: stillFrozen.completedRounds,
    },
    ids[0]!,
    {
      ...(frozenPlayer.kills !== null ? { kills: frozenPlayer.kills } : {}),
      assists: 0,
      deaths: 0,
    },
    null,
  );
  expect(frozenStats.scoreboard.kills.value).toBe(10);
  expect(frozenStats.completed.adr.value).toBe(100);

  // New mapEpoch clears regulationBreaks automatically.
  acc = reduceMapPlayerStats(acc, {
    mapEpoch: 2,
    continuity: 'baseline',
    observation: makeObs(7, 'freezetime', 0, { ct: 0, t: 0 }, 0, 0),
  });
  expect(acc.regulationBreaks?.halftime).toBeUndefined();
});

it('preserves first match identity verification across context metadata refresh and mapEpoch changes', async () => {
  const { createIdentityResolver } = await import('@mizar/core/identity');
  const template: MatchContext = JSON.parse(
    readFileSync(
      new URL('../../../packages/protocol/test/fixtures/match-document-v1.json', import.meta.url),
      'utf8',
    ),
  );
  const lineups = (steam64: readonly string[], prefix: string) =>
    steam64.map((id, index) => ({
      playerId: `player-${prefix}-${index + 1}`,
      displayName: `${prefix.toUpperCase()}${index + 1}`,
      avatarUrl: null,
      isStarter: true,
      steam64: id,
    }));
  const mapNames = ['de_ancient', 'de_mirage', 'de_overpass'] as const;
  const context: MatchContext = {
    ...template,
    entrants: {
      a: { ...template.entrants.a, players: lineups(ids.slice(0, 5), 'a') },
      b: { ...template.entrants.b, players: lineups(ids.slice(5, 10), 'b') },
    },
    maps: mapNames.map((mapName, index) => ({
      mapId: `map-${index + 1}`,
      mapOrder: index + 1,
      mapName,
      pickedByEntryId: null,
      teamAStartSide: null,
      scoreA: null,
      scoreB: null,
      completedAt: null,
    })),
  };
  const playersA = context.entrants.a.players.slice(0, 5);
  const playersB = context.entrants.b.players.slice(0, 5);
  const makePlayers = (countA: number, countB: number) => [
    ...playersA.slice(0, countA).map((p, i) => ({
      sourcePlayerId: p.steam64!,
      displayName: p.displayName ?? `A${i}`,
      side: 'CT' as const,
      observerSlot: i + 1,
    })),
    ...playersB.slice(0, countB).map((p, i) => ({
      sourcePlayerId: p.steam64!,
      displayName: p.displayName ?? `B${i}`,
      side: 'T' as const,
      observerSlot: i + 6,
    })),
  ];

  const resolver = createIdentityResolver(context);
  const map1 = resolver.resolve({
    sourceGeneration: 0,
    mapEpoch: 1,
    mapName: mapNames[0],
    mapPhase: 'live',
    allPlayersCoverage: 'present',
    allPlayers: makePlayers(5, 5),
  });
  expect(map1.state).toBe('matched');

  // Ordinary metadata refresh re-binds same matchId & rosters.
  resolver.bind({
    ...context,
    entrants: {
      ...context.entrants,
      a: { ...context.entrants.a, name: 'Refreshed Name A' },
    },
  });
  // Map 2 with 9 players still stays matched once both sides are proven.
  const map2 = resolver.resolve({
    sourceGeneration: 1,
    mapEpoch: 2,
    mapName: mapNames[1],
    mapPhase: 'live',
    allPlayersCoverage: 'present',
    allPlayers: makePlayers(5, 4),
  });
  expect(map2.state).toBe('matched');

  // Switching to a different matchId resets verification and requires 5v5 again.
  resolver.bind({ ...context, matchId: `${context.matchId}-other` });
  const otherMatch = resolver.resolve({
    sourceGeneration: 2,
    mapEpoch: 3,
    mapName: mapNames[0],
    mapPhase: 'live',
    allPlayersCoverage: 'present',
    allPlayers: makePlayers(5, 4),
  });
  expect(otherMatch.state).toBe('degraded');
});
