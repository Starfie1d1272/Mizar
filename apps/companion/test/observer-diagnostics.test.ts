import assert from 'node:assert/strict';
import { test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startObserverProcess } from '../src/telemetry/observer-process.js';
import { WorkspaceObserver } from '../src/telemetry/observer-workspace.js';
import {
  createObserverSourceManager,
  selectCstvSources,
} from '../src/telemetry/cstv-source-manager.js';
import { createObserverAssistScope } from '../src/telemetry/observer-assist-scope.js';
import { createProgramRuntime } from '../src/runtime/program-runtime.js';
import { createProjectionCoordinator } from '../src/projections/projection-coordinator.js';
import type { TelemetryObservation } from '@mizar/core/telemetry';
import type { ObserverHintTimeline } from '@mizar/core/projection';
import { ObserverSettingsStore } from '../src/telemetry/observer-settings.js';

test('next-map connect allows reusing GoTV endpoints and reuses the accepted request on retry', () => {
  const settings = new ObserverSettingsStore();
  const original = {
    earlyEndpoint: '127.0.0.25:27025',
    programEndpoint: '127.0.0.25:27026',
    password: 'first-map',
  };
  settings.setMapConnection('first', 'connect', original);
  settings.setMapConnection('next', 'connect', original, true);
  const revision = settings.revision;
  settings.setMapConnection('next', 'connect', original, true);
  assert.equal(settings.revision, revision);
  assert.deepEqual(settings.configured(), original);
});

test('managed v3 keeps channel, world and residenceUs', async () => {
  const manager = createObserverSourceManager({
    role: 'lookahead',
    clock: { now: () => ({ observedAt: new Date().toISOString(), observedMonotonicMs: 1000 }) },
  });
  const fixture = JSON.parse(
    await readFile(new URL('./fixtures/observer-event.json', import.meta.url), 'utf8'),
  );
  const seen: number[] = [];
  manager.subscribeLiveGameEvents(({ cursor }) => seen.push(cursor.sequence));
  manager.start();
  const write = (sequence: number, row: object, channel = 1, world = 1) =>
    manager.consumeObserverRecord({ ...row, sequence, channel, world });
  const begin = { kind: 'session-start', protocol: 3 };
  const cursor = {
    kind: 'cursor',
    committedTick: 100,
    tickInterval: 1 / 64,
    map: 'de_test',
    warmup: false,
    round: 1,
  };

  write(1, cursor);
  assert.equal(manager.getHealth().state, 'connecting');
  write(1, begin);
  write(2, { kind: 'future-record' });
  write(3, cursor);
  write(4, { ...fixture, residenceUs: 2000 });
  write(4, fixture);
  assert.deepEqual(seen, [4]);
  assert.equal(manager.getRecentGameEvents()[0]?.cursor.sourceArrivalMonotonicMs, 998);

  write(5, {
    kind: 'event',
    name: 'begin_new_match',
    map: 'de_test',
    eventTick: 101,
    committedTick: 101,
    tickInterval: 1 / 64,
    fields: {},
    players: {},
  });

  write(6, { kind: 'discontinuity', scope: 'world' }, 1, 2);
  write(7, fixture, 1, 2);
  write(50, cursor);
  assert.equal(manager.getHealth().state, 'connecting');
  assert.deepEqual(manager.getRecentGameEvents(), []);
  write(8, cursor, 1, 2);
  write(9, fixture, 1, 2);
  write(10, { kind: 'discontinuity', scope: 'connection' }, 1, 2);
  write(50, cursor, 1, 2);
  assert.equal(manager.getHealth().state, 'reconnecting');
  write(11, begin, 2);
  write(12, cursor, 2);
  write(13, fixture, 2);
  assert.deepEqual(seen, [4, 9, 13]);
  assert.equal(manager.getRecentGameEvents().at(-1)?.cursor.sourceArrivalMonotonicMs, undefined);
  const live = manager.getHealth();
  write(14, { kind: 'discontinuity', scope: 'connection', reason: 'source-hltv-stop' }, 2);
  write(15, fixture, 2);
  manager.disconnectObserver('ended');
  assert.equal(manager.getHealth().state, 'ended');
  assert.equal(manager.getHealth().generation, live.generation);
  assert.deepEqual(seen, [4, 9, 13]);

  write(16, begin, 3);
  write(17, cursor, 3);
  write(18, { ...fixture, residenceUs: 2_000_000 }, 3);
  write(19, fixture, 3);
  assert.equal(manager.getHealth().state, 'live');
  assert.deepEqual(seen, [4, 9, 13, 18, 19]);
  await manager.stop();
  write(20, fixture, 3);
  assert.deepEqual(seen, [4, 9, 13, 18, 19]);
});

