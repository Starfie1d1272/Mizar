import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatchContext } from '@mizar/core/match-context';
import { seriesCheckpointIdentity } from '@mizar/core/series-progress';
import type { TelemetryObservation } from '@mizar/core/telemetry';
import type { MatchContextBinding } from '../src/match-context/index.js';
import { registerManagedSourceRoutes } from '../src/match-context/managed-source.js';
import { OutputService } from '../src/output/service.js';
import { ReliableOutbox } from '../src/output/reliable-outbox.js';
import { createProjectionCoordinator } from '../src/projections/projection-coordinator.js';
import { createCstvSourceManagers } from '../src/telemetry/cstv-source-manager.js';
import { createProgramRuntime } from '../src/runtime/program-runtime.js';
import { JsonSeriesProgressCheckpointStore } from '../src/series-progress/checkpoint-store.js';

function makeContext(
  matchId: string,
  mapName: string,
  teamAIds: readonly string[],
  teamBIds: readonly string[],
): MatchContext {
  const toPlayers = (ids: readonly string[], prefix: string) =>
    ids.map((steam64, idx) => ({
      playerId: `${prefix}-p${idx + 1}`,
      displayName: `${prefix}${idx + 1}`,
      steam64,
      avatarUrl: null,
      isStarter: true,
    }));
  return {
    matchId,
    competition: {
      competitionId: '00000000-0000-4000-8000-000000000001',
      name: 'Test Cup',
      themeColor: null,
    },
    format: 'bo3',
    status: 'in_progress',
    scheduledAt: '2026-11-29T00:00:00.000Z',
    entrants: {
      a: {
        entryId: `${matchId.slice(0, 35)}a`,
        name: `${matchId} Team A`,
        logoUrl: null,
        rosterId: null,
        players: toPlayers(teamAIds, `${matchId}A`),
      },
      b: {
        entryId: `${matchId.slice(0, 35)}b`,
        name: `${matchId} Team B`,
        logoUrl: null,
        rosterId: null,
        players: toPlayers(teamBIds, `${matchId}B`),
      },
    },
    maps: [
      {
        mapId: `${matchId.slice(0, 35)}1`,
        mapOrder: 1,
        mapName,
        pickedByEntryId: `${matchId.slice(0, 35)}a`,
        teamAStartSide: 'CT',
        scoreA: null,
        scoreB: null,
        completedAt: null,
      },
    ],
    veto: [],
  } as unknown as MatchContext;
}

function makeBinding(context: MatchContext): MatchContextBinding {
  return {
    origin: 'online',
    freshness: 'fresh',
    context,
    diagnostics: [],
  } as unknown as MatchContextBinding;
}

