import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatchContext } from '@mizar/core/match-context';
import type { LiveSnapshotV1 } from '@mizar/protocol/output';
import {
  createSeriesProgress,
  makeSeriesProgressCheckpoint,
  seriesCheckpointIdentity,
} from '@mizar/core/series-progress';
import type { TelemetryObservation } from '@mizar/core/telemetry';
import type { MatchContextBinding } from '../src/match-context/index.js';
import { createLocalWebOriginPolicy } from '../src/local-web/origin-policy.js';
import { registerManagedSourceRoutes } from '../src/telemetry/managed-source.js';
import { registerOperatorCommandRoutes } from '../src/operator/controller.js';
import { OutputService } from '../src/output/service.js';
import { ReliableOutbox } from '../src/output/reliable-outbox.js';
import { createProjectionCoordinator } from '../src/projections/projection-coordinator.js';
import { createProgramRuntime } from '../src/runtime/program-runtime.js';
import { JsonSeriesProgressCheckpointStore } from '../src/series-progress/checkpoint-store.js';
import {
  createCstvSourceManagers,
  selectCstvSources,
} from '../src/telemetry/cstv-source-manager.js';
import { createObserverAssistScope } from '../src/telemetry/observer-assist-scope.js';
import {
  registerWorkspaceObserver,
  WorkspaceObserver,
} from '../src/telemetry/observer-workspace.js';
import { ObserverSettingsStore } from '../src/telemetry/observer-settings.js';

type Roster = readonly [readonly string[], readonly string[]];
const ROSTER_A: Roster = [
  [
    '76561198000000001',
    '76561198000000002',
    '76561198000000003',
    '76561198000000004',
    '76561198000000005',
  ],
  [
    '76561198000000006',
    '76561198000000007',
    '76561198000000008',
    '76561198000000009',
    '76561198000000010',
  ],
];
const ROSTER_B: Roster = [
  [
    '76561198000000011',
    '76561198000000012',
    '76561198000000013',
    '76561198000000014',
    '76561198000000015',
  ],
  [
    '76561198000000016',
    '76561198000000017',
    '76561198000000018',
    '76561198000000019',
    '76561198000000020',
  ],
];

const toPlayers = (ids: readonly string[], prefix: string) =>
  ids.map((steam64, i) => ({
    playerId: `${prefix}-p${i + 1}`,
    displayName: `${prefix}${i + 1}`,
    steam64,
    avatarUrl: null,
    isStarter: true,
  }));

function makeMatch(matchId: string, maps: readonly string[], [a, b]: Roster): MatchContext {
  const tag = matchId.slice(0, 35);
  return {
    matchId,
    competition: {
      competitionId: '00000000-0000-4000-8000-000000000001',
      name: 'Test Cup',
      themeColor: null,
    },
    format: maps.length > 1 ? 'bo3' : 'bo1',
    status: 'in_progress',
    scheduledAt: '2026-11-29T00:00:00.000Z',
    entrants: {
      a: {
        entryId: `${tag}a`,
        name: `${matchId} A`,
        logoUrl: null,
        rosterId: null,
        players: toPlayers(a, `${tag}A`),
      },
      b: {
        entryId: `${tag}b`,
        name: `${matchId} B`,
        logoUrl: null,
        rosterId: null,
        players: toPlayers(b, `${tag}B`),
      },
    },
    maps: maps.map((mapName, i) => ({
      mapId: `${tag}${i + 1}`,
      mapOrder: i + 1,
      mapName,
      pickedByEntryId: `${tag}a`,
      teamAStartSide: 'CT',
      scoreA: null,
      scoreB: null,
      completedAt: null,
    })),
    veto: [],
  } as unknown as MatchContext;
}

const makeBinding = (context: MatchContext): MatchContextBinding =>
  ({
    origin: 'online',
    freshness: 'fresh',
    context,
    diagnostics: [],
  }) as unknown as MatchContextBinding;

function makeObservation(
  seq: number,
  mapName: string,
  [ctIds, tIds]: Roster,
  ctScore = 0,
  tScore = 0,
  phase: 'live' | 'gameover' | 'warmup' = 'live',
): TelemetryObservation {
  const toSide = (ids: readonly string[], side: 'CT' | 'T', offset: number) =>
    ids.map((sourcePlayerId, i) => ({
      sourcePlayerId,
      displayName: `${side}${i + 1}`,
      side,
      observerSlot: i + offset,
      activity: 'playing' as const,
      position: { x: 100, y: 200, z: 0 },
      forward: { x: 1, y: 0, z: 0 },
      state: { health: 100 },
      matchStats: { kills: 0, assists: 0, deaths: 0, mvps: 0, score: 0 },
      weapons: [],
    }));
  return {
    receive: {
      sequence: seq,
      receivedAt: new Date(Date.parse('2026-11-29T00:00:00.000Z') + seq * 100).toISOString(),
      receivedMonotonicMs: 1000 + seq * 100,
    },
    source: { kind: 'cs2-gsi' },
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
      map: {
        name: mapName,
        mode: 'competitive',
        phase,
        roundNumber: phase === 'warmup' ? 0 : ctScore + tScore + 1,
        sides: { ct: { score: ctScore }, t: { score: tScore } },
      },
      round: { phase: 'live' },
      phaseCountdowns: { phase: 'live', endsInSeconds: 100 },
      player: { sourcePlayerId: ctIds[0]! },
      allPlayers: [...toSide(ctIds, 'CT', 1), ...toSide(tIds, 'T', 6)],
      bomb: { state: 'carried' },
    },
  };
}

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length))
    rmSync(dir, { recursive: true, force: true });
});