test('WorkspaceObserver allows starting a new session even when previous process ended without a report', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mizar-observer-workspace-unblocked-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const driver = fileURLToPath(new URL('./fixtures/observer-child.mjs', import.meta.url));
  const observer = new WorkspaceObserver(async () => ({
    role: 'lookahead',
    executable: driver,
    native: driver,
    steamApi: driver,
    hostVersion: 14197,
    outputDirectory: join(root, randomUUID()),
  }));
  t.onTestFinished(() => observer.close());

  // 127.0.0.14 exits with code 1 and empty stderr (missing report).
  await observer.start(process.execPath, '127.0.0.14:27020', 'pw1');
  await delay(100);
  // Starting a new session must not be blocked by previous report failure.
  await observer.start(process.execPath, '127.0.0.10:27020', 'pw2');
  assert.equal(observer.view().failed, false);
});

test('exit code 0 without report is not failure, while exit code 2 is failure', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mizar-observer-exit-codes-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const driver = fileURLToPath(new URL('./fixtures/observer-child.mjs', import.meta.url));
  const clean = startObserverProcess({
    role: 'lookahead',
    executable: driver,
    native: driver,
    steamApi: driver,
    outputDirectory: join(root, randomUUID()),
    hostVersion: 14197,
    endpoint: '127.0.0.31:27020',
    password: 'pw',
  });
  t.onTestFinished(async () => {
    await clean.stop();
  });
  const cleanResult = await clean.closed;
  assert.equal(cleanResult.terminal.report, 'missing');
  assert.equal(cleanResult.failed, false);

  const cliError = startObserverProcess({
    role: 'lookahead',
    executable: driver,
    native: driver,
    steamApi: driver,
    outputDirectory: join(root, randomUUID()),
    hostVersion: 14197,
    endpoint: '127.0.0.4:27020',
    password: 'pw',
  });
  t.onTestFinished(async () => {
    await cliError.stop();
  });
  const cliResult = await cliError.closed;
  assert.equal(cliResult.terminal.code, 2);
  assert.equal(cliResult.failed, true);
});

test('terminal reports retain session decode totals independently of the last health window', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mizar-observer-report-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const driver = fileURLToPath(new URL('./fixtures/observer-child.mjs', import.meta.url));
  const run = async (address: string) => {
    const observer = startObserverProcess({
      role: 'lookahead',
      executable: driver,
      native: driver,
      steamApi: driver,
      outputDirectory: join(root, randomUUID()),
      hostVersion: 14197,
      endpoint: `${address}:27020`,
      password: 'pw',
    });
    t.onTestFinished(async () => {
      await observer.stop();
    });
    return (await observer.closed).terminal;
  };

  const current = await run('127.0.0.32');
  assert.equal(current.report, 'received');
  assert.equal(current.sessionDecodeUs, 12345);
  assert.equal(current.sessionDecodeMaxUs, 789);
  assert.equal(current.supervisor?.decodeUs, undefined);
  assert.equal(current.supervisor?.decodeMaxUs, undefined);

  const old = await run('127.0.0.10');
  assert.equal(old.report, 'received');
  assert.equal(old.sessionDecodeUs, undefined);
  assert.equal(old.sessionDecodeMaxUs, undefined);
});

