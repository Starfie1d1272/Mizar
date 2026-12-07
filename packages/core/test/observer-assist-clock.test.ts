import { expect, it } from 'vitest';
import {
  ObserverHintTimeline,
  type ObserverProgramView,
} from '../src/projection/observer-assist.js';
import type { PlayerDeathGameEvent } from '../src/game-events/index.js';

const settings = { enabled: true, leadSeconds: 5, delaySeconds: 120 };
const players = Array.from({ length: 10 }, (_, i) => ({
  sourcePlayerId: `player-${i}`,
  lineupEvidence: 'current' as const,
  lifeState: 'alive' as const,
  displayName: `Player ${i}`,
  observerSlot: i,
}));

function program(
  now: number,
  options: { mapEpoch?: number; mapName?: string; roundNumber?: number; phase?: string } = {},
): ObserverProgramView {
  return {
    cursor: {
      producerInstanceId: 'test',
      liveSessionId: 'session',
      runtimeSeq: now,
      programSourceGeneration: 1,
      programReceiveSequence: now,
      mapEpoch: options.mapEpoch ?? 1,
    },
    status: { telemetry: 'fresh', identity: 'matched' } as ObserverProgramView['status'],
    match: { matchId: 'match' },
    map: { name: options.mapName ?? 'de_test', roundNumber: options.roundNumber ?? 6 },
    clock: {
      phase: (options.phase ?? 'live') as NonNullable<ObserverProgramView['clock']>['phase'],
    },
    round: { phase: 'live', winnerSide: 'unknown' },
    coverage: { allPlayers: 'present', round: 'present' },
    players,
  };
}

function death(
  generation: number,
  sequence: number,
  now: number,
  options: { mapName?: string; roundsCompleted?: number; sourceArrivalMonotonicMs?: number } = {},
): PlayerDeathGameEvent {
  return {
    kind: 'player-death',
    cursor: {
      kind: 'cs2-cstv',
      role: 'lookahead',
      generation,
      sequence,
      tick: sequence,
      observedAt: '2026-10-30T00:00:00Z',
      observedMonotonicMs: now,
      ...(options.sourceArrivalMonotonicMs === undefined
        ? {}
        : { sourceArrivalMonotonicMs: options.sourceArrivalMonotonicMs }),
      mapName: options.mapName ?? 'de_test',
      ticksPerSecond: 64,
      roundsCompleted: options.roundsCompleted ?? 6,
    },
    attacker: { sourcePlayerId: 'player-0' },
    victim: { sourcePlayerId: 'player-1' },
    weapon: 'ak47',
    assistedFlash: false,
    headshot: false,
    penetratedObjects: 0,
    noScope: false,
    throughSmoke: false,
    attackerBlind: false,
    attackerInAir: false,
  };
}

const early = { connected: true, fresh: true, sameMap: true, generation: 1 };

it('displays lookahead hints with local residence compensation during lead window', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  // Observed at 1500ms with 500ms residence -> sourceArrivalMonotonicMs = 1000ms -> due at 121000ms.
  timeline.consume(death(1, 1, 1500, { sourceArrivalMonotonicMs: 1000 }));
  expect(timeline.project(program(115000), settings, 115000, early).observer).toMatchObject({
    state: 'ready',
    waitingReason: 'buffering',
    hints: [],
  });
  expect(timeline.project(program(116500), settings, 116500, early).observer).toMatchObject({
    state: 'ready',
    waitingReason: null,
    hints: [
      {
        id: '1',
        remainingSeconds: 4.5,
        attacker: { name: 'Player 0', observerSlot: 0 },
        victim: { name: 'Player 1', observerSlot: 1 },
      },
    ],
  });
  expect(timeline.getDiagnostics()).toMatchObject({
    receivedEvents: 1,
    acceptedDeaths: 1,
    pending: 1,
    timingBasis: { localResidence: 1, receipt: 0 },
  });
});