function claimedSource(
  binding: MatchContextBinding,
  producerInstanceId: string,
  liveSessionId = 'live-1',
) {
  return {
    baseUrl: 'https://example.com',
    installationId: 'install-1',
    competitionId: binding.context.competition!.competitionId,
    matchId: binding.context.matchId,
    producerInstanceId,
    liveSessionId,
    authorityRevision: 1,
  };
}

describe('Direct match switching & source continuity isolation', () => {
  it.each([
    {
      label: 'same-map different-roster (live 12:8 -> 13:8)',
      mapB: 'de_mirage',
      rosterB: ROSTER_B,
      resumePhase: 'warmup' as const,
    },
    {
      label: 'same-map same-roster (live 12:8 -> gameover 13:8)',
      mapB: 'de_mirage',
      rosterB: ROSTER_A,
      resumePhase: 'warmup' as const,
    },
    {
      label: 'cross-map (Mirage -> Inferno)',
      mapB: 'de_inferno',
      rosterB: ROSTER_B,
      resumePhase: 'live' as const,
    },
  ])(
    'isolates SeriesProgress, website LIVE, and reliable events on $label until mapEpoch advances',
    async ({ mapB, rosterB, resumePhase }) => {
      const dir = makeTempDir('mizar-iso-');
      const checkpointStore = new JsonSeriesProgressCheckpointStore({
        filePath: join(dir, 'ckpt.json'),
      });
      const delivered: string[] = [];
      const outputService = new OutputService({
        exactSource: () => claimedSource(binding, 'prod-1'),
        outbox: new ReliableOutbox(join(dir, 'outbox.json')),
        sink: {
          send: async (e) => {
            delivered.push(e.matchId);
            return { status: 'accepted' };
          },
        },
        now: () => new Date('2026-11-29T00:00:00.000Z'),
      });
      await outputService.start();

      const matchA = makeMatch('11111111-1111-4111-8111-111111111110', ['de_mirage'], ROSTER_A);
      const matchB = makeMatch('22222222-2222-4222-8222-222222222220', [mapB], rosterB);
      let binding = makeBinding(matchA);
      const runtime = createProgramRuntime('prod-1', {
        liveSession: { kind: 'bound', liveSessionId: 'live-1' },
        seriesProgressCheckpointStore: checkpointStore,
      });
      let now = 2000;
      const coordinator = createProjectionCoordinator({
        programRuntime: runtime,
        cstvSources: createCstvSourceManagers(),
        matchContextBinding: binding,
        nowMonotonicMs: () => now,
      });
      const commit = (obs: TelemetryObservation) => {
        const r = runtime.acceptObservation(obs);
        now = Math.max(
          now,
          r.snapshot.current.programSource.lastAccepted?.receivedMonotonicMs ?? now,
        );
        const bundle = coordinator.afterRuntimeMutation(r);
        outputService.afterRuntimeMutation(r, bundle, binding);
        return bundle;
      };

      coordinator.setMatchContextBinding(binding, runtime.bindContext(matchA, 'online'));
      commit(makeObservation(1, 'de_mirage', ROSTER_A, 12, 8, 'live'));
      await vi.waitFor(() => expect(delivered).toContain(matchA.matchId));

      // Switch directly to Match B while CS2 continues sending Match A live & gameover heartbeats.
      binding = makeBinding(matchB);
      outputService.setBinding(binding);
      const switchBundle = coordinator.setMatchContextBinding(
        binding,
        runtime.bindContext(matchB, 'online'),
      );
      outputService.setCurrent(switchBundle, binding);
      expect(outputService.currentStatus().snapshot).toBeNull();

      commit(makeObservation(2, 'de_mirage', ROSTER_A, 12, 8, 'live'));
      commit(makeObservation(3, 'de_mirage', ROSTER_A, 13, 8, 'gameover'));

      const blockedSnap = runtime.getSnapshot();
      expect(blockedSnap.telemetryEligibleForMatch).toBe(false);
      expect(blockedSnap.seriesProgress?.bindingState).toBe('unbound');
      expect(blockedSnap.seriesProgress?.score).toEqual({ a: 0, b: 0 });
      expect(blockedSnap.seriesProgress?.maps[0]?.roundHistory.rounds).toEqual([]);
      expect(outputService.currentStatus().snapshot).toBeNull();
      expect(delivered.filter((id) => id === matchB.matchId)).toEqual([]);

      // Once CS2 advances mapEpoch (same-map warmup restart or map change), Match B binds & syncs.
      if (resumePhase === 'warmup') {
        commit(makeObservation(4, mapB, rosterB, 0, 0, 'warmup'));
      }
      const liveBundle = commit(makeObservation(5, mapB, rosterB, 0, 0, 'live'));
      expect(runtime.getSnapshot().telemetryEligibleForMatch).toBe(true);
      expect(liveBundle.operator.seriesProgress?.currentMapOrder).toBe(1);
      expect(outputService.currentStatus().snapshot?.matchId).toBe(matchB.matchId);
      await outputService.retry();
      await vi.waitFor(() => expect(delivered).toContain(matchB.matchId), { timeout: 3000 });

      await outputService.close();
      await runtime.close();
    },
  );

  it('immediately binds Match B when mis-selected Match A never consumed the live execution', async () => {
    const matchA = makeMatch('11111111-1111-4111-8111-111111111111', ['de_mirage'], ROSTER_A);
    const matchB = makeMatch('22222222-2222-4222-8222-222222222221', ['de_mirage'], ROSTER_B);
    const runtime = createProgramRuntime('prod-misselect');

    runtime.bindContext(matchA, 'online');
    runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_B, 5, 3, 'live'));
    expect(runtime.getSnapshot().telemetryEligibleForMatch).toBe(false);
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('unbound');

    // Switching to the actual Match B immediately accepts the running execution.
    const snapB = runtime.bindContext(matchB, 'online');
    expect(snapB.telemetryEligibleForMatch).toBe(true);
    expect(snapB.seriesProgress?.bindingState).toBe('bound');
    expect(snapB.seriesProgress?.currentMapOrder).toBe(1);
    await runtime.close();
  });

  it('restores Match A on A -> B -> A switchback while keeping B clean', async () => {
    const dir = makeTempDir('mizar-aba-');
    const store = new JsonSeriesProgressCheckpointStore({ filePath: join(dir, 'ckpt.json') });
    const matchA = makeMatch('11111111-1111-4111-8111-111111111112', ['de_mirage'], ROSTER_A);
    const matchB = makeMatch('22222222-2222-4222-8222-222222222222', ['de_inferno'], ROSTER_B);
    const runtime = createProgramRuntime('prod-aba', { seriesProgressCheckpointStore: store });

    runtime.bindContext(matchA, 'online');
    runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_A, 4, 2));
    runtime.bindContext(matchB, 'online');
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('unbound');

    const restoredA = runtime.bindContext(matchA, 'online');
    expect(restoredA.seriesProgress?.matchId).toBe(matchA.matchId);
    expect(restoredA.seriesProgress?.currentMapOrder).toBe(1);
    expect(restoredA.telemetryEligibleForMatch).toBe(true);

    await runtime.flushSeriesProgressCheckpoint(true);
    expect(store.load(seriesCheckpointIdentity(matchB))?.progress.bindingState).toBe('unbound');
    await runtime.close();
  });

  it('delivers in-flight un-ACKed Match A reliable event with original matchId/mapName after switching', async () => {
    const dir = makeTempDir('mizar-inflight-');
    let releaseFirst: (() => void) | undefined;
    const delivered: {
      matchId: string;
      kind: string;
      mapName: string | null;
    }[] = [];
    let sends = 0;

    const outputService = new OutputService({
      exactSource: () => claimedSource(binding, 'prod-inflight'),
      outbox: new ReliableOutbox(join(dir, 'outbox.json')),
      sink: {
        send: async (e) => {
          if (++sends === 1)
            await new Promise<void>((r) => {
              releaseFirst = r;
            });
          delivered.push({
            matchId: e.matchId,
            kind: e.kind,
            mapName: e.mapName ?? null,
          });
          return { status: 'accepted' };
        },
      },
      now: () => new Date('2026-11-29T00:00:00.000Z'),
    });
    await outputService.start();

    const matchA = makeMatch('11111111-1111-4111-8111-111111111113', ['de_mirage'], ROSTER_A);
    const matchB = makeMatch('22222222-2222-4222-8222-222222222223', ['de_inferno'], ROSTER_B);
    let binding = makeBinding(matchA);
    const runtime = createProgramRuntime('prod-inflight', {
      liveSession: { kind: 'bound', liveSessionId: 'live-1' },
    });
    let now = 2000;
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: createCstvSourceManagers(),
      matchContextBinding: binding,
      nowMonotonicMs: () => now,
    });
    const commit = (obs: TelemetryObservation) => {
      const r = runtime.acceptObservation(obs);
      now = Math.max(
        now,
        r.snapshot.current.programSource.lastAccepted?.receivedMonotonicMs ?? now,
      );
      outputService.afterRuntimeMutation(r, coordinator.afterRuntimeMutation(r), binding);
    };

    coordinator.setMatchContextBinding(binding, runtime.bindContext(matchA, 'online'));
    commit(makeObservation(1, 'de_mirage', ROSTER_A, 3, 1));
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf('function'));

    binding = makeBinding(matchB);
    outputService.setBinding(binding);
    coordinator.setMatchContextBinding(binding, runtime.bindContext(matchB, 'online'));
    commit(makeObservation(2, 'de_inferno', ROSTER_B, 0, 0));

    releaseFirst!();
    await outputService.retry();
    await vi.waitFor(
      () =>
        expect(
          delivered.some((d) => d.matchId === matchB.matchId && d.kind === 'map_started'),
        ).toBe(true),
      { timeout: 3000 },
    );

    const matchAMapStarted = delivered.filter(
      (d) => d.matchId === matchA.matchId && d.kind === 'map_started',
    );
    const matchBMapStarted = delivered.filter(
      (d) => d.matchId === matchB.matchId && d.kind === 'map_started',
    );
    expect(matchAMapStarted).toHaveLength(1);
    expect(matchAMapStarted[0]).toMatchObject({ matchId: matchA.matchId, mapName: 'de_mirage' });
    expect(matchBMapStarted).toHaveLength(1);
    expect(matchBMapStarted[0]).toMatchObject({ matchId: matchB.matchId, mapName: 'de_inferno' });

    await outputService.close();
    await runtime.close();
  });

  it('starts LIVE for a trusted lineup difference and re-enqueues after the planned map binding changes', async ({
    onTestFinished,
  }) => {
    const dir = makeTempDir('mizar-lineup-start-');
    const match = makeMatch(
      '11111111-1111-4111-8111-111111111114',
      ['de_mirage', 'de_inferno', 'de_nuke'],
      ROSTER_A,
    );
    const observed: Roster = [[...ROSTER_A[0].slice(0, 4), ROSTER_B[0][0]!], ROSTER_A[1]];
    const binding = makeBinding(match);
    const runtime = createProgramRuntime('prod-lineup-start', {
      liveSession: { kind: 'bound', liveSessionId: 'live-1' },
    });
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: createCstvSourceManagers(),
      matchContextBinding: binding,
      nowMonotonicMs: () => 2000,
    });
    const output = new OutputService({
      exactSource: () => claimedSource(binding, 'prod-lineup-start'),
      outbox: new ReliableOutbox(join(dir, 'outbox.json')),
      now: () => new Date('2026-11-29T00:00:00.000Z'),
    });
    const live = vi.fn(async () => {});
    output.subscribe({ send: live });
    onTestFinished(async () => {
      await output.close();
      await runtime.close();
    });
    await output.start();
    coordinator.setMatchContextBinding(binding, runtime.bindContext(match, 'online'));

    const result = runtime.acceptObservation(makeObservation(1, 'de_mirage', observed, 3, 1));
    const bundle = coordinator.afterRuntimeMutation(result);
    const newMapId = '11111111-1111-4111-8111-111111111119';
    const revised = makeBinding({
      ...match,
      maps: match.maps.map((map) =>
        map.mapOrder === 1 ? { ...map, mapId: newMapId, mapName: 'DE_MIRAGE' } : map,
      ),
    });
    output.afterRuntimeMutation(result, bundle, revised);
    expect(output.getReliableRecords()).toHaveLength(0);

    output.afterRuntimeMutation(result, bundle, binding);
    const first = output.getReliableRecords().map(({ event }) => event);
    expect(first).toMatchObject([
      { kind: 'match_started', mapId: match.maps[0]!.mapId },
      { kind: 'map_started', mapId: match.maps[0]!.mapId },
    ]);
    expect(output.current()).toMatchObject({
      map: { mapId: match.maps[0]!.mapId },
      capability: { lineupMismatchOnly: true },
    });
    expect(live).toHaveBeenLastCalledWith(
      expect.objectContaining({ map: expect.objectContaining({ mapId: match.maps[0]!.mapId }) }),
    );
    expect(output.getReliableRecords().every(({ status }) => status === 'pending')).toBe(true);

    // Context refresh may change the plan ID while the observed map epoch stays the same.
    const rebound = {
      ...bundle,
      program: {
        ...bundle.program,
        series: {
          ...bundle.program.series!,
          maps: bundle.program.series!.maps.map((map) =>
            map.mapOrder === 1 ? { ...map, mapId: newMapId } : map,
          ),
        },
      },
    };
    output.afterRuntimeMutation(result, rebound, revised);
    output.afterRuntimeMutation(result, rebound, revised);
    const mapStarts = output
      .getReliableRecords()
      .filter(({ event }) => event.kind === 'map_started');
    expect(mapStarts.map(({ event }) => event.mapId)).toEqual([match.maps[0]!.mapId, newMapId]);
    expect(mapStarts[1]?.event.mapName).toBe('DE_MIRAGE');
    expect(mapStarts[1]?.event.idempotencyKey).not.toBe(mapStarts[0]?.event.idempotencyKey);

    let official = match;
    for (const mapOrder of [2, 3]) {
      const completedAt = '2026-11-29T00:00:05.000Z';
      official = {
        ...official,
        maps: official.maps.map((map) =>
          map.mapOrder === mapOrder - 1
            ? {
                ...map,
                completedAt,
                scoreA: mapOrder === 2 ? 13 : 7,
                scoreB: mapOrder === 2 ? 8 : 13,
              }
            : map,
        ),
      };
      const refreshed = makeBinding(official);
      coordinator.setMatchContextBinding(refreshed, runtime.bindContext(official, 'online'));
      const map = official.maps[mapOrder - 1]!;
      const opening = runtime.acceptObservation(
        makeObservation(mapOrder, map.mapName, observed, 1, 0),
      );
      output.afterRuntimeMutation(opening, coordinator.afterRuntimeMutation(opening), refreshed);
      expect(output.current()?.map.mapId).toBe(map.mapId);
      expect(output.getReliableRecords().map(({ event }) => event)).toContainEqual(
        expect.objectContaining({ kind: 'map_started', mapId: map.mapId }),
      );
    }
  });

  it('keeps repeat active commits idempotent and preserves completed map history on crash-reconnect', async () => {
    const app = Fastify();
    const token = 'a'.repeat(64);
    const match = makeMatch(
      '11111111-1111-4111-8111-111111111114',
      ['de_mirage', 'de_inferno'],
      ROSTER_A,
    );
    const runtime = createProgramRuntime('prod-source');
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: createCstvSourceManagers(),
      matchContextBinding: makeBinding(match),
      nowMonotonicMs: () => 5000,
    });
    registerManagedSourceRoutes(app, {
      controlToken: token,
      loopback: true,
      controller: { getActiveBinding: () => makeBinding(match) } as never,
      runtime,
      productionSession: () => 'session-1',
      onRuntimeCommit: (r) => void coordinator.afterRuntimeMutation(r),
    });

    const post = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/operator/runtime/managed-source',
        headers: { 'x-runtime-token': token },
        payload,
      });

    const sourceId = '11111111-1111-4111-8111-111111111111';
    const id1 = { pid: 101, created: '1', executable: 'cs2.exe' };
    const session = { action: 'session', sourceId, managedSessionIdentity: id1 };
    expect((await post(session)).statusCode).toBe(200);

    coordinator.setMatchContextBinding(makeBinding(match), runtime.bindContext(match, 'online'));
    coordinator.afterRuntimeMutation(
      runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_A, 13, 9, 'gameover')),
    );
    expect(runtime.getSnapshot().seriesProgress?.score).toEqual({ a: 1, b: 0 });

    // Repeat commit on already-active source is strictly idempotent.
    const beforeRepeat = runtime.getCurrentState();
    expect((await post(session)).statusCode).toBe(200);
    expect(runtime.getCurrentState().programSource.generation).toBe(
      beforeRepeat.programSource.generation,
    );
    expect(runtime.getCurrentState().map.epoch).toBe(beforeRepeat.map.epoch);

    // Retire dead CS2 and reconnect a new managed source on map 2 (de_inferno).
    expect((await post({ action: 'forget-session', sourceId })).statusCode).toBe(200);
    expect((await post({ action: 'forget-session', sourceId })).statusCode).toBe(200);
    expect(
      (
        await post({
          action: 'session',
          sourceId: '22222222-2222-4222-8222-222222222222',
          managedSessionIdentity: { pid: 202, created: '2', executable: 'cs2.exe' },
        })
      ).statusCode,
    ).toBe(200);

    const afterReplace = runtime.getCurrentState();
    expect(afterReplace.programSource.generation).toBeGreaterThan(
      beforeRepeat.programSource.generation,
    );
    expect(afterReplace.map.epoch).toBeGreaterThan(beforeRepeat.map.epoch);
    expect(coordinator.getCurrent().program.cursor.programSourceGeneration).toBe(
      afterReplace.programSource.generation,
    );
    expect(runtime.getSnapshot().seriesProgress?.score).toEqual({ a: 1, b: 0 });

    await coordinator.close();
    await app.close();
    await runtime.close();
  });

  it('loads legacy 1.14.0 checkpoint from actual history path with executionOwner & unverifiedProgress', async () => {
    const dir = makeTempDir('mizar-legacy-');
    const ckptPath = join(dir, 'ckpt.json');
    const match = makeMatch('11111111-1111-4111-8111-111111111115', ['de_mirage'], ROSTER_A);
    const identity = seriesCheckpointIdentity(match);
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          identity.matchId,
          identity.format,
          identity.entryAId,
          identity.entryBId,
          identity.mapPlanFingerprint,
        ]),
      )
      .digest('hex');

    const progress = createSeriesProgress(match);
    const boundProgress = {
      ...progress,
      currentMapOrder: 1,
      bindingState: 'bound' as const,
      maps: progress.maps.map((m) =>
        m.mapOrder === 1 ? { ...m, status: 'current' as const, executionMapEpoch: 1 } : m,
      ),
    };
    const legacyCheckpoint = {
      ...makeSeriesProgressCheckpoint(boundProgress),
      executionOwner: {
        liveSessionId: 'legacy-live-session',
        programSourceGeneration: 1,
        mapEpoch: 1,
        mapName: 'de_mirage',
        managedSourceId: 'legacy-source-id',
      },
      unverifiedProgress: progress,
    };
    writeFileSync(`${ckptPath}.history-${key}.json`, JSON.stringify(legacyCheckpoint));

    const runtime = createProgramRuntime('prod-reload', {
      seriesProgressCheckpointStore: new JsonSeriesProgressCheckpointStore({ filePath: ckptPath }),
    });
    const snap = runtime.bindContext(match, 'online');
    expect(snap.seriesProgress?.matchId).toBe(match.matchId);
    expect(snap.seriesProgress?.currentMapOrder).toBe(1);
    expect(snap.seriesProgress?.bindingState).toBe('bound');
    await runtime.close();
  });

  it.each(['restore', 'switch'] as const)(
    'preserves the observer through a missing binding, then handles %s',
    async (outcome) => {
      const matchA = makeMatch('11111111-1111-4111-8111-111111111116', ['de_mirage'], ROSTER_A);
      const matchB = makeMatch('22222222-2222-4222-8222-222222222226', ['de_mirage'], ROSTER_B);
      const dir = makeTempDir('mizar-assist-binding-');
      const driver = fileURLToPath(new URL('./fixtures/observer-child.mjs', import.meta.url));
      const observer = new WorkspaceObserver(async () => ({
        role: 'lookahead',
        executable: driver,
        native: driver,
        steamApi: driver,
        hostVersion: 14197,
        outputDirectory: join(dir, 'observer'),
      }));
      const app = Fastify();
      const settings = new ObserverSettingsStore();
      await settings.configure({
        enabled: true,
        nicknameSource: 'game',
        leadSeconds: 5,
        delaySeconds: 120,
      });
      const connection = {
        earlyEndpoint: '127.0.0.30:27020',
        programEndpoint: '127.0.0.30:27021',
        password: 'secret',
      };
      settings.setConnection(connection);
      registerWorkspaceObserver(app, observer, 'token', () => true, settings);
      const scope = createObserverAssistScope(settings, () => true);
      const runtime = createProgramRuntime('prod-assist');
      const base = Math.max(performance.now(), 2000);
      let now = base;
      let pending = 0;
      let deliver: Parameters<typeof observer.source.subscribeLiveGameEvents>[0] | undefined;
      let firstEvent: Parameters<NonNullable<typeof deliver>>[0] | undefined;
      const firstEventReceived = new Promise<void>((resolve) => {
        observer.source.subscribeLiveGameEvents((event) => {
          firstEvent = event;
          resolve();
        });
      });
      const subscribeEvents = observer.source.subscribeLiveGameEvents.bind(observer.source);
      vi.spyOn(observer.source, 'subscribeLiveGameEvents').mockImplementation((listener) => {
        deliver = listener;
        return subscribeEvents(listener);
      });
      const coordinator = createProjectionCoordinator({
        programRuntime: runtime,
        cstvSources: selectCstvSources(undefined, observer.source),
        observerSettings: scope.projectionSettings,
        nowMonotonicMs: () => now,
        onProjection: (bundle) => scope.observe(bundle.program),
        onObserverDiagnostics: (diagnostics) => {
          pending = diagnostics.pending;
        },
      });
      const unsubscribe = scope.subscribe({
        program: () => coordinator.getCurrent().program,
        refresh: () => coordinator.refresh(),
        refreshAssist: () => coordinator.refreshAssist(),
        mapConnectionChanged: () => {},
      });
      const bind = (match: MatchContext | undefined) =>
        coordinator.setMatchContextBinding(
          match ? makeBinding(match) : undefined,
          runtime.bindContext(match, match ? 'online' : undefined),
        );
      try {
        bind(matchA);
        coordinator.afterRuntimeMutation(
          runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_A, 0, 0, 'warmup')),
        );
        await observer.start(process.execPath, connection.earlyEndpoint, connection.password);
        // The child is asynchronous; wait for the actual first live event, rather
        // than imposing a one-second process startup budget on the test runner.
        const deadline = new AbortController();
        try {
          await Promise.race([
            firstEventReceived,
            delay(3000, undefined, { signal: deadline.signal }).then(() => {
              throw new Error(
                `Observer first event missing: ${JSON.stringify(observer.source.getHealth())}`,
              );
            }),
          ]);
        } finally {
          deadline.abort();
        }
        expect(pending).toBe(1);
        const stop = vi.spyOn(observer, 'stop');
        now = firstEvent!.cursor.observedMonotonicMs + 116_000;
        coordinator.refreshAssist();
        const before = coordinator.getCurrent().assist.observer!.hints[0]!.remainingSeconds;
        bind(undefined);
        await new Promise((resolve) => setImmediate(resolve));
        expect(settings.configured()).toEqual(connection);
        expect(stop).not.toHaveBeenCalled();
        expect(observer.view().active).toBe(true);
        now += 1000;
        coordinator.refreshAssist();
        expect(coordinator.getCurrent().assist.observer!.hints[0]!.remainingSeconds).toBeCloseTo(
          before - 1,
        );

        if (outcome === 'restore') {
          bind(matchA);
          expect(settings.configured()).toEqual(connection);
          expect(stop).not.toHaveBeenCalled();
          expect(observer.view().active).toBe(true);
          expect(firstEvent).toBeDefined();
          deliver!({
            ...firstEvent!,
            cursor: { ...firstEvent!.cursor, sequence: 99, sourceArrivalMonotonicMs: now },
          });
          expect(pending).toBe(2);
        } else {
          bind(matchB);
          expect(settings.configured()).toBeUndefined();
          expect(pending).toBe(0);
          await vi.waitFor(() => expect(stop).toHaveBeenCalled());
          expect(coordinator.getCurrent().assist.observer?.hints ?? []).toEqual([]);
        }
      } finally {
        unsubscribe();
        await coordinator.close();
        await app.close();
        await observer.close();
        await runtime.close();
      }
    },
  );

  it('keeps A isolated across A -> B -> C chained switches and brief disconnect/restore, then restores on A', async () => {
    const matchA = makeMatch('11111111-1111-4111-8111-111111111117', ['de_mirage'], ROSTER_A);
    const matchB = makeMatch('22222222-2222-4222-8222-222222222227', ['de_mirage'], ROSTER_A);
    const matchC = makeMatch('33333333-3333-4333-8333-333333333337', ['de_mirage'], ROSTER_A);
    const runtime = createProgramRuntime('prod-chain');

    runtime.bindContext(matchA, 'online');
    runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_A, 6, 4, 'live'));
    expect(runtime.getSnapshot().seriesProgress?.currentMapOrder).toBe(1);

    // Chained switches A -> B -> C keep A's execution isolated.
    runtime.bindContext(matchB, 'online');
    const snapC = runtime.bindContext(matchC, 'online');
    expect(snapC.telemetryEligibleForMatch).toBe(false);
    expect(snapC.seriesProgress?.bindingState).toBe('unbound');

    // Brief disconnect (sourceGeneration advance) and crash-restore (resetMapExecution('restore')) do NOT lift isolation.
    runtime.advanceProgramSourceGeneration({
      monotonicMs: 30_000,
      utc: '2026-11-29T00:00:30.000Z',
    });
    runtime.resetMapExecution('restore', { monotonicMs: 30_100, utc: '2026-11-29T00:00:30.100Z' });
    const afterRestore = runtime.acceptObservation(
      makeObservation(2, 'de_mirage', ROSTER_A, 6, 4, 'live'),
    );
    expect(afterRestore.snapshot.telemetryEligibleForMatch).toBe(false);
    expect(afterRestore.snapshot.seriesProgress?.bindingState).toBe('unbound');

    // Switching back to A restores eligibility immediately.
    const backToA = runtime.bindContext(matchA, 'online');
    expect(backToA.telemetryEligibleForMatch).toBe(true);
    expect(backToA.seriesProgress?.currentMapOrder).toBe(1);
    await runtime.close();
  });

  it('allows operator confirm-current-map to unblock same-map switch isolation without restarting CS2', async () => {
    const dir = makeTempDir('mizar-opbind-');
    const app = Fastify();
    const matchA = makeMatch('11111111-1111-4111-8111-111111111118', ['de_mirage'], ROSTER_A);
    const matchB = makeMatch('22222222-2222-4222-8222-222222222228', ['de_mirage'], ROSTER_A);
    let binding = makeBinding(matchA);
    const runtime = createProgramRuntime('prod-opbind', {
      liveSession: { kind: 'bound', liveSessionId: 'live-opbind' },
    });
    const outputService = new OutputService({
      exactSource: () => claimedSource(binding, 'prod-opbind', 'live-opbind'),
      outbox: new ReliableOutbox(join(dir, 'outbox.json')),
      sink: { send: async () => ({ status: 'accepted' }) },
      now: () => new Date('2026-11-29T00:00:00.000Z'),
    });
    await outputService.start();

    let now = 2000;
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: createCstvSourceManagers(),
      matchContextBinding: binding,
      nowMonotonicMs: () => now,
    });
    const originPolicy = createLocalWebOriginPolicy({
      host: '127.0.0.1',
      allowedOrigins: ['http://127.0.0.1:3000'],
    });
    registerOperatorCommandRoutes(app, {
      originPolicy,
      execute: (command) => {
        const result = runtime.executeOperatorCommand(command);
        const bundle = coordinator.refresh(result.snapshot);
        outputService.setCurrent(bundle, binding);
        return result;
      },
      getBindingState: () => {
        const current = coordinator.getCurrent();
        return {
          contextRevision: binding.context.matchId,
          operator: current.operator,
          telemetryEligibleForMatch: current.telemetryEligibleForMatch,
        };
      },
    });

    coordinator.setMatchContextBinding(binding, runtime.bindContext(matchA, 'online'));
    const r1 = runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_A, 2, 1, 'live'));
    now = 2100;
    outputService.afterRuntimeMutation(r1, coordinator.afterRuntimeMutation(r1), binding);

    // Switch to Match B on the same map & roster: isolated until operator confirms current map.
    binding = makeBinding(matchB);
    outputService.setBinding(binding);
    const switchBundle = coordinator.setMatchContextBinding(
      binding,
      runtime.bindContext(matchB, 'online'),
    );
    outputService.setCurrent(switchBundle, binding);
    expect(outputService.currentStatus().snapshot).toBeNull();

    const viewRes = await app.inject({ method: 'GET', url: '/local/v1/series-binding' });
    const view = viewRes.json().binding as {
      canBind: boolean;
      revision: string;
      targets: { mapOrder: number }[];
    };
    expect(view.canBind).toBe(true);
    expect(view.targets).toEqual([{ mapOrder: 1, mapName: 'de_mirage' }]);

    const bindRes = await app.inject({
      method: 'POST',
      url: '/operator/series/bind',
      headers: { origin: 'http://127.0.0.1:3000' },
      payload: {
        kind: 'bind-current-map-execution-to-series-map',
        mapOrder: 1,
        expectedRevision: view.revision,
        reason: 'Operator confirmed Match B map 1',
      },
    });
    expect(bindRes.statusCode).toBe(200);
    expect(bindRes.json().ok).toBe(true);
    expect(runtime.getSnapshot().telemetryEligibleForMatch).toBe(true);
    expect(outputService.currentStatus().snapshot?.matchId).toBe(matchB.matchId);

    await coordinator.close();
    await outputService.close();
    await app.close();
    await runtime.close();
  });

  it('does not mark map as consumed on map_mismatch so switching to the right-map match binds immediately', async () => {
    const matchA = makeMatch('11111111-1111-4111-8111-111111111119', ['de_inferno'], ROSTER_A);
    const matchB = makeMatch('22222222-2222-4222-8222-222222222229', ['de_mirage'], ROSTER_A);
    const runtime = createProgramRuntime('prod-map-mismatch');

    runtime.bindContext(matchA, 'online');
    runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_A, 4, 2, 'live'));
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('unbound');
    expect(runtime.getSnapshot().seriesProgress?.maps[0]?.executionMapEpoch).toBeNull();

    // Match A only emitted a map_mismatch diagnostic without binding mapEpoch -> consumedMap stays null.
    const snapB = runtime.bindContext(matchB, 'online');
    expect(snapB.telemetryEligibleForMatch).toBe(true);
    expect(snapB.seriesProgress?.bindingState).toBe('bound');
    expect(snapB.seriesProgress?.currentMapOrder).toBe(1);
    await runtime.close();
  });

  it('rejects operator confirm-current-map during gameover and leaves SeriesProgress untouched', async () => {
    const app = Fastify();
    const matchA = makeMatch('11111111-1111-4111-8111-111111111120', ['de_mirage'], ROSTER_A);
    const matchB = makeMatch('22222222-2222-4222-8222-222222222230', ['de_mirage'], ROSTER_A);
    let binding = makeBinding(matchA);
    const runtime = createProgramRuntime('prod-gameover-reject');
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: createCstvSourceManagers(),
      matchContextBinding: binding,
      nowMonotonicMs: () => 2000,
    });
    const originPolicy = createLocalWebOriginPolicy({
      host: '127.0.0.1',
      allowedOrigins: ['http://127.0.0.1:3000'],
    });
    registerOperatorCommandRoutes(app, {
      originPolicy,
      execute: (command) => {
        const result = runtime.executeOperatorCommand(command);
        coordinator.refresh(result.snapshot);
        return result;
      },
      getBindingState: () => {
        const current = coordinator.getCurrent();
        return {
          contextRevision: binding.context.matchId,
          operator: current.operator,
          telemetryEligibleForMatch: current.telemetryEligibleForMatch,
          mapEnded: current.program.map.phase === 'gameover',
        };
      },
    });

    coordinator.setMatchContextBinding(binding, runtime.bindContext(matchA, 'online'));
    coordinator.afterRuntimeMutation(
      runtime.acceptObservation(makeObservation(1, 'de_mirage', ROSTER_A, 13, 9, 'gameover')),
    );

    // Switch to Match B while CS2 is still on gameover: view.canBind is false & command is rejected.
    binding = makeBinding(matchB);
    coordinator.setMatchContextBinding(binding, runtime.bindContext(matchB, 'online'));
    const beforeProgress = structuredClone(runtime.getSnapshot().seriesProgress);

    const viewRes = await app.inject({ method: 'GET', url: '/local/v1/series-binding' });
    const view = viewRes.json().binding as { canBind: boolean; revision: string };
    expect(view.canBind).toBe(false);

    const bindRes = await app.inject({
      method: 'POST',
      url: '/operator/series/bind',
      headers: { origin: 'http://127.0.0.1:3000' },
      payload: {
        kind: 'bind-current-map-execution-to-series-map',
        mapOrder: 1,
        expectedRevision: view.revision,
        reason: 'Attempt bind on gameover',
      },
    });
    expect(bindRes.statusCode).toBe(409);

    const direct = runtime.executeOperatorCommand({
      kind: 'bind-current-map-execution-to-series-map',
      mapOrder: 1,
      reason: 'Direct attempt on gameover',
    });
    expect(direct.ok).toBe(false);
    expect(direct.code).toBe('operator_bind_rejected');
    expect(runtime.getSnapshot().seriesProgress).toEqual(beforeProgress);

    await coordinator.close();
    await app.close();
    await runtime.close();
  });
});