function makeObservation(
  seq: number,
  mapName: string,
  ctIds: readonly string[],
  tIds: readonly string[],
  ctScore = 0,
  tScore = 0,
  options: { phase?: 'live' | 'gameover' | 'warmup'; kills?: number } = {},
): TelemetryObservation {
  const phase = options.phase ?? 'live';
  const kills = options.kills ?? 0;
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
        roundNumber: ctScore + tScore + 1,
        sides: { ct: { score: ctScore }, t: { score: tScore } },
      },
      round: { phase: 'live' },
      phaseCountdowns: { phase: 'live', endsInSeconds: 100 },
      player: { sourcePlayerId: ctIds[0]! },
      allPlayers: [
        ...ctIds.map((id, idx) => ({
          sourcePlayerId: id,
          displayName: `CT${idx + 1}`,
          side: 'CT' as const,
          observerSlot: idx + 1,
          activity: 'playing' as const,
          position: { x: 100, y: 200, z: 0 },
          forward: { x: 1, y: 0, z: 0 },
          state: { health: 100 },
          matchStats: { kills: idx === 0 ? kills : 0, assists: 0, deaths: 0, mvps: 0, score: 0 },
          weapons: [],
        })),
        ...tIds.map((id, idx) => ({
          sourcePlayerId: id,
          displayName: `T${idx + 1}`,
          side: 'T' as const,
          observerSlot: idx + 6,
          activity: 'playing' as const,
          position: { x: 300, y: 400, z: 0 },
          forward: { x: -1, y: 0, z: 0 },
          state: { health: 100 },
          matchStats: { kills: 0, assists: 0, deaths: 0, mvps: 0, score: 0 },
          weapons: [],
        })),
      ],
      bomb: { state: 'carried' },
    },
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Direct match switching while CS2 keeps running', () => {
  it('isolates Match A checkpoints and reliable events, blocks leftover frames, and syncs Match B once live', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mizar-switch-'));
    tempDirs.push(dir);
    const checkpointStore = new JsonSeriesProgressCheckpointStore({
      filePath: join(dir, 'series-checkpoint.json'),
    });
    const outbox = new ReliableOutbox(join(dir, 'outbox.json'));
    const deliveredMatchIds: string[] = [];
    const outputService = new OutputService({
      outbox,
      sink: {
        send: async (event) => {
          deliveredMatchIds.push(event.matchId);
          return { status: 'accepted' };
        },
      },
      now: () => new Date('2026-11-29T00:00:00.000Z'),
    });
    await outputService.start();

    const teamA1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const teamA2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const teamB1 = [
      '76561198000000011',
      '76561198000000012',
      '76561198000000013',
      '76561198000000014',
      '76561198000000015',
    ];
    const teamB2 = [
      '76561198000000016',
      '76561198000000017',
      '76561198000000018',
      '76561198000000019',
      '76561198000000020',
    ];

    const matchAId = '11111111-1111-4111-8111-111111111110';
    const matchBId = '22222222-2222-4222-8222-222222222220';
    const matchA = makeContext(matchAId, 'de_mirage', teamA1, teamA2);
    const matchB = makeContext(matchBId, 'de_inferno', teamB1, teamB2);
    let activeBinding = makeBinding(matchA);

    const runtime = createProgramRuntime('prod-1', {
      liveSession: { kind: 'bound', liveSessionId: 'live-1' },
      seriesProgressCheckpointStore: checkpointStore,
    });
    let now = 2000;
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: createCstvSourceManagers(),
      matchContextBinding: activeBinding,
      nowMonotonicMs: () => now,
    });

    const publishCommit = (result: ReturnType<typeof runtime.acceptObservation>) => {
      now = Math.max(
        now,
        result.snapshot.current.programSource.lastAccepted?.receivedMonotonicMs ?? now,
      );
      const bundle = coordinator.afterRuntimeMutation(result);
      outputService.afterRuntimeMutation(result, bundle, activeBinding);
      return bundle;
    };

    // 1. Match A receives live CS2 frames and binds + enqueues map_started.
    coordinator.setMatchContextBinding(activeBinding, runtime.bindContext(matchA, 'online'));
    const obsA1 = makeObservation(1, 'de_mirage', teamA1, teamA2, 2, 1);
    const bundleA1 = publishCommit(runtime.acceptObservation(obsA1));
    expect(bundleA1.program.status.identity).toBe('matched');
    expect(runtime.getSnapshot().seriesProgress?.matchId).toBe(matchAId);
    expect(bundleA1.operator.seriesProgress?.currentMapOrder).toBe(1);
    await vi.waitFor(() => expect(deliveredMatchIds.length).toBeGreaterThan(0));
    expect(new Set(deliveredMatchIds)).toEqual(new Set([matchAId]));

    // 2. Switch directly to Match B while CS2 is still running and still sending a leftover Match A frame.
    activeBinding = makeBinding(matchB);
    coordinator.setMatchContextBinding(activeBinding, runtime.bindContext(matchB, 'online'));

    const obsLeftoverA = makeObservation(2, 'de_mirage', teamA1, teamA2, 3, 1);
    const bundleLeftover = publishCommit(runtime.acceptObservation(obsLeftoverA));
    expect(bundleLeftover.program.status.identity).not.toBe('matched');
    expect(runtime.getSnapshot().seriesProgress?.matchId).toBe(matchBId);
    expect(bundleLeftover.operator.seriesProgress?.currentMapOrder).toBeNull();
    expect(new Set(deliveredMatchIds)).toEqual(new Set([matchAId]));

    // Match A's checkpoint remains preserved on disk.
    await runtime.flushSeriesProgressCheckpoint(true);
    const savedA = checkpointStore.load(seriesCheckpointIdentity(matchA));
    expect(savedA?.identity.matchId).toBe(matchAId);
    expect(savedA?.progress.currentMapOrder).toBe(1);

    // 3. CS2 loads into Match B's map and players: identity matches and Match B syncs cleanly.
    const obsB1 = makeObservation(3, 'de_inferno', teamB1, teamB2, 0, 0);
    const bundleB1 = publishCommit(runtime.acceptObservation(obsB1));
    expect(bundleB1.program.status.identity).toBe('matched');
    expect(runtime.getSnapshot().seriesProgress?.matchId).toBe(matchBId);
    expect(bundleB1.operator.seriesProgress?.currentMapOrder).toBe(1);
    await vi.waitFor(() => expect(deliveredMatchIds).toContain(matchBId));
    expect(new Set(deliveredMatchIds)).toEqual(new Set([matchAId, matchBId]));

    await outputService.close();
    await runtime.close();
  });

  it('isolates same-map different-roster switch (Mirage 12:8 -> Mirage 0:0) without leaking old rounds', async () => {
    const teamA1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const teamA2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const teamB1 = [
      '76561198000000011',
      '76561198000000012',
      '76561198000000013',
      '76561198000000014',
      '76561198000000015',
    ];
    const teamB2 = [
      '76561198000000016',
      '76561198000000017',
      '76561198000000018',
      '76561198000000019',
      '76561198000000020',
    ];
    const matchA = makeContext('11111111-1111-4111-8111-111111111111', 'de_mirage', teamA1, teamA2);
    const matchB = makeContext('22222222-2222-4222-8222-222222222221', 'de_mirage', teamB1, teamB2);
    const runtime = createProgramRuntime('prod-same-map');

    runtime.bindContext(matchA, 'online');
    runtime.acceptObservation(makeObservation(1, 'de_mirage', teamA1, teamA2, 12, 8));
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('bound');

    // Switch directly to Match B (same map de_mirage, different roster) while Match A Mirage frames continue.
    runtime.bindContext(matchB, 'online');
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('unbound');
    expect(runtime.getSnapshot().seriesProgress?.currentMapOrder).toBeNull();

    runtime.acceptObservation(makeObservation(2, 'de_mirage', teamA1, teamA2, 12, 9));
    const snapB = runtime.getSnapshot();
    expect(['mismatch', 'degraded']).toContain(snapB.identity.state);
    expect(snapB.identity.players).toEqual([]);
    expect(snapB.seriesProgress?.bindingState).toBe('unbound');
    expect(snapB.seriesProgress?.currentMapOrder).toBeNull();
    expect(snapB.seriesProgress?.maps[0]?.roundHistory.rounds).toEqual([]);
    await runtime.close();
  });

  it('prevents stale gameover (13:9) on same-map same-roster switch until live frame arrives', async () => {
    const team1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const team2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const matchA = makeContext('11111111-1111-4111-8111-111111111112', 'de_mirage', team1, team2);
    const matchB = makeContext('22222222-2222-4222-8222-222222222222', 'de_mirage', team1, team2);
    const runtime = createProgramRuntime('prod-gameover');

    runtime.bindContext(matchA, 'online');
    runtime.acceptObservation(
      makeObservation(1, 'de_mirage', team1, team2, 12, 9, { phase: 'live' }),
    );
    runtime.acceptObservation(
      makeObservation(2, 'de_mirage', team1, team2, 13, 9, { phase: 'gameover' }),
    );
    expect(runtime.getSnapshot().seriesProgress?.score).toEqual({ a: 1, b: 0 });

    // Switch to Match B (same map, same roster) while CS2 is still sitting on Match A's gameover screen.
    runtime.bindContext(matchB, 'online');
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('unbound');
    expect(runtime.getSnapshot().seriesProgress?.score).toEqual({ a: 0, b: 0 });

    // Repeated gameover heartbeat does not bind or end Match B's map.
    runtime.acceptObservation(
      makeObservation(3, 'de_mirage', team1, team2, 13, 9, { phase: 'gameover' }),
    );
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('unbound');
    expect(runtime.getSnapshot().seriesProgress?.score).toEqual({ a: 0, b: 0 });
    expect(runtime.getSnapshot().seriesProgress?.maps[0]?.status).toBe('pending');

    // Once a live frame arrives for Match B, it binds and advances normally.
    runtime.acceptObservation(
      makeObservation(4, 'de_mirage', team1, team2, 0, 0, { phase: 'live' }),
    );
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('bound');
    expect(runtime.getSnapshot().seriesProgress?.currentMapOrder).toBe(1);
    await runtime.close();
  });

  it('restores Match A progress on A -> B -> A switchback while keeping B clean', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mizar-aba-'));
    tempDirs.push(dir);
    const checkpointStore = new JsonSeriesProgressCheckpointStore({
      filePath: join(dir, 'series-checkpoint.json'),
    });
    const teamA1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const teamA2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const teamB1 = [
      '76561198000000011',
      '76561198000000012',
      '76561198000000013',
      '76561198000000014',
      '76561198000000015',
    ];
    const teamB2 = [
      '76561198000000016',
      '76561198000000017',
      '76561198000000018',
      '76561198000000019',
      '76561198000000020',
    ];
    const matchA = makeContext('11111111-1111-4111-8111-111111111113', 'de_mirage', teamA1, teamA2);
    const matchB = makeContext(
      '22222222-2222-4222-8222-222222222223',
      'de_inferno',
      teamB1,
      teamB2,
    );
    const runtime = createProgramRuntime('prod-aba', {
      seriesProgressCheckpointStore: checkpointStore,
    });

    runtime.bindContext(matchA, 'online');
    runtime.acceptObservation(makeObservation(1, 'de_mirage', teamA1, teamA2, 4, 2));
    expect(runtime.getSnapshot().seriesProgress?.currentMapOrder).toBe(1);

    runtime.bindContext(matchB, 'online');
    expect(runtime.getSnapshot().seriesProgress?.bindingState).toBe('unbound');

    runtime.bindContext(matchA, 'online');
    expect(runtime.getSnapshot().seriesProgress?.matchId).toBe(matchA.matchId);
    expect(runtime.getSnapshot().seriesProgress?.currentMapOrder).toBe(1);

    await runtime.flushSeriesProgressCheckpoint(true);
    const savedB = checkpointStore.load(seriesCheckpointIdentity(matchB));
    expect(savedB?.progress.bindingState).toBe('unbound');
    expect(savedB?.progress.currentMapOrder).toBeNull();
    await runtime.close();
  });

  it('delivers in-flight un-ACKed Match A reliable event with matchAId after switching to Match B', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mizar-inflight-'));
    tempDirs.push(dir);
    const outbox = new ReliableOutbox(join(dir, 'outbox.json'));
    let releaseFirstSend: (() => void) | undefined;
    const delivered: { matchId: string; kind: string; mapName: string | null }[] = [];
    let sendCount = 0;

    const outputService = new OutputService({
      outbox,
      sink: {
        send: async (event) => {
          sendCount += 1;
          if (sendCount === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstSend = resolve;
            });
          }
          delivered.push({
            matchId: event.matchId,
            kind: event.kind,
            mapName: 'mapName' in event ? (event.mapName ?? null) : null,
          });
          return { status: 'accepted' };
        },
      },
      now: () => new Date('2026-11-29T00:00:00.000Z'),
    });
    await outputService.start();

    const teamA1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const teamA2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const teamB1 = [
      '76561198000000011',
      '76561198000000012',
      '76561198000000013',
      '76561198000000014',
      '76561198000000015',
    ];
    const teamB2 = [
      '76561198000000016',
      '76561198000000017',
      '76561198000000018',
      '76561198000000019',
      '76561198000000020',
    ];
    const matchA = makeContext('11111111-1111-4111-8111-111111111114', 'de_mirage', teamA1, teamA2);
    const matchB = makeContext(
      '22222222-2222-4222-8222-222222222224',
      'de_inferno',
      teamB1,
      teamB2,
    );
    let activeBinding = makeBinding(matchA);

    const runtime = createProgramRuntime('prod-inflight', {
      liveSession: { kind: 'bound', liveSessionId: 'live-inflight' },
    });
    let now = 2000;
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: createCstvSourceManagers(),
      matchContextBinding: activeBinding,
      nowMonotonicMs: () => now,
    });
    const publishCommit = (result: ReturnType<typeof runtime.acceptObservation>) => {
      now = Math.max(
        now,
        result.snapshot.current.programSource.lastAccepted?.receivedMonotonicMs ?? now,
      );
      const bundle = coordinator.afterRuntimeMutation(result);
      outputService.afterRuntimeMutation(result, bundle, activeBinding);
    };

    coordinator.setMatchContextBinding(activeBinding, runtime.bindContext(matchA, 'online'));
    publishCommit(runtime.acceptObservation(makeObservation(1, 'de_mirage', teamA1, teamA2, 1, 0)));
    await vi.waitFor(() => expect(releaseFirstSend).toBeTypeOf('function'), { timeout: 3000 });

    // Switch to Match B while Match A's send is still in-flight (not ACKed).
    activeBinding = makeBinding(matchB);
    coordinator.setMatchContextBinding(activeBinding, runtime.bindContext(matchB, 'online'));
    publishCommit(
      runtime.acceptObservation(makeObservation(2, 'de_inferno', teamB1, teamB2, 0, 0)),
    );

    releaseFirstSend!();
    await vi.waitFor(() => expect(delivered.some((d) => d.matchId === matchB.matchId)).toBe(true), {
      timeout: 3000,
    });

    expect(
      delivered
        .filter((d) => d.matchId === matchA.matchId && d.kind === 'map_started')
        .every((d) => d.mapName === 'de_mirage'),
    ).toBe(true);
    expect(
      delivered
        .filter((d) => d.matchId === matchB.matchId && d.kind === 'map_started')
        .every((d) => d.mapName === 'de_inferno'),
    ).toBe(true);
    await outputService.close();
    await runtime.close();
  });

  it('advances source generation and mapEpoch on managed source replacement with same map', async () => {
    const app = Fastify();
    const token = 'a'.repeat(64);
    const runtime = createProgramRuntime('prod-source-replace');
    const team1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const team2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const match = makeContext('11111111-1111-4111-8111-111111111115', 'de_mirage', team1, team2);

    registerManagedSourceRoutes(app, {
      controlToken: token,
      loopback: true,
      controller: { getActiveBinding: () => makeBinding(match) } as never,
      runtime,
      productionSession: () => 'session-1',
    });

    const post = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/operator/runtime/managed-source',
        headers: { 'x-runtime-token': token },
        payload,
      });

    const p1 = (await post({ action: 'prepare', requestId: 'req-1' })).json() as {
      ticket: string;
      sourceId: string;
    };
    await post({
      action: 'commit',
      ticket: p1.ticket,
      managedSessionIdentity: { pid: 101, created: '1', executable: 'cs2.exe' },
    });

    runtime.bindContext(match, 'online');
    runtime.acceptObservation(makeObservation(1, 'de_mirage', team1, team2, 2, 1, { kills: 7 }));
    const before = runtime.getCurrentState();
    expect(before.programSource.generation).toBe(0);
    expect(before.map.epoch).toBe(1);
    expect(before.playerStats.mapEpoch).toBe(1);

    // Retire source 1 and commit source 2 on the same map de_mirage.
    const ret = (
      await post({ action: 'retire', phase: 'prepare', expectedSourceId: p1.sourceId })
    ).json() as { ticket: string };
    await post({ action: 'retire', phase: 'settle', ticket: ret.ticket });
    await post({ action: 'retire', phase: 'confirm', ticket: ret.ticket });

    const p2 = (await post({ action: 'prepare', requestId: 'req-2' })).json() as {
      ticket: string;
      sourceId: string;
    };
    await post({
      action: 'commit',
      ticket: p2.ticket,
      managedSessionIdentity: { pid: 202, created: '2', executable: 'cs2.exe' },
    });

    const afterReplace = runtime.getCurrentState();
    expect(afterReplace.programSource.generation).toBeGreaterThan(before.programSource.generation);
    expect(afterReplace.map.epoch).toBeGreaterThan(before.map.epoch);
    expect(afterReplace.playerStats.mapEpoch).toBe(afterReplace.map.epoch);
    expect(afterReplace.playerStats.currentRound).toBeNull();

    runtime.acceptObservation(makeObservation(1, 'de_mirage', team1, team2, 2, 1, { kills: 1 }));
    expect(runtime.getCurrentState().playerStats.mapEpoch).toBe(afterReplace.map.epoch);
    await app.close();
    await runtime.close();
  });

  it('loads legacy 1.14.0 checkpoint containing executionOwner and unverifiedProgress without error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mizar-legacy-ckpt-'));
    tempDirs.push(dir);
    const ckptPath = join(dir, 'series-checkpoint.json');
    const team1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const team2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const match = makeContext('11111111-1111-4111-8111-111111111116', 'de_mirage', team1, team2);

    const bootstrapRuntime = createProgramRuntime('prod-seed', {
      seriesProgressCheckpointStore: new JsonSeriesProgressCheckpointStore({ filePath: ckptPath }),
    });
    bootstrapRuntime.bindContext(match, 'online');
    bootstrapRuntime.acceptObservation(makeObservation(1, 'de_mirage', team1, team2, 3, 2));
    await bootstrapRuntime.close();

    // Inject legacy 1.14.0 executionOwner & unverifiedProgress fields into the persisted checkpoint JSON.
    const store = new JsonSeriesProgressCheckpointStore({ filePath: ckptPath });
    const existing = store.load(seriesCheckpointIdentity(match))!;
    writeFileSync(
      ckptPath,
      JSON.stringify({
        ...existing,
        executionOwner: { matchId: match.matchId, managedSourceId: 'legacy-source' },
        unverifiedProgress: true,
      }),
    );

    const reloadStore = new JsonSeriesProgressCheckpointStore({ filePath: ckptPath });
    const runtime = createProgramRuntime('prod-reload', {
      seriesProgressCheckpointStore: reloadStore,
    });
    const snap = runtime.bindContext(match, 'online');
    expect(snap.seriesProgress?.matchId).toBe(match.matchId);
    expect(snap.seriesProgress?.currentMapOrder).toBe(1);
    await runtime.close();
  });

  it('resets observer assist timeline hints when switching matches on the same map', async () => {
    const teamA1 = [
      '76561198000000001',
      '76561198000000002',
      '76561198000000003',
      '76561198000000004',
      '76561198000000005',
    ];
    const teamA2 = [
      '76561198000000006',
      '76561198000000007',
      '76561198000000008',
      '76561198000000009',
      '76561198000000010',
    ];
    const teamB1 = [
      '76561198000000011',
      '76561198000000012',
      '76561198000000013',
      '76561198000000014',
      '76561198000000015',
    ];
    const teamB2 = [
      '76561198000000016',
      '76561198000000017',
      '76561198000000018',
      '76561198000000019',
      '76561198000000020',
    ];
    const matchA = makeContext('11111111-1111-4111-8111-111111111117', 'de_mirage', teamA1, teamA2);
    const matchB = makeContext('22222222-2222-4222-8222-222222222227', 'de_mirage', teamB1, teamB2);

    const runtime = createProgramRuntime('prod-assist-isolation');
    const cstv = createCstvSourceManagers();
    const coordinator = createProjectionCoordinator({
      programRuntime: runtime,
      cstvSources: cstv,
      matchContextBinding: makeBinding(matchA),
      observerSettings: () => ({
        enabled: true,
        leadSeconds: 5,
        delaySeconds: 120,
        nicknameSource: 'game',
      }),
      nowMonotonicMs: () => 5000,
    });
    const resetSpy = vi.spyOn(coordinator, 'resetObserverAssist');

    coordinator.setMatchContextBinding(makeBinding(matchA), runtime.bindContext(matchA, 'online'));
    expect(resetSpy).not.toHaveBeenCalled();

    // Switch directly to Match B on the same map: observer assist must reset cleanly.
    const bundleB = coordinator.setMatchContextBinding(
      makeBinding(matchB),
      runtime.bindContext(matchB, 'online'),
    );
    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(bundleB.assist.observer?.hints ?? []).toEqual([]);
    await coordinator.close();
    await runtime.close();
  });
});