it('continues showing cached hints when early source disconnects, fails, or ends', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 1000));

  for (const source of [
    { connected: false, fresh: false, sameMap: true, generation: 1, state: 'reconnecting' },
    { connected: false, fresh: false, sameMap: true, generation: 1, state: 'failed' },
    { connected: false, fresh: false, sameMap: true, generation: 1, state: 'ended' },
  ]) {
    expect(timeline.project(program(116500), settings, 116500, source).observer).toMatchObject({
      state: 'ready',
      hints: [{ id: '1', remainingSeconds: 4.5 }],
    });
  }
});

it('retains cached kills across same-map reconnect and accepts new kills', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 1000));

  const reconnected = { ...early, generation: 2 };
  timeline.project(program(5000), settings, 5000, reconnected);
  timeline.consume(death(2, 1, 6000));

  expect(
    timeline.project(program(116500), settings, 116500, reconnected).observer?.hints,
  ).toMatchObject([{ id: '1' }]);
  expect(
    timeline.project(program(121500), settings, 121500, reconnected).observer?.hints,
  ).toMatchObject([{ id: '2' }]);
});

it('relaxes 10-player requirement when attacker and victim are matched', () => {
  const timeline = new ObserverHintTimeline();
  const partialProgram: ObserverProgramView = {
    ...program(0),
    coverage: { allPlayers: 'degraded', round: 'present' },
    players: [
      { ...players[0]!, observerSlot: 1 },
      { ...players[1]!, observerSlot: 1 }, // conflicting slot -> null
    ],
  };
  timeline.project(partialProgram, settings, 0, early);
  timeline.consume(death(1, 1, 1000));
  expect(
    timeline.project(
      { ...partialProgram, cursor: { ...partialProgram.cursor, runtimeSeq: 116500 } },
      settings,
      116500,
      early,
    ).observer?.hints,
  ).toEqual([
    {
      id: '1',
      remainingSeconds: 4.5,
      attacker: { name: 'Player 0', observerSlot: null },
      victim: { name: 'Player 1', observerSlot: null },
    },
  ]);
});

it('clears buffered kills only when switching between valid matches', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 1000));
  timeline.project({ ...program(2000), match: null }, settings, 2000, early);
  expect(timeline.getDiagnostics().pending).toBe(1);
  timeline.project({ ...program(3000), match: { matchId: 'another' } }, settings, 3000, early);
  expect(timeline.getDiagnostics()).toMatchObject({ pending: 0, evictions: { contextReset: 1 } });
});

it('keeps hints while paused and clears them when disabled', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 1000));

  expect(
    timeline.project(program(116500, { phase: 'paused' }), settings, 116500, early).observer,
  ).toMatchObject({
    state: 'ready',
    hints: [{ id: '1' }],
  });

  expect(
    timeline.project(program(116500), { ...settings, enabled: false }, 116500, early),
  ).toMatchObject({
    availability: 'unavailable',
  });
  expect(timeline.getDiagnostics().pending).toBe(0);
  expect(timeline.getDiagnostics().evictions.contextReset).toBe(1);
});

it('reports source-ended when queue is empty and source state is ended', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 1000));

  // Queued hints continue counting down even after source ends
  const whileQueued = timeline.project(program(116500), settings, 116500, {
    connected: false,
    fresh: false,
    sameMap: true,
    generation: 1,
    state: 'ended',
  });
  expect(whileQueued.availability).toBe('available');
  expect(whileQueued.observer?.hints).toHaveLength(1);

  // Once expired, empty queue + ended source emits source-ended (distinct from source-disconnected/stale)
  const afterExpired = timeline.project(program(122000), settings, 122000, {
    connected: false,
    fresh: false,
    sameMap: true,
    generation: 1,
    state: 'ended',
  });
  expect(afterExpired.availability).toBe('unavailable');
  expect(afterExpired.observer?.waitingReason).toBe('source-ended');
  expect(timeline.getDiagnostics().evictions.expiredBeforeWindow).toBe(1);
});

it('retains future kills and mismatched maps without reporting early evictions', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 1000));
  timeline.consume(death(1, 2, 1500, { mapName: 'de_other' }));
  timeline.project(program(5000, { roundNumber: 7 }), settings, 5000, early);
  expect(timeline.getDiagnostics()).toMatchObject({
    pending: 2,
    evictions: { occurredBeforeWindow: 0, contextReset: 0 },
  });
});