it('shares LIVE publication variants and timestamp without caching across frames', async ({
  onTestFinished,
}) => {
  const match = makeMatch('11111111-1111-4111-8111-111111111114', ['de_mirage'], ROSTER_A);
  const binding = makeBinding(match);
  const runtime = createProgramRuntime('prod-shared-live', {
    liveSession: { kind: 'bound', liveSessionId: 'live-1' },
  });
  const coordinator = createProjectionCoordinator({
    programRuntime: runtime,
    cstvSources: createCstvSourceManagers(),
    matchContextBinding: binding,
    nowMonotonicMs: () => 2000,
  });
  let now = Date.parse('2026-12-26T12:00:00.000Z');
  const output = new OutputService({ now: () => new Date(now++) });
  onTestFinished(async () => {
    await output.close();
    await coordinator.close();
    await runtime.close();
  });
  const received: LiveSnapshotV1[][] = [[], [], [], []];
  for (const [index, snapshots] of received.entries()) {
    output.subscribe(
      {
        send: async (snapshot) => {
          snapshots.push(snapshot);
        },
      },
      index >= 2,
    );
  }
  coordinator.setMatchContextBinding(binding, runtime.bindContext(match, 'online'));
  const publish = (sequence: number) => {
    const result = runtime.acceptObservation(
      makeObservation(sequence, 'de_mirage', ROSTER_A, 3, 1),
    );
    output.setCurrent(coordinator.afterRuntimeMutation(result), binding);
  };
  publish(1);
  expect(received[0]!).toHaveLength(1);
  expect(received[0]![0]).toBe(received[1]![0]);
  expect(received[2]![0]).toBe(received[3]![0]);
  expect(received[0]![0]).not.toBe(received[2]![0]);
  expect(received[0]![0]!.producedAt).toBe(received[2]![0]!.producedAt);
  await new Promise<void>((resolve) => setImmediate(resolve));
  publish(2);
  expect(received[0]!).toHaveLength(2);
  expect(received[0]![0]).not.toBe(received[0]![1]);
  expect(received[0]![1]).toBe(received[1]![1]);
  expect(received[0]![1]!.producedAt).toBe(received[2]![1]!.producedAt);
});
