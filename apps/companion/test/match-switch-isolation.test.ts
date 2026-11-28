import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MatchContext } from '@mizar/core/match-context';
import { seriesCheckpointIdentity } from '@mizar/core/series-progress';
import type { TelemetryObservation } from '@mizar/core/telemetry';
import type { MatchContextBinding } from '../src/match-context/index.js';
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
): TelemetryObservation {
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
        phase: 'live',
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
          matchStats: { kills: 0, assists: 0, deaths: 0, mvps: 0, score: 0 },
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
});