it('excludes published hints from unpublished evictions so acceptedDeaths reconciles', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0, { roundNumber: 6 }), settings, 0, early);
  timeline.consume(death(1, 1, 1000, { roundsCompleted: 6 }));

  const live = timeline.project(program(116500, { roundNumber: 6 }), settings, 116500, early);
  expect(live.observer?.hints).toHaveLength(1);
  timeline.recordPublished(live.observer!.hints);

  // Published hint expires naturally after 121s -> must NOT be counted as an unpublished eviction
  timeline.project(program(122000, { roundNumber: 6 }), settings, 122000, early);
  const diag = timeline.getDiagnostics();
  expect(diag.acceptedDeaths).toBe(1);
  expect(diag.publishedHints).toBe(1);
  expect(diag.evictions).toEqual({
    occurredBeforeWindow: 0,
    occurredDuringWindow: 0,
    expiredBeforeWindow: 0,
    protocolCapHit: 0,
    contextReset: 0,
    capacityOverflow: 0,
  });
});

it('preserves round 16 kills through the five-second round-over transition', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0, { roundNumber: 15 }), settings, 0, early);
  timeline.consume(death(1, 1, 0, { roundsCompleted: 16 }));
  const dead = players.map((player, index) => ({
    ...player,
    lifeState: index < 7 ? ('dead' as const) : ('alive' as const),
  }));
  for (const now of [1000, 3000, 6000]) {
    const current = program(now, { roundNumber: 16 });
    timeline.project(
      { ...current, players: dead, round: { phase: 'over', winnerSide: 'unknown' } },
      settings,
      now,
      early,
    );
  }
  const current = program(7000, { roundNumber: 16 });
  timeline.project(
    { ...current, round: { phase: 'freezetime', winnerSide: 'unknown' } },
    settings,
    7000,
    early,
  );
  expect(
    timeline.project(program(115000, { roundNumber: 16 }), settings, 115000, early).observer?.hints,
  ).toHaveLength(1);
});

it('requires fresh positive evidence inside the display window before removing a kill', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 0));
  const dead = {
    ...program(1000),
    players: players.map((p, i) => (i === 1 ? { ...p, lifeState: 'dead' as const } : p)),
  };
  timeline.project(dead, settings, 1000, early);
  expect(timeline.getDiagnostics().pending).toBe(1);
  for (const variant of [
    { ...dead, round: null },
    { ...dead, round: { phase: 'over' as const, winnerSide: 'unknown' as const } },
    { ...dead, round: { phase: 'freezetime' as const, winnerSide: 'unknown' as const } },
    { ...dead, status: { ...dead.status, telemetry: 'stale' as const } },
    {
      ...dead,
      match: null,
      status: { ...dead.status, identity: 'mismatch' as const, telemetry: 'stale' as const },
    },
  ])
    expect(timeline.project(variant, settings, 115000, early).observer?.hints).toHaveLength(1);
  timeline.recordPublished(timeline.project(dead, settings, 114999, early).observer?.hints ?? []);
  expect(timeline.project(dead, settings, 115000, early).observer?.hints).toHaveLength(0);
  expect(timeline.getDiagnostics()).toMatchObject({
    evictions: { occurredBeforeWindow: 1 },
    matchedTimingSummary: { count: 1, lastDueRemainingMs: 5000 },
  });
});

it('ends a published hint when the death becomes reliable', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 0));
  const hints = timeline.project(program(115000), settings, 115000, early).observer!.hints;
  timeline.recordPublished(hints);
  const view = program(116000);
  timeline.project(
    {
      ...view,
      players: players.map((p, i) => (i === 1 ? { ...p, lifeState: 'dead' as const } : p)),
    },
    settings,
    116000,
    early,
  );
  expect(timeline.getDiagnostics().evictions.occurredDuringWindow).toBe(1);
});