test('end-to-end: map tails survive reconnection and begin_new_match', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mizar-observer-e2e-')));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const driver = fileURLToPath(new URL('./fixtures/observer-child.mjs', import.meta.url));
  const baseMs = performance.now();
  let nowMs = baseMs;
  const observer = new WorkspaceObserver(async () => ({
    role: 'lookahead',
    executable: driver,
    native: driver,
    steamApi: driver,
    hostVersion: 14197,
    outputDirectory: join(root, randomUUID()),
  }));
  t.onTestFinished(() => observer.close());

  const settings = new ObserverSettingsStore();
  await settings.configure({
    enabled: true,
    nicknameSource: 'game',
    leadSeconds: 5,
    delaySeconds: 120,
  });
  const scope = createObserverAssistScope(settings, () => true);
  const programRuntime = createProgramRuntime('e2e');
  let latestDiagnostics: ReturnType<ObserverHintTimeline['getDiagnostics']> | undefined;
  const coordinator = createProjectionCoordinator({
    programRuntime,
    cstvSources: selectCstvSources(undefined, observer.source),
    observerSettings: scope.projectionSettings,
    nowMonotonicMs: () => nowMs,
    matchContextBinding: {
      context: JSON.parse(
        await readFile(
          new URL(
            '../../../packages/protocol/test/fixtures/match-document-v1.json',
            import.meta.url,
          ),
          'utf8',
        ),
      ),
      origin: 'online',
      freshness: 'fresh',
      diagnostics: [],
    } as unknown as NonNullable<
      Parameters<typeof createProjectionCoordinator>[0]['matchContextBinding']
    >,
    onObserverDiagnostics: (d) => {
      latestDiagnostics = d;
    },
  });
  t.onTestFinished(() => coordinator.close());
  const unsubscribeScope = scope.subscribe({
    program: () => coordinator.getCurrent().program,
    refresh: () => coordinator.refresh(),
    refreshAssist: () => coordinator.refreshAssist(),
    mapConnectionChanged: () => {},
  });
  t.onTestFinished(unsubscribeScope);

  const ids = Array.from(
    { length: 10 },
    (_, i) => `765611980000000${String(i + 1).padStart(2, '0')}`,
  );
  const gsiFrame = (seq: number, mapName: string, roundNumber: number): TelemetryObservation => ({
    receive: { sequence: seq, receivedAt: '2026-01-01T00:00:00Z', receivedMonotonicMs: nowMs },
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
      map: { name: mapName, phase: 'live', roundNumber },
      round: { phase: 'live' },
      allPlayers: ids.map((sourcePlayerId, i) => ({
        sourcePlayerId,
        side: i < 5 ? 'CT' : 'T',
        activity: 'playing',
        observerSlot: (i % 5) + 1,
        state: { health: 100, roundTotalDamage: 0, money: 3000, equipValue: 2500 },
        matchStats: { kills: 0, assists: 0, deaths: 0 },
        weapons: [{ sourceWeaponId: 'w0', name: 'weapon_ak47', state: 'active' }],
      })),
    },
  });

  // 1. Map 1 (de_dust2) starts, emits kill 1, reconnects, emits kill 2, and ends.
  coordinator.afterRuntimeMutation(programRuntime.acceptObservation(gsiFrame(1, 'de_dust2', 6)));
  await observer.start(process.execPath, '127.0.0.29:27020', 'pw1');
  for (let i = 0; i < 50 && (latestDiagnostics?.acceptedDeaths ?? 0) < 2; i++) await delay(10);
  assert.equal(
    latestDiagnostics?.acceptedDeaths,
    2,
    JSON.stringify({
      diag: observer.source.getRecentDiagnostics(),
      health: observer.source.getHealth(),
      latestDiagnostics,
    }),
  );

  nowMs = baseMs + 117_000;
  coordinator.afterRuntimeMutation(programRuntime.acceptObservation(gsiFrame(2, 'de_dust2', 6)));
  coordinator.refreshAssist();
  const map1Hints = coordinator.getCurrent().assist.observer?.hints ?? [];
  assert.equal(map1Hints.length, 2);

  // 2. Switch to Map 2 (de_mirage): new observer process starts with generation resetting from 0.
  settings.setMapConnection(
    'map-2',
    'connect',
    { earlyEndpoint: '127.0.0.30:27020', programEndpoint: '127.0.0.30:27021', password: 'pw2' },
    true,
  );
  nowMs = baseMs + 118_000;
  coordinator.afterRuntimeMutation(programRuntime.acceptObservation(gsiFrame(3, 'de_mirage', 0)));
  await observer.start(process.execPath, '127.0.0.30:27020', 'pw2');
  for (let i = 0; i < 50 && (latestDiagnostics?.acceptedDeaths ?? 0) < 3; i++) await delay(10);
  assert.equal(
    latestDiagnostics?.pending,
    3,
    JSON.stringify({
      health: observer.source.getHealth(),
      diag: observer.source.getRecentDiagnostics(),
      latestDiagnostics,
    }),
  );

  nowMs = baseMs + 118_000;
  coordinator.afterRuntimeMutation(programRuntime.acceptObservation(gsiFrame(4, 'de_mirage', 0)));
  coordinator.refreshAssist();
  const map2Hints = coordinator.getCurrent().assist.observer?.hints ?? [];
  assert.equal(
    map2Hints.length,
    1,
    JSON.stringify({ latestDiagnostics, assist: coordinator.getCurrent().assist }),
  );

  // A new match announcement must not clear the pending timeline.
  await delay(100);
  assert.ok((latestDiagnostics?.pending ?? 0) > 0);
});