it('plays the old map tail and queues the next map across reconnect and source end', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  timeline.consume(death(1, 1, 0));
  timeline.consume(death(2, 1, 1000, { mapName: 'de_next' }));
  const ended = { ...early, connected: false, fresh: false, state: 'ended' };
  const reconnected = {
    ...program(115000, { mapEpoch: 2 }),
    cursor: { ...program(115000).cursor, liveSessionId: 'reconnected', mapEpoch: 2 },
  };
  expect(timeline.project(reconnected, settings, 115000, ended).observer?.hints).toMatchObject([
    { id: '1' },
  ]);
  expect(timeline.getDiagnostics()).toMatchObject({ pending: 2, evictions: { contextReset: 0 } });
  expect(
    timeline.project(program(116000, { mapName: 'de_next', mapEpoch: 3 }), settings, 116000, ended)
      .observer?.hints,
  ).toMatchObject([{ id: '2' }]);
});

it('delivers ten simultaneous kills and falls back to event names without tick rate', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  for (let i = 0; i < 10; i++) {
    const event = death(1, i + 1, i * 100);
    const cursor = { ...event.cursor };
    delete cursor.ticksPerSecond;
    timeline.consume({
      ...event,
      cursor,
      attacker: { sourcePlayerId: 'missing', displayName: 'Early' },
    });
  }
  const hints = timeline.project({ ...program(116000), players: [] }, settings, 116000, early)
    .observer!.hints;
  expect(hints).toHaveLength(10);
  expect(hints[0]?.attacker).toEqual({ name: 'Early', observerSlot: null });
  expect(hints[0]?.victim).toEqual({ name: '选手', observerSlot: null });
});

it('limits abnormal protocol output to 128 and records the cap', () => {
  const timeline = new ObserverHintTimeline();
  timeline.project(program(0), settings, 0, early);
  for (let i = 0; i < 129; i++) timeline.consume(death(1, i + 1, 0));
  expect(timeline.project(program(115000), settings, 115000, early).observer?.hints).toHaveLength(
    128,
  );
  expect(timeline.getDiagnostics().evictions.protocolCapHit).toBe(1);
});

it('shows hints with fresh mismatch, no match, paused clock, or missing round evidence', () => {
  for (const variant of [
    'mismatch',
    'unbound',
    'paused',
    'missing-round',
    'missing-event-round',
  ] as const) {
    const timeline = new ObserverHintTimeline();
    timeline.project(program(0), settings, 0, early);
    const event = death(1, 1, 0);
    if (variant === 'missing-event-round')
      delete (event.cursor as { roundsCompleted?: number }).roundsCompleted;
    timeline.consume(event);
    const base = program(115000);
    const view: ObserverProgramView = {
      ...base,
      match: variant === 'unbound' ? null : base.match,
      status: variant === 'mismatch' ? { ...base.status, identity: 'mismatch' } : base.status,
      clock: variant === 'paused' ? { phase: 'paused' } : base.clock,
      coverage: variant === 'missing-round' ? { ...base.coverage, round: 'absent' } : base.coverage,
      players: players.map((p, i) => (i === 1 ? { ...p, lifeState: 'dead' } : p)),
    };
    // Identity, match and pause are not reasons to hide a hint; use an uncertain
    // phase so those cases do not supply independent positive death evidence.
    expect(
      timeline.project({ ...view, round: null }, settings, 115000, early).observer?.hints,
    ).toHaveLength(1);
  }
});

it('recognizes a later live or freezetime round only inside the window', () => {
  for (const phase of ['live', 'freezetime'] as const) {
    const timeline = new ObserverHintTimeline();
    timeline.project(program(0), settings, 0, early);
    timeline.consume(death(1, 1, 0));
    const later = {
      ...program(1000, { roundNumber: 7 }),
      round: { phase, winnerSide: 'unknown' as const },
    };
    timeline.project(later, settings, 1000, early);
    expect(timeline.getDiagnostics().pending).toBe(1);
    timeline.project(later, settings, 115000, early);
    expect(timeline.getDiagnostics().evictions.occurredBeforeWindow).toBe(1);
  }
});
