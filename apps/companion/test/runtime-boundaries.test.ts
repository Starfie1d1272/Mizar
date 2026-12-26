import { MatchContextController } from '../src/match-context/controller.js';
import { MatchManifestLkgStore } from '../src/match-context/lkg-store.js';
import { MatchSelectionStore } from '../src/match-context/selection-store.js';
import { LocalTournamentStore } from '../src/local-tournament/local-tournament-store.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, vi, type TestContext } from 'vitest';
import fastify from 'fastify';
import { buildApp } from '../src/app.js';
import type { RivalHubConnection } from '../src/rivalhub/rivalhub-connection.js';
import { ReliableOutbox } from '../src/output/reliable-outbox.js';
import { DemoTestController, readDemoTestRecovery } from '../src/demo-test/controller.js';
import { createProgramRuntime } from '../src/runtime/program-runtime.js';
import { registerProductionReadiness } from '../src/program-scenes/readiness.js';
import { ObsOutputController } from '../src/obs/outputs.js';
import { ObsVideoError } from '../src/obs/video-transaction.js';
import { registerUpdateRoutes } from '../src/updates/routes.js';
import { UpdateManager } from '../src/updates/manager.js';
import { updateManifestSchema } from '../src/updates/contract.js';
import { RivalHubLibrary } from '../src/rivalhub/rivalhub-library.js';
import { createProduction } from '../src/program-scenes/production.js';
import { registerProductStop } from '../src/runtime/product-runtime.js';
import { registerCompanionShutdown } from '../src/runtime/shutdown.js';
import { BusinessJournal } from '../src/support/business-journal.js';

const host = '127.0.0.1:3000';
const origin = `http://${host}`;

test('readiness retains local facts when a concurrent OBS change invalidates its snapshot', async (t) => {
  const app = fastify();
  t.onTestFinished(() => app.close());
  type Readers = Parameters<typeof registerProductionReadiness>[1];
  const projection = {
    operator: {
      matchContext: { summary: {} },
      identity: { state: 'matched' },
      runtime: { telemetryFreshness: 'fresh' },
    },
    radar: { telemetryFreshness: 'stale' },
  } as ReturnType<Readers['projection']>;
  const scenes = {
    active: 'waiting',
    available: ['waiting'],
    blocked: {},
  } as ReturnType<Readers['scenes']>;
  registerProductionReadiness(app, {
    projection: () => projection,
    scenes: () => scenes,
    obs: async () => {
      throw new ObsVideoError('obs_observation_changed', 'Discard the mixed OBS generation');
    },
  });
  const response = await app.inject('/local/v1/readiness');
  assert.equal(response.statusCode, 200);
  const items = response.json<{ id: string; ready: boolean; reason: string }[]>();
  assert.equal(items.find((item) => item.id === 'match')?.ready, true);
  assert.equal(items.find((item) => item.id === 'game-data')?.ready, true);
  assert.equal(items.find((item) => item.id === 'obs')?.ready, false);
  assert.equal(items.find((item) => item.id === 'obs')?.reason, '正在刷新 OBS 状态');
});

test('install authenticates local staged metadata offline, cleans legacy cache, and rejects changed bytes', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-update-install-'));
  const updates = join(stateRoot, 'updates');
  const directory = 'download-fixture';
  const bytes = Buffer.from('fixture bytes');
  const manifest = updateManifestSchema.parse({
    schemaVersion: 'mizar.update.v1',
    repository: 'Starfie1d1272/Mizar',
    channel: 'stable',
    version: '1.11.21',
    gitSha: 'a'.repeat(40),
    notes: 'Fixture',
    compatibility: { minimumVersion: '1.11.0', maximumVersionExclusive: '1.12.0' },
    installer: {
      platform: 'win32-x64',
      format: 'nsis-setup',
      name: 'Mizar-v1.11.21-Windows-x64-Setup.exe',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentDigest: 'b'.repeat(64),
    },
  });
  const metadataBytes = Buffer.from(JSON.stringify(manifest));
  const installer = join(updates, directory, manifest.installer.name);
  const metadataPath = join(updates, directory, 'update-metadata.json');
  await mkdir(join(updates, directory), { recursive: true });
  await writeFile(installer, bytes);
  await writeFile(join(updates, 'ready.json'), JSON.stringify({ directory, manifest }));

  // Legacy cache without machine-metadata.json is cleaned on cold start.
  const legacyManager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    source: { latest: async () => null, authenticateMetadata: async () => manifest },
  });
  await legacyManager.load();
  assert.equal(legacyManager.status().staged, null);
  await legacyManager.close();
  await assert.rejects(readFile(installer), { code: 'ENOENT' });

  // Complete cache with machine-metadata.json authenticates offline in prepare().
  await mkdir(join(updates, directory), { recursive: true });
  await writeFile(installer, bytes);
  await writeFile(metadataPath, metadataBytes);
  await writeFile(join(updates, 'ready.json'), JSON.stringify({ directory, manifest }));
  let checks = 0;
  let localAuths = 0;
  const manager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    source: {
      latest: async () => {
        checks++;
        throw new Error('update_network_failed');
      },
      authenticateMetadata: async (carrier) => {
        localAuths++;
        assert.deepEqual(carrier, metadataBytes);
        return manifest;
      },
    },
  });
  t.onTestFinished(async () => {
    await manager.close();
    await rm(stateRoot, { recursive: true, force: true });
  });
  await manager.load();
  assert.equal(manager.status().staged?.version, manifest.version);
  assert.equal((await manager.prepare()).version, manifest.version);
  assert.equal(checks, 0);
  assert.equal(localAuths, 1);
  manager.release();

  // Changed installer bytes fail verification and discard corrupt cache.
  await writeFile(installer, Buffer.alloc(bytes.length));
  await assert.rejects(manager.prepare(), /update_download_corrupt/);
  assert.equal(manager.status().staged, null);
  assert.equal(manager.status().activity, 'idle');
  assert.equal(manager.status().lastError?.manual, true);
  await assert.rejects(readFile(installer), { code: 'ENOENT' });
});

test('install priority cancels background check and allows staged version even when higher version is known', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-update-priority-'));
  const updates = join(stateRoot, 'updates');
  const directory = 'download-staged';
  const bytes = Buffer.from('staged bytes');
  const stagedManifest = updateManifestSchema.parse({
    schemaVersion: 'mizar.update.v1',
    repository: 'Starfie1d1272/Mizar',
    channel: 'stable',
    version: '1.11.21',
    gitSha: 'a'.repeat(40),
    notes: 'Staged',
    compatibility: { minimumVersion: '1.11.0', maximumVersionExclusive: '1.12.0' },
    installer: {
      platform: 'win32-x64',
      format: 'nsis-setup',
      name: 'Mizar-v1.11.21-Windows-x64-Setup.exe',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentDigest: 'b'.repeat(64),
    },
  });
  await mkdir(join(updates, directory), { recursive: true });
  await writeFile(join(updates, directory, stagedManifest.installer.name), bytes);
  await writeFile(
    join(updates, directory, 'update-metadata.json'),
    Buffer.from(JSON.stringify(stagedManifest)),
  );
  await writeFile(
    join(updates, 'ready.json'),
    JSON.stringify({ directory, manifest: stagedManifest }),
  );
  await writeFile(
    join(updates, 'settings.json'),
    JSON.stringify({
      automatic: true,
      lastAttempt: 0,
      highestVersion: '1.11.22',
      highestIdentity: 'f'.repeat(64),
    }),
  );
  let checkAborted = false;
  let markCheckStarted!: () => void;
  const checkStarted = new Promise<void>((resolve) => {
    markCheckStarted = resolve;
  });
  let releaseCheck!: () => void;
  const checkBlocked = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });
  const manager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    source: {
      latest: async (signal) => {
        markCheckStarted();
        signal.addEventListener('abort', () => {
          checkAborted = true;
          releaseCheck();
        });
        await checkBlocked;
        return null;
      },
      authenticateMetadata: async () => stagedManifest,
    },
  });
  t.onTestFinished(async () => {
    await manager.close();
    await rm(stateRoot, { recursive: true, force: true });
  });
  await manager.load();
  const bgCheck = manager.check('auto', 'periodic');
  await checkStarted;
  const plan = await manager.prepare();
  assert.equal(checkAborted, true);
  assert.equal(manager.status().staged?.version, '1.11.21');
  assert.equal(plan.version, '1.11.21');
  await bgCheck.catch(() => {});
});

test('prepare preserves staged on trust metadata refresh failure and discards on corrupt metadata', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-update-auth-err-'));
  const updates = join(stateRoot, 'updates');
  const directory = 'download-staged';
  const bytes = Buffer.from('staged bytes');
  const manifest = updateManifestSchema.parse({
    schemaVersion: 'mizar.update.v1',
    repository: 'Starfie1d1272/Mizar',
    channel: 'stable',
    version: '1.11.21',
    gitSha: 'a'.repeat(40),
    notes: 'Staged',
    compatibility: { minimumVersion: '1.11.0', maximumVersionExclusive: '1.12.0' },
    installer: {
      platform: 'win32-x64',
      format: 'nsis-setup',
      name: 'Mizar-v1.11.21-Windows-x64-Setup.exe',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentDigest: 'b'.repeat(64),
    },
  });
  const installer = join(updates, directory, manifest.installer.name);
  await mkdir(join(updates, directory), { recursive: true });
  await writeFile(installer, bytes);
  await writeFile(
    join(updates, directory, 'update-metadata.json'),
    Buffer.from(JSON.stringify(manifest)),
  );
  await writeFile(join(updates, 'ready.json'), JSON.stringify({ directory, manifest }));

  let authErrorCode = 'update_trust_metadata_failed';
  const manager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    source: {
      latest: async () => null,
      authenticateMetadata: async () => {
        throw new Error(authErrorCode);
      },
    },
  });
  t.onTestFinished(async () => {
    await manager.close();
    await rm(stateRoot, { recursive: true, force: true });
  });
  await manager.load();
  await assert.rejects(manager.prepare(), /update_trust_metadata_failed/);
  assert.equal(manager.status().staged?.version, '1.11.21');
  assert.equal(await readFile(installer, 'utf8'), 'staged bytes');

  authErrorCode = 'update_metadata_corrupt';
  await assert.rejects(manager.prepare(), /update_metadata_corrupt/);
  assert.equal(manager.status().staged, null);
  await assert.rejects(readFile(installer), { code: 'ENOENT' });
});

test('auto-download yields on OBS busy and resumes when OBS returns idle even during cancellation settle', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-update-yield-resume-'));
  const bytes = Buffer.from('installer payload');
  const manifest = updateManifestSchema.parse({
    schemaVersion: 'mizar.update.v1',
    repository: 'Starfie1d1272/Mizar',
    channel: 'stable',
    version: '1.11.21',
    gitSha: 'a'.repeat(40),
    notes: 'Yield resume test',
    compatibility: { minimumVersion: '1.11.0', maximumVersionExclusive: '1.12.0' },
    installer: {
      platform: 'win32-x64',
      format: 'nsis-setup',
      name: 'Mizar-v1.11.21-Windows-x64-Setup.exe',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      contentDigest: 'b'.repeat(64),
    },
  });
  const metadataBytes = Buffer.from(JSON.stringify(manifest));

  let downloadAttempts = 0;
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    markFirstStarted = resolve;
  });
  let markFirstAborted!: () => void;
  const firstAborted = new Promise<void>((resolve) => {
    markFirstAborted = resolve;
  });
  let markSecondDone!: () => void;
  const secondDone = new Promise<void>((resolve) => {
    markSecondDone = resolve;
  });

  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('github.com') && !url.includes('gh-proxy')) {
      downloadAttempts++;
      if (downloadAttempts === 1) {
        markFirstStarted();
        return new Response(
          new ReadableStream({
            start(controller) {
              init?.signal?.addEventListener('abort', () => {
                markFirstAborted();
                controller.error(new Error('aborted'));
              });
            },
          }),
          { status: 200, headers: { 'content-length': String(bytes.length) } },
        );
      }
      queueMicrotask(() => markSecondDone());
      return new Response(bytes, {
        status: 200,
        headers: { 'content-length': String(bytes.length) },
      });
    }
    return new Response('slow mirror', { status: 504 });
  };

  let obsBusy = false;
  const manager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    fetcher,
    source: {
      latest: async () => ({ manifest, metadataBytes }),
      authenticateMetadata: async () => manifest,
    },
  });
  manager.setCanAutoDownload(async () => !obsBusy);
  t.onTestFinished(async () => {
    await manager.close();
    await rm(stateRoot, { recursive: true, force: true });
  });
  await manager.load();
  await manager.check('auto', 'periodic');
  await firstStarted;

  obsBusy = true;
  manager.yieldAutoDownload();
  await firstAborted;

  // Resume immediately while the cancelled download task may still be settling.
  obsBusy = false;
  await manager.resumeAutoDownload();
  await secondDone;
  for (let i = 0; i < 40 && manager.status().staged?.version !== '1.11.21'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(manager.status().staged?.version, '1.11.21');
  assert.equal(manager.status().lastError, null);
});

test('ObsOutputController emits idle activity when stream stops even while virtual cam remains active', () => {
  const outputs = new ObsOutputController(
    { connection: { subscribe: () => () => {} } } as never,
    () => {},
  );
  const events: boolean[] = [];
  outputs.setOnOutputActivity((busy) => events.push(busy));

  const internal = outputs as unknown as {
    warmupExtraOutputs: { virtual: string; replay: string };
    event: (
      kind: 'stream' | 'record',
      event: { outputState: string; outputActive: boolean },
    ) => void;
  };
  internal.warmupExtraOutputs.virtual = 'active';
  internal.event('stream', { outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', outputActive: true });
  internal.event('stream', { outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputActive: false });

  assert.deepEqual(events, [true, false]);
});

test('update staging survives unavailable OBS and rejects removed notification actions', async (t) => {
  const app = fastify();
  t.onTestFinished(() => app.close());
  type Options = Parameters<typeof registerUpdateRoutes>[1];
  let reserved = false;
  let active: boolean | null = true;
  const routes = registerUpdateRoutes(app, {
    manager: {
      prepare: async () => ({ version: '1.11.21' }),
      status: () => ({ activity: 'installing', staged: null }),
      setCanAutoDownload: () => {},
      release: () => {},
      failure: () => {},
      close: () => {},
    } as unknown as Options['manager'],
    production: {
      reserveUpdate: () => {
        reserved = true;
        return true;
      },
      releaseUpdate: () => {
        reserved = false;
      },
    } as unknown as Options['production'],
    scenes: { setUpdatePending: () => {} } as unknown as Options['scenes'],
    controlToken: 'update-test-token',
    originPolicy: { mode: 'loopback' } as Options['originPolicy'],
    obs: async () => {
      const stream = {
        active,
        phase: active === true ? 'active' : 'unknown',
        pending: null,
        revision: 'stream',
      } as const;
      return { stream, record: { ...stream, active: null }, preparation: 'cleanup_pending' };
    },
  });
  const command = (action?: string) =>
    app.inject({
      method: 'POST',
      url: '/operator/updates/install-plan',
      headers: { 'x-runtime-token': 'update-test-token' },
      payload: action ? { action } : {},
    });
  assert.equal((await command()).statusCode, 409);
  assert.equal(reserved, false);
  active = null;
  assert.equal((await command()).statusCode, 200);
  assert.equal(reserved, true);
  assert.equal(await routes.beforeStop(), null);
  active = true;
  assert.match((await routes.beforeStop()) ?? '', /推流或录制/);
  assert.equal(reserved, false);

  const viewRes = await app.inject({ method: 'GET', url: '/local/v1/updates' });
  assert.equal(viewRes.statusCode, 200);
  const viewBody = viewRes.json<Record<string, unknown>>();
  assert.equal('notificationPending' in viewBody, false);
  assert.equal('notificationSafe' in viewBody, false);
  assert.equal('mulnxNotificationPending' in viewBody, false);

  for (const payload of [
    { action: 'entry-check' },
    { action: 'notify', version: '1.11.21' },
    { action: 'dismiss-notification', version: '1.11.21' },
    { action: 'dismiss-mulnx-notification', identity: 'id' },
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/operator/updates',
      headers: { origin },
      payload,
    });
    assert.equal(res.statusCode, 400);
  }
});

test('installed updates migrate legacy opt-out without deleting markers or unknown settings, and pause only for the current session', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-update-preference-'));
  const updatesDir = join(stateRoot, 'updates');
  const settingsPath = join(updatesDir, 'settings.json');
  const optOutPath = join(updatesDir, 'automatic-opt-out');
  t.onTestFinished(() => rm(stateRoot, { recursive: true, force: true }));
  await mkdir(updatesDir);
  await writeFile(optOutPath, '');
  const legacy = {
    automatic: false,
    lastAttempt: 123,
    highestVersion: '1.13.4',
    highestIdentity: 'a'.repeat(64),
    futureFlag: 'preserve-me',
  };
  await writeFile(settingsPath, JSON.stringify(legacy));
  const load = async (installed: boolean) => {
    const manager = new UpdateManager({
      stateRoot,
      bundleRoot: stateRoot,
      currentContentDigest: 'c'.repeat(64),
      installed,
      version: '1.13.4',
    });
    t.onTestFinished(() => manager.close());
    await manager.load();
    return manager;
  };

  const portable = await load(false);
  assert.equal(portable.status().automatic, false);
  assert.equal(portable.autoApplyState().eligible, false);
  assert.equal(portable.autoApplyState().reason, 'portable');
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), legacy);

  const upgraded = await load(true);
  assert.equal(upgraded.status().automatic, true);
  assert.equal(upgraded.status().sessionPaused, false);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), {
    ...legacy,
    automatic: true,
  });
  assert.equal(await readFile(optOutPath, 'utf8'), '');

  await upgraded.setAutomatic(false);
  assert.equal(upgraded.status().automatic, true);
  assert.equal(upgraded.status().sessionPaused, true);
  assert.equal((await load(true)).status().sessionPaused, false);
  assert.equal((await load(true)).status().automatic, true);
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), {
    ...legacy,
    automatic: true,
  });
});

test('auto-apply enforces strict safe window, staged priority, pre-install re-auth, and no loop retry', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-update-auto-apply-'));
  const updatesDir = join(stateRoot, 'updates');
  const logsDir = join(stateRoot, 'logs');
  const directory = 'download-auto-staged';
  const bytes = Buffer.from('auto staged bytes');
  t.onTestFinished(() => rm(stateRoot, { recursive: true, force: true }));
  await mkdir(join(updatesDir, directory), { recursive: true });
  await mkdir(logsDir, { recursive: true });

  const makeManifest = (version: string, payload: Buffer = bytes) =>
    updateManifestSchema.parse({
      schemaVersion: 'mizar.update.v1',
      repository: 'Starfie1d1272/Mizar',
      channel: 'stable',
      version,
      gitSha: 'a'.repeat(40),
      notes: '更新说明',
      compatibility: { minimumVersion: '1.11.0', maximumVersionExclusive: '2.0.0' },
      installer: {
        platform: 'win32-x64',
        format: 'nsis-setup',
        name: `Mizar-v${version}-Windows-x64-Setup.exe`,
        bytes: payload.length,
        sha256: createHash('sha256').update(payload).digest('hex'),
        contentDigest: 'b'.repeat(64),
      },
    });

  const stage = async (manifest: ReturnType<typeof makeManifest>, payload: Buffer = bytes) => {
    await mkdir(join(updatesDir, directory), { recursive: true });
    await writeFile(join(updatesDir, directory, manifest.installer.name), payload);
    await writeFile(
      join(updatesDir, directory, 'update-metadata.json'),
      Buffer.from(JSON.stringify(manifest)),
    );
    await writeFile(join(updatesDir, 'ready.json'), JSON.stringify({ directory, manifest }));
  };

  const staged = makeManifest('1.11.21');
  await stage(staged);
  let authCalls = 0;
  let authBehavior: 'ok' | 'provenance' = 'ok';
  const events: string[] = [];
  let sourceChecks = 0;
  const manager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    startupDelayMs: 5,
    log: (_stage, code) => events.push(code),
    source: {
      latest: async () => {
        sourceChecks++;
        throw new Error('update_network_failed');
      },
      authenticateMetadata: async () => {
        authCalls++;
        if (authBehavior === 'provenance') throw new Error('update_provenance_failed');
        return staged;
      },
    },
  });
  t.onTestFinished(() => manager.close());
  await manager.load();
  manager.desktopStartup('11111111-1111-4111-8111-111111111111');
  assert.ok(events.includes('update_staged_priority'));
  assert.equal(sourceChecks, 0);

  type Options = Parameters<typeof registerUpdateRoutes>[1];
  const idleObs = {
    stream: { active: false, phase: 'idle', pending: null, revision: 's' },
    record: { active: false, phase: 'idle', pending: null, revision: 'r' },
  } as const;
  let currentObs: Awaited<ReturnType<Options['obs']>> = undefined;
  let obsExtraBlock: string | null = null;
  let mode: 'preparation' | 'live' | 'hidden' = 'preparation';
  let canEnter = true;
  let canControl = true;
  let trialPending = false;
  let demoActive = false;
  let scenePreparing: string | undefined = undefined;
  let clock = 1_000;
  let reserved = false;
  const app = fastify();
  t.onTestFinished(() => app.close());
  const routes = registerUpdateRoutes(app, {
    manager,
    controlToken: 'auto-test-token',
    originPolicy: { mode: 'loopback' } as Options['originPolicy'],
    production: {
      get: () => ({ mode, canEnter }),
      canControl: () => canControl,
      isTrialPending: () => trialPending,
      reserveUpdate: () => {
        reserved = true;
        return true;
      },
      releaseUpdate: () => {
        reserved = false;
      },
    } as unknown as Options['production'],
    scenes: {
      get: () => ({ preparing: scenePreparing }),
      setUpdatePending: () => {},
    } as unknown as Options['scenes'],
    obs: async () => currentObs,
    obsExtraBlock: () => obsExtraBlock,
    demoActive: () => demoActive,
    autoApplySettleMs: 10_000,
    now: () => clock,
  });
  const callHost = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/operator/updates/install-plan',
      headers: { 'x-runtime-token': 'auto-test-token' },
      payload,
    });

  // Safe window rejection matrix: OBS unknown, active, transitioning, extra outputs, and busy session.
  const rejectedObsCases: Awaited<ReturnType<Options['obs']>>[] = [
    undefined,
    {
      stream: { active: null, phase: 'unknown', pending: null, revision: 's' },
      record: idleObs.record,
    },
    {
      stream: { active: true, phase: 'active', pending: null, revision: 's' },
      record: idleObs.record,
    },
    {
      stream: idleObs.stream,
      record: { active: true, phase: 'active', pending: null, revision: 'r' },
    },
    {
      stream: { active: false, phase: 'starting', pending: 'start', revision: 's' },
      record: idleObs.record,
    },
    {
      stream: { active: false, phase: 'stopping', pending: 'stop', revision: 's' },
      record: idleObs.record,
    },
    {
      stream: { active: false, phase: 'reconnecting', pending: null, revision: 's' },
      record: idleObs.record,
    },
    {
      stream: idleObs.stream,
      record: { active: false, phase: 'paused', pending: null, revision: 'r' },
    },
  ];
  for (const obsCase of rejectedObsCases) {
    currentObs = obsCase;
    const status = (await callHost({ action: 'auto-status' })).json<{
      shouldAutoApply: boolean;
    }>();
    assert.equal(status.shouldAutoApply, false);
    assert.equal((await callHost({ trigger: 'auto', expectedVersion: '1.11.21' })).statusCode, 409);
  }
  currentObs = idleObs;
  obsExtraBlock = 'OBS 场景集合正在切换';
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  obsExtraBlock = null;

  mode = 'live';
  routes.onModeChange(mode);
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  mode = 'hidden';
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  mode = 'preparation';
  routes.onModeChange(mode);
  assert.equal((await callHost({ action: 'auto-status' })).json().reason, 'settling');
  clock += 10_000;

  canEnter = false;
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  canEnter = true;
  canControl = false;
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  canControl = true;
  trialPending = true;
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  trialPending = false;
  demoActive = true;
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  demoActive = false;
  scenePreparing = 'scene-1';
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  scenePreparing = undefined;

  // Explicit idle allows auto-apply, re-authenticates metadata, and beforeStop re-checks strict OBS gate.
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, true);
  assert.equal((await callHost({ trigger: 'auto', expectedVersion: '1.11.21' })).statusCode, 200);
  assert.equal(authCalls, 1);
  assert.equal(reserved, true);
  currentObs = {
    stream: { active: null, phase: 'unknown', pending: null, revision: 's' },
    record: idleObs.record,
  };
  assert.match((await routes.beforeStop()) ?? '', /尚未确认/);
  assert.equal(reserved, false);

  // Cancel on staged version suppresses auto-apply this session without deleting ready.json.
  currentObs = idleObs;
  await manager.cancel();
  assert.equal(manager.status().staged?.version, '1.11.21');
  assert.equal(manager.autoApplyState().reason, 'cancelled_this_session');
  await manager.setAutomatic(true);
  assert.equal(manager.autoApplyState().eligible, true);

  // Invalid signature during auto-apply fails, discards staged, and suppresses retry for the bad version.
  authBehavior = 'provenance';
  assert.equal((await callHost({ trigger: 'auto', expectedVersion: '1.11.21' })).statusCode, 409);
  assert.equal(authCalls, 2);
  assert.equal(manager.status().staged, null);
  await stage(staged);
  await manager.load();
  assert.equal(manager.autoApplyState().reason, 'failed_this_startup');
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);

  // Tampered package is rejected on auto-apply and never bypasses pre-install integrity verification.
  const tamperedManifest = makeManifest('1.11.21', bytes);
  await stage(tamperedManifest, Buffer.from('tampered!! bytes!'));
  const tamperedManager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    source: {
      latest: async () => null,
      authenticateMetadata: async () => tamperedManifest,
    },
  });
  t.onTestFinished(() => tamperedManager.close());
  await tamperedManager.load();
  assert.equal(tamperedManager.status().staged?.version, '1.11.21');
  await assert.rejects(
    tamperedManager.prepare({ auto: true, expectedVersion: '1.11.21' }),
    /update_download_corrupt/,
  );
  assert.equal(tamperedManager.status().staged, null);
  assert.equal(tamperedManager.autoApplyState().reason, 'no_staged');

  // last-applier-result rolled_back suppresses the bad version on startup without blocking a higher patch.
  await stage(staged);
  await writeFile(
    join(logsDir, 'last-applier-result.json'),
    JSON.stringify({ operation: 'apply-update', status: 'rolled_back', version: '1.11.21' }),
  );
  const rolledBack = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    startupDelayMs: 5,
    source: {
      latest: async () => {
        sourceChecks++;
        throw new Error('update_network_failed');
      },
      authenticateMetadata: async () => staged,
    },
  });
  t.onTestFinished(() => rolledBack.close());
  await rolledBack.load();
  assert.equal(rolledBack.autoApplyState().eligible, false);
  assert.equal(rolledBack.autoApplyState().reason, 'failed_this_startup');
  assert.equal(rolledBack.status().autoApplySuppressedReason, 'failed_this_startup');

  // Corrupt ready.json is rejected on load; higher patch version is eligible.
  await writeFile(join(updatesDir, 'ready.json'), '{bad json');
  const corrupt = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
  });
  t.onTestFinished(() => corrupt.close());
  await corrupt.load();
  assert.equal(corrupt.status().staged, null);

  const patch = makeManifest('1.11.22');
  await stage(patch);
  const patched = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
  });
  t.onTestFinished(() => patched.close());
  await patched.load();
  assert.equal(patched.autoApplyState().eligible, true);
  assert.equal(patched.autoApplyState().version, '1.11.22');

  // Host-reported extract failure suppresses that version for the current startup.
  patched.recordAutoApplyFailure('1.11.22');
  assert.equal(patched.autoApplyState().eligible, false);
  assert.equal(patched.autoApplyState().reason, 'failed_this_startup');

  // Offline / source failure on non-staged startup never falsely reports current.
  await rm(join(updatesDir, 'ready.json'), { force: true });
  const offline = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.11.20',
    source: {
      latest: async () => {
        throw new Error('update_network_failed');
      },
      authenticateMetadata: async () => {
        throw new Error('unused');
      },
    },
  });
  t.onTestFinished(() => offline.close());
  await offline.load();
  await offline.check('auto', 'startup');
  assert.equal(offline.status().checkedCurrent, false);
  assert.equal(offline.status().error, 'update_network_failed');
});

test('auto-apply completes real production stop handoff, enforces OBS 4-state, blocks TOCTOU/disconnect/drafts, and handles early cancel/RC/backoff', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-update-real-handoff-'));
  const updatesDir = join(stateRoot, 'updates');
  const logsDir = join(stateRoot, 'logs');
  const directory = 'download-real';
  const bytes = Buffer.from('real handoff bytes');
  t.onTestFinished(() => rm(stateRoot, { recursive: true, force: true }));
  await mkdir(join(updatesDir, directory), { recursive: true });
  await mkdir(logsDir, { recursive: true });

  const makeManifest = (version: string) =>
    updateManifestSchema.parse({
      schemaVersion: 'mizar.update.v1',
      repository: 'Starfie1d1272/Mizar',
      channel: 'stable',
      version,
      gitSha: 'a'.repeat(40),
      notes: '更新说明',
      compatibility: { minimumVersion: '1.11.0', maximumVersionExclusive: '2.0.0' },
      installer: {
        platform: 'win32-x64',
        format: 'nsis-setup',
        name: `Mizar-v${version}-Windows-x64-Setup.exe`,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        contentDigest: 'b'.repeat(64),
      },
    });
  const staged = makeManifest('1.17.3');
  const stage = async (manifest = staged) => {
    await mkdir(join(updatesDir, directory), { recursive: true });
    await writeFile(join(updatesDir, directory, manifest.installer.name), bytes);
    await writeFile(
      join(updatesDir, directory, 'update-metadata.json'),
      Buffer.from(JSON.stringify(manifest)),
    );
    await writeFile(join(updatesDir, 'ready.json'), JSON.stringify({ directory, manifest }));
  };
  await stage();

  // P2: Installed RC/prerelease must NOT auto-upgrade to stable (manual still works).
  const rcManager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.17.3-rc.1',
    source: { latest: async () => null, authenticateMetadata: async () => staged },
  });
  t.onTestFinished(() => rcManager.close());
  await rcManager.load();
  assert.equal(rcManager.autoApplyState().eligible, false);
  assert.equal(rcManager.autoApplyState().reason, 'prerelease');
  assert.equal((await rcManager.prepare()).version, '1.17.3');

  // P1: Early Applier cancel/failure with version: null suppresses current staged only if not older.
  const readyPath = join(updatesDir, 'ready.json');
  const resultPath = join(logsDir, 'last-applier-result.json');
  await writeFile(
    resultPath,
    JSON.stringify({ operation: 'apply-update', status: 'cancelled', version: null }),
  );
  const nowSec = Date.now() / 1000;
  await utimes(readyPath, nowSec - 10, nowSec - 10);
  await utimes(resultPath, nowSec, nowSec);
  const earlyCancel = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.17.2',
    source: { latest: async () => null, authenticateMetadata: async () => staged },
  });
  t.onTestFinished(() => earlyCancel.close());
  await earlyCancel.load();
  assert.equal(earlyCancel.autoApplyState().eligible, false);
  assert.equal(earlyCancel.autoApplyState().reason, 'failed_this_startup');

  await utimes(resultPath, nowSec - 20, nowSec - 20);
  const staleResult = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.17.2',
    source: { latest: async () => null, authenticateMetadata: async () => staged },
  });
  t.onTestFinished(() => staleResult.close());
  await staleResult.load();
  assert.equal(staleResult.autoApplyState().eligible, true);
  await rm(resultPath, { force: true });

  // P2: Transient update_trust_metadata_failed backs off instead of permanently suppressing,
  // and fires deferred startup check after planning resets.
  let clock = 10_000;
  let trustCalls = 0;
  let latestCalls = 0;
  const backoffManager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.17.2',
    now: () => clock,
    startupDelayMs: 60_000,
    source: {
      latest: async () => {
        latestCalls++;
        return null;
      },
      authenticateMetadata: async () => {
        trustCalls++;
        if (trustCalls === 1) throw new Error('update_trust_metadata_failed');
        return staged;
      },
    },
  });
  t.onTestFinished(() => backoffManager.close());
  await backoffManager.load();
  backoffManager.desktopStartup('22222222-2222-4222-8222-222222222222');
  await assert.rejects(
    backoffManager.prepare({ auto: true, expectedVersion: '1.17.3' }),
    /update_trust_metadata_failed/,
  );
  assert.equal(backoffManager.autoApplyState().reason, 'retry_backoff');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(latestCalls, 1);
  clock += 5 * 60_000;
  assert.equal(backoffManager.autoApplyState().eligible, true);

  // P0 + P1: Real UpdateManager + createProduction + registerUpdateRoutes + registerProductStop.
  const makeProduction = (onModeChange: (mode: 'preparation' | 'live' | 'hidden') => void) =>
    createProduction({
      scenes: {
        holdAutomatic: () => {},
        selectWaitingForExit: async () => ({ ok: true as const }),
        controlValid: () => true,
        get: () => ({ active: 'waiting', preparing: undefined, revision: 's' }),
        setResourceActivationPending: () => {},
        resumeAutomatic: () => {},
      } as unknown as Parameters<typeof createProduction>[0]['scenes'],
      camera: () => undefined,
      demo: () => undefined,
      observer: { endProduction: async () => {} },
      binding: () => undefined,
      waitForBroadcast: async () => {},
      obsExit: {
        previousUnconfirmed: false,
        record: async () => {},
        wait: async () => {},
      },
      onModeChange,
      warn: () => {},
      error: () => {},
    });

  const idleObs = {
    stream: { active: false, phase: 'idle', pending: null, revision: 's' },
    record: { active: false, phase: 'idle', pending: null, revision: 'r' },
  } as const;
  const unknownObs = {
    stream: { active: null, phase: 'unknown', pending: null, revision: 's' },
    record: { active: null, phase: 'unknown', pending: null, revision: 'r' },
  } as const;
  const activeObs = {
    stream: { active: true, phase: 'active', pending: null, revision: 's' },
    record: idleObs.record,
  } as const;

  let currentObs: Awaited<ReturnType<Parameters<typeof registerUpdateRoutes>[1]['obs']>> =
    unknownObs;
  let obsProcessState: 'stopped' | 'running' | 'error' = 'stopped';
  let stopped = false;
  let obsInterceptor: (() => Promise<void>) | undefined;
  let authGate: Promise<void> | undefined;
  let onAuthStart: (() => void) | undefined;
  const modeObserver: { onModeChange?: (mode: 'preparation' | 'live' | 'hidden') => void } = {};

  const production = makeProduction((nextMode) => modeObserver.onModeChange?.(nextMode));
  const manager = new UpdateManager({
    stateRoot,
    bundleRoot: stateRoot,
    currentContentDigest: 'c'.repeat(64),
    installed: true,
    version: '1.17.2',
    now: () => clock,
    source: {
      latest: async () => null,
      authenticateMetadata: async () => {
        onAuthStart?.();
        if (authGate) await authGate;
        return staged;
      },
    },
  });
  t.onTestFinished(() => manager.close());
  await manager.load();

  const app = fastify();
  t.onTestFinished(() => app.close());
  const routesRef = registerUpdateRoutes(app, {
    manager,
    controlToken: 'real-handoff-token',
    originPolicy: { mode: 'loopback', bindHost: '127.0.0.1', allowedOrigins: [] },
    production,
    scenes: {
      get: () => ({ preparing: undefined }),
      setUpdatePending: () => {},
    } as unknown as Parameters<typeof registerUpdateRoutes>[1]['scenes'],
    obs: async () => {
      if (obsInterceptor) await obsInterceptor();
      return currentObs;
    },
    obsProcessRunning: async () => {
      if (obsProcessState === 'error') throw new Error('powershell failed');
      return obsProcessState === 'running';
    },
    autoApplySettleMs: 10_000,
    now: () => clock,
  });
  modeObserver.onModeChange = routesRef.onModeChange;
  registerProductStop(
    app,
    {
      controlToken: 'real-handoff-token',
      stop: () => {
        stopped = true;
      },
    },
    {
      readTrial: () => ({ active: false }),
      shutdown: production.shutdown,
      beforeStop: routesRef.beforeStop,
    },
  );
  const callHost = (payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/operator/updates/install-plan',
      headers: { 'x-runtime-token': 'real-handoff-token' },
      payload,
    });

  // P1: OBS 4-state rule.
  currentObs = unknownObs;
  obsProcessState = 'stopped';
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, true);
  obsProcessState = 'running';
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  obsProcessState = 'error';
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  currentObs = activeObs;
  obsProcessState = 'stopped';
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);

  // P1: Unsaved main-window draft lease blocks auto-apply until cleared.
  currentObs = unknownObs;
  obsProcessState = 'stopped';
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/operator/updates',
        headers: { origin },
        payload: { action: 'draft', dirty: true },
      })
    ).statusCode,
    200,
  );
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, false);
  await app.inject({
    method: 'POST',
    url: '/operator/updates',
    headers: { origin },
    payload: { action: 'draft', dirty: false },
  });
  assert.equal((await callHost({ action: 'auto-status' })).json().shouldAutoApply, true);

  // P1: TOCTOU — entering live mode while final async OBS check is pending must reject auto plan.
  currentObs = idleObs;
  let obsCallCount = 0;
  let releaseObs!: () => void;
  let enteredSecondObs!: () => void;
  const secondObsReady = new Promise<void>((resolve) => {
    enteredSecondObs = resolve;
  });
  obsInterceptor = async () => {
    obsCallCount++;
    if (obsCallCount === 2) {
      enteredSecondObs();
      await new Promise<void>((resolve) => {
        releaseObs = resolve;
      });
    }
  };
  const racingPlan = callHost({ trigger: 'auto', expectedVersion: '1.17.3' });
  await secondObsReady;
  const enterRes = await production.change({
    action: 'enter',
    expectedRevision: production.get().revision,
    preparationId: null,
  });
  assert.equal(enterRes.ok, true);
  assert.equal(production.get().mode, 'live');
  releaseObs();
  assert.equal((await racingPlan).statusCode, 409);
  assert.equal(production.get().mode, 'live');
  assert.equal(manager.status().activity, 'idle');
  obsInterceptor = undefined;

  // Return to preparation and pass settle delay.
  const finishRes = await production.change({
    action: 'finish',
    expectedRevision: production.get().revision,
    preparationId: null,
  });
  assert.equal(finishRes.ok, true);
  clock += 10_000;

  // P1: Real loopback HTTP disconnect mid-auth must NOT leave orphaned installing / canEnter:false.
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = Number(new URL(address).port);
  let releaseAuth!: () => void;
  let authStarted!: () => void;
  const authStartedPromise = new Promise<void>((resolve) => {
    authStarted = resolve;
  });
  authGate = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  onAuthStart = authStarted;
  const body = JSON.stringify({ trigger: 'auto', expectedVersion: '1.17.3' });
  const req = http.request({
    host: '127.0.0.1',
    port,
    path: '/operator/updates/install-plan',
    method: 'POST',
    headers: {
      'x-runtime-token': 'real-handoff-token',
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    },
  });
  req.on('error', () => {});
  req.write(body);
  req.end();
  await authStartedPromise;
  req.destroy();
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseAuth();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(manager.status().activity, 'idle');
  assert.equal(production.get().canEnter, true);

  // P2: A rejected second install-plan request must NOT release the first request's reservation.
  onAuthStart = undefined;
  authGate = undefined;
  currentObs = idleObs;
  const firstPlanRes = await callHost({ trigger: 'auto', expectedVersion: '1.17.3' });
  assert.equal(firstPlanRes.statusCode, 200);
  assert.equal(production.get().canEnter, false);
  const secondPlanRes = await callHost({ trigger: 'auto', expectedVersion: '1.17.3' });
  assert.equal(secondPlanRes.statusCode, 409);
  assert.equal(production.get().canEnter, false);
  currentObs = activeObs;
  assert.match((await routesRef.beforeStop()) ?? '', /推流或录制/);
  assert.equal(production.get().canEnter, true);

  // P1: confirm-exit rejects new draft or active OBS while GUI is still alive and releases reservation.
  currentObs = idleObs;
  assert.equal((await callHost({ trigger: 'auto', expectedVersion: '1.17.3' })).statusCode, 200);
  await app.inject({
    method: 'POST',
    url: '/operator/updates',
    headers: { origin },
    payload: { action: 'draft', dirty: true },
  });
  const confirmDraftRes = await callHost({ action: 'confirm-exit', trigger: 'auto' });
  assert.equal(confirmDraftRes.statusCode, 409);
  assert.equal(production.get().canEnter, true);
  await app.inject({
    method: 'POST',
    url: '/operator/updates',
    headers: { origin },
    payload: { action: 'draft', dirty: false },
  });
  assert.equal((await callHost({ trigger: 'auto', expectedVersion: '1.17.3' })).statusCode, 200);
  currentObs = activeObs;
  const confirmObsRes = await callHost({ action: 'confirm-exit', trigger: 'auto' });
  assert.equal(confirmObsRes.statusCode, 409);
  assert.equal(production.get().canEnter, true);

  // P0: Auto plan returns 200, confirm-exit returns 200, and real /operator/runtime/stop returns 202.
  currentObs = unknownObs;
  obsProcessState = 'stopped';
  const planRes = await callHost({ trigger: 'auto', expectedVersion: '1.17.3' });
  assert.equal(planRes.statusCode, 200);
  assert.equal((await callHost({ action: 'confirm-exit', trigger: 'auto' })).statusCode, 200);
  assert.equal(production.get().canEnter, false);
  const stopRes = await app.inject({
    method: 'POST',
    url: '/operator/runtime/stop',
    headers: { 'x-runtime-token': 'real-handoff-token' },
  });
  assert.equal(stopRes.statusCode, 202);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, true);
});

test('UpdateManager consumes only apply-update results from last-applier-result.json', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'mizar-applier-result-'));
  const logsDir = join(stateRoot, 'logs');
  await mkdir(logsDir, { recursive: true });
  t.onTestFinished(async () => {
    await rm(stateRoot, { recursive: true, force: true });
  });
  const resultPath = join(logsDir, 'last-applier-result.json');
  const makeManager = () =>
    new UpdateManager({
      stateRoot,
      bundleRoot: stateRoot,
      currentContentDigest: 'c'.repeat(64),
      installed: true,
      version: '1.12.0',
      source: {
        latest: async () => null,
        authenticateMetadata: async () => {
          throw new Error('unused');
        },
      },
    });

  await writeFile(
    resultPath,
    JSON.stringify({
      operation: 'apply-update',
      status: 'rolled_back',
      version: '1.13.0',
      message: '新版启动失败，已自动回退到上一版本',
    }),
  );
  const first = makeManager();
  t.onTestFinished(() => first.close());
  await first.load();
  assert.equal(first.status().lastResult, 'restored');
  assert.equal(first.status().lastResultVersion, '1.13.0');

  await writeFile(
    resultPath,
    JSON.stringify({ operation: 'apply-update', status: 'cancelled', version: '1.13.0' }),
  );
  const second = makeManager();
  t.onTestFinished(() => second.close());
  await second.load();
  assert.equal(second.status().lastResult, 'cancelled');

  await writeFile(
    resultPath,
    JSON.stringify({ operation: 'install', status: 'failed', version: '1.13.0' }),
  );
  const third = makeManager();
  t.onTestFinished(() => third.close());
  await third.load();
  assert.equal(third.status().lastResult, null);
});

test('Demo recovery retains its marker and remains isolated until output restoration commits', async (t) => {
  const { directory } = await fixture(t);
  const markerPath = join(directory, 'demo-test.json');
  const requestId = randomUUID();
  const marker = { version: 'mizar.demo-test.v1', requestId, teamAName: 'A', teamBName: 'B' };
  await writeFile(markerPath, JSON.stringify(marker));
  let outputQuarantined = true;
  let failFormalRestore = true;
  let failOutputRestore = true;
  const stages: string[] = [];
  type Options = ConstructorParameters<typeof DemoTestController>[0];
  const open = () =>
    new DemoTestController({
      markerPath,
      recovery: readDemoTestRecovery(markerPath),
      dataReady: () => false,
      context: null,
      runtime: createProgramRuntime('demo-recovery-test'),
      obs: async () => undefined,
      scenes: {
        get: () => ({ revision: 'observed-scene' }),
        selectWaitingForExit: async () => ({ ok: false, message: 'OBS offline' }),
      } as unknown as Options['scenes'],
      production: {
        setTrialPreparation: () => {},
        setTrialPending: () => {},
        deferTrialObsExit: async () => {
          stages.push('obs_recovery_handoff');
        },
        reserveTrialOperation: () => true,
        releaseTrialOperation: () => {},
      } as unknown as Options['production'],
      diagnostic: (stage) => stages.push(stage),
      quarantineOutput(value) {
        if (!value && failOutputRestore) throw new Error('restore interrupted');
        outputQuarantined = value;
      },
      refresh: () => {},
      restoreFormal: async () => {
        if (failFormalRestore) throw new Error('formal restore interrupted');
      },
      hold: () => {},
    });
  let demo = open();
  assert.equal((await demo.command({ action: 'finish', requestId })).code, 200);
  assert.equal(demo.get().phase, 'recovery');
  assert.equal(demo.canAcceptGsi(), false);
  assert.equal((await demo.command({ action: 'complete', requestId })).code, 409);
  assert.deepEqual(readDemoTestRecovery(markerPath), { ...marker, localRestored: true });
  assert.equal(demo.get().active, true);
  assert.ok(stages.includes('obs_recovery_handoff'));
  assert.ok(stages.includes('formal_restore'));
  failFormalRestore = false;
  assert.equal((await demo.command({ action: 'complete', requestId })).code, 409);
  assert.deepEqual(readDemoTestRecovery(markerPath), { ...marker, localRestored: true });
  assert.equal(outputQuarantined, true);
  assert.ok(stages.includes('formal_output_restore'));
  failOutputRestore = false;
  demo = open();
  assert.equal((await demo.command({ action: 'complete', requestId })).code, 200);
  await assert.rejects(readFile(markerPath), { code: 'ENOENT' });
  assert.equal(outputQuarantined, false);
  assert.equal(demo.canAcceptGsi(), false);
  demo.openFormalBoundary();
  assert.equal(demo.canAcceptGsi(), true);
});

test('rehearsal binding reaches production projections, retires, and can be loaded again', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'mizar-rehearsal-binding-'));
  const app = buildApp({
    matchManifestPath: join(directory, 'match.json'),
    obsConfigPath: join(directory, 'obs.json'),
    rehearsalFixturePath: fileURLToPath(
      new URL('../../../fixtures/epl-s24/rehearsal.generated.json', import.meta.url),
    ),
  });
  t.onTestFinished(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const command = (path: string) =>
    app.inject({
      method: 'POST',
      url: `/operator/rivals-rehearsal/${path}`,
      headers: { host, origin },
    });
  const document = () => app.inject('/local/v1/match-document');
  assert.equal((await document()).statusCode, 404);
  for (let run = 0; run < 2; run++) {
    const loaded = await command('load');
    assert.equal(loaded.statusCode, 200, loaded.body);
    assert.equal(loaded.json().loaded, true);
    const selected = await document();
    assert.equal(selected.statusCode, 200);
    assert.equal(selected.json().source, 'fixture');
    const presentation = await app.inject('/local/v1/program-presentation');
    assert.equal(presentation.json().match?.matchId, loaded.json().selectedMatchId);
    const stopped = await command('stop');
    assert.equal(stopped.statusCode, 200, stopped.body);
    assert.equal(stopped.json().loaded, false);
    assert.equal((await document()).statusCode, 404);
    assert.equal((await app.inject('/local/v1/program-presentation')).json().match, null);
  }
});

function withEnv(t: TestContext, entries: Record<string, string>) {
  for (const [key, value] of Object.entries(entries)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.onTestFinished(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'mizar-runtime-boundaries-'));
  t.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const webRoot = join(directory, 'web');
  await mkdir(webRoot);
  await writeFile(join(webRoot, 'index.html'), '<html><main>Mizar</main></html>');
  return {
    directory,
    options: {
      webRoot,
      matchManifestPath: join(directory, 'match-context.json'),
      localTournamentPath: join(directory, 'local-tournament.json'),
    },
  };
}

test('private production routes require a loopback Host and remain private in LAN mode', async (t) => {
  const { options } = await fixture(t);
  const app = buildApp(options);
  const lan = buildApp({
    ...options,
    host: '0.0.0.0',
    localWebLanMode: true,
    localWebAllowedOrigins: ['http://studio.test:3000'],
  });
  t.onTestFinished(async () => {
    await app.close();
    await lan.close();
  });

  const privatePaths = [
    '/debug/runtime',
    '/local/v1/tournament',
    '/local/v1/resource-library',
    '/resources',
    '/workspace/review',
    '/workspace/connection',
    '/workspace/game-picture',
  ];
  for (const url of privatePaths) {
    const trusted = await app.inject({ url, headers: { host: '[::1]:3000' } });
    assert.equal(trusted.statusCode, 200, url);
    const foreign = await app.inject({
      url,
      headers: {
        host: 'foreign.example:3000',
        'sec-fetch-site': 'same-origin',
        'x-forwarded-host': host,
      },
    });
    assert.equal(foreign.statusCode, 403, url);
    assert.equal((await lan.inject({ url, headers: { host } })).statusCode, 403, url);
  }

  const encodedPrivate = '/lo%63al/v1/tournament';
  assert.equal(
    (await app.inject({ url: encodedPrivate, headers: { host: 'foreign.example:3000' } }))
      .statusCode,
    403,
  );
  assert.equal((await lan.inject({ url: encodedPrivate, headers: { host } })).statusCode, 403);

  const publicProgram = await lan.inject({
    url: '/program',
    headers: { host: 'studio.test:3000' },
  });
  assert.equal(publicProgram.statusCode, 200);
  const unknown = await app.inject({
    url: '/workspace/not-a-page',
    headers: { host, accept: 'text/html' },
  });
  assert.equal(unknown.statusCode, 404);
  const write = await app.inject({
    method: 'POST',
    url: '/operator/%66eedback',
    headers: { host, origin: 'https://foreign.example' },
    payload: {},
  });
  assert.equal(write.statusCode, 403);
});

test('image retry replaces a corrupt asset and concurrent retries publish the same bytes', async (t) => {
  const { directory, options } = await fixture(t);
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j+1EAAAAASUVORK5CYII=',
    'base64',
  );
  const digest = createHash('sha256').update(image).digest('hex');
  const filename = `${digest}.png`;
  const assets = join(directory, 'local-assets');
  await mkdir(assets);
  await writeFile(join(assets, filename), image.subarray(0, 8));

  const app = buildApp(options);
  t.onTestFinished(() => app.close());
  const url = `/local/v1/local-assets/${filename}`;
  assert.equal((await app.inject(url)).statusCode, 404);
  const upload = () =>
    app.inject({
      method: 'POST',
      url: '/operator/local-asset',
      headers: { host, origin },
      payload: { mimeType: 'image/png', base64: image.toString('base64') },
    });
  for (const reply of await Promise.all([upload(), upload()])) {
    assert.equal(reply.statusCode, 200);
    assert.deepEqual(reply.json(), { url });
  }
  assert.deepEqual(await readFile(join(assets, filename)), image);
  const reopened = buildApp(options);
  t.onTestFinished(() => reopened.close());
  const reply = await reopened.inject(url);
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(reply.rawPayload, image);
});

test('a failed consumer close still releases the local writer and withholds the receipt', async (t) => {
  const { directory, options } = await fixture(t);
  const instanceId = randomUUID();
  const outboxPath = join(directory, 'outbox.json');
  withEnv(t, { MIZAR_STATE_ROOT: directory, MIZAR_PRODUCT_INSTANCE: instanceId });
  const failure = new Error('consumer could not close');
  const app = buildApp({
    ...options,
    reliableOutboxPath: outboxPath,
    deliveryConsumers: [
      {
        getHealth: () => ({
          id: 'test-consumer',
          state: 'idle',
          inFlight: false,
          hasPendingLatest: false,
          offered: 0,
          sent: 0,
          coalesced: 0,
          failed: 0,
        }),
        close: async () => {
          throw failure;
        },
      },
    ],
    productRuntime: {
      instanceId,
      artifactSha256: 'a'.repeat(64),
      gitSha: 'a'.repeat(40),
      controlToken: randomUUID(),
      stop: () => {},
    },
  });
  await app.ready();
  await assert.rejects(
    app.close(),
    (error) => error instanceof AggregateError && error.errors.includes(failure),
  );
  await assert.rejects(readFile(join(directory, 'data', `runtime-flush-${instanceId}.json`)), {
    code: 'ENOENT',
  });
  const restarted = new ReliableOutbox(outboxPath);
  try {
    await restarted.load();
  } finally {
    await restarted.close();
  }
});

test('an overdue website shutdown releases the real SQLite writer before the local receipt', async (t) => {
  const { directory, options } = await fixture(t);
  const instanceId = randomUUID();
  const artifactSha256 = 'a'.repeat(64);
  const state = join(directory, 'data');
  const path = join(state, 'reliable-outbox.json');
  await mkdir(state);
  const receipt = join(state, `runtime-flush-${instanceId}.json`);
  withEnv(t, { MIZAR_STATE_ROOT: directory, MIZAR_PRODUCT_INSTANCE: instanceId });
  let resolveRemote!: () => void;
  const remote = new Promise<void>((resolve) => {
    resolveRemote = resolve;
  });
  let enterShutdown!: (signal: AbortSignal) => void;
  const entered = new Promise<AbortSignal>((resolve) => {
    enterShutdown = resolve;
  });
  t.onTestFinished(() => resolveRemote());
  const app = buildApp({
    ...options,
    reliableOutboxPath: path,
    productRuntime: {
      instanceId,
      artifactSha256,
      appVersion: '1.11.5',
      gitSha: 'a'.repeat(40),
      controlToken: randomUUID(),
      stop: () => {},
    },
    rivalhubConnection: {
      view: () => ({ paired: false }),
      maintain: () => () => {},
      reliableAuthorityScope: () => undefined,
      reliableExactSource: () => undefined,
      clearStats: () => {},
      shutdownSource: (signal: AbortSignal) => {
        enterShutdown(signal);
        return remote;
      },
    } as unknown as RivalHubConnection,
  });
  t.onTestFinished(() => app.close());
  await app.ready();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const closing = app.close();
  const signal = await entered;
  await assert.rejects(readFile(receipt), { code: 'ENOENT' });
  vi.advanceTimersByTime(9000);
  await closing;
  assert.equal(signal.aborted, true);
  assert.deepEqual(JSON.parse(await readFile(receipt, 'utf8')), {
    instanceId,
    artifactSha256,
    pid: process.pid,
  });
  const second = new ReliableOutbox(path);
  try {
    await second.load();
    resolveRemote();
  } finally {
    await second.close();
  }
});

test('RivalHubLibrary separates manual refresh from 60s background cooldown and reports cache persistence failures honestly', async (t) => {
  const { directory } = await fixture(t);
  let now = 100_000;
  let calls = 0;
  let online = true;
  const schedule = {
    schemaVersion: 'rivalhub.broadcast-schedule-window.v1' as const,
    revision: 'rev-1',
    competition: { competitionId: 'comp-1', slug: 'comp-1', name: 'Test Cup', themeColor: null },
    from: '2026-11-01T00:00:00.000Z',
    to: '2026-11-30T00:00:00.000Z',
    matches: [],
  };
  const validPath = join(directory, 'library.json');
  const library = new RivalHubLibrary(
    validPath,
    'comp-1',
    async () => {
      calls++;
      if (!online) throw new Error('network down');
      return schedule;
    },
    async () => ({}),
    () => now,
  );
  const waitIdle = async () => {
    while ((await library.view(false)).library.refreshing) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  const first = await library.view();
  assert.equal(calls, 1);
  assert.equal(first.library.error, null);
  assert.ok(first.library.syncedAt);
  await waitIdle();

  now += 61_000;
  online = false;
  await library.view();
  await waitIdle();
  assert.equal(calls, 2);

  online = true;
  now += 5_000;
  const bg = await library.view(false);
  assert.equal(calls, 2);
  assert.match(bg.library.error ?? '', /网站暂时无法连接/);

  const manual = await library.view(true);
  assert.equal(calls, 3);
  assert.equal(manual.library.error, null);

  const blockedDir = join(directory, 'blocked-file');
  await writeFile(blockedDir, 'not-a-directory');
  const unwriteable = new RivalHubLibrary(
    join(blockedDir, 'library.json'),
    'comp-1',
    async () => schedule,
    async () => ({}),
    () => now,
  );
  const result = await unwriteable.view(true);
  assert.equal(result.matches.length, 0);
  assert.equal(result.library.syncedAt, null);
  assert.match(result.library.error ?? '', /本机缓存保存失败/);
});

test('entering workspace bounds broadcast wait and BusinessJournal failure does not block flush receipt', async (t) => {
  const { directory } = await fixture(t);
  const instanceId = randomUUID();
  const artifactSha256 = 'b'.repeat(64);
  const dataDir = join(directory, 'data');
  await mkdir(dataDir);
  withEnv(t, { MIZAR_STATE_ROOT: directory, MIZAR_PRODUCT_INSTANCE: instanceId });

  vi.useFakeTimers({ toFake: ['setTimeout'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  const production = createProduction({
    scenes: {
      holdAutomatic: () => {},
      selectWaitingForExit: async () => ({ ok: true }),
      controlValid: () => () => true,
      get: () => ({ revision: 'rev-1' }),
      setResourceActivationPending: () => {},
    } as unknown as Parameters<typeof createProduction>[0]['scenes'],
    camera: () => undefined,
    demo: () => undefined,
    observer: { endProduction: () => {} },
    binding: () => undefined,
    waitForBroadcast: () => new Promise(() => {}),
    obsExit: { previousUnconfirmed: false, record: async () => {}, wait: async () => {} },
    warn: () => {},
    error: () => {},
  });
  const entering = production.change({
    action: 'enter',
    expectedRevision: production.get().revision,
    preparationId: randomUUID(),
  });
  await Promise.resolve();
  vi.advanceTimersByTime(2600);
  const entered = await entering;
  assert.equal(entered.ok, true);
  assert.equal(production.get().mode, 'live');

  const journal = new BusinessJournal(
    directory,
    () => {},
    '1.0.0',
    () => {
      throw new Error('disk full');
    },
  );
  journal.write('test_stage', { ok: true });
  assert.equal(journal.getStatus(), 'write_failed');
  const app = fastify();
  registerCompanionShutdown(app, {
    stopDirector: () => {},
    stopObservation: () => {},
    unsubscribePresentation: () => {},
    closeCamera: () => {},
    closeMusic: () => {},
    closeGameAudio: () => {},
    closeObs: () => {},
    waitForObsExit: async () => {},
    stopCstv: [],
    closeDeliveryConsumers: [],
    closeProjection: () => {},
    closeCues: () => {},
    stopWebsiteDelivery: () => {},
    flushWebsiteDiagnostics: () => {},
    closeRuntime: () => {},
    closeTransport: () => {},
    hudConfigStore: {
      flush: async () => {},
      getState: () => ({ persistenceError: null }),
    } as unknown as Parameters<typeof registerCompanionShutdown>[1]['hudConfigStore'],
    flushBroadcastConfiguration: () => {},
    recorder: { finalize: async () => {} } as unknown as Parameters<
      typeof registerCompanionShutdown
    >[1]['recorder'],
    readBusinessJournal: () => journal,
    closeSupport: async () => {},
    closeWebsiteOutput: () => {},
    unsubscribeMatchBinding: undefined,
    product: {
      instanceId,
      artifactSha256,
      gitSha: 'a'.repeat(40),
      controlToken: randomUUID(),
      stop: () => {},
    },
  });
  await app.close();
  assert.deepEqual(
    JSON.parse(await readFile(join(dataDir, `runtime-flush-${instanceId}.json`), 'utf8')),
    { instanceId, artifactSha256, pid: process.pid },
  );
});

test('migrates the old trash without losing map documents and keeps the selected match across rehearsal', async (t) => {
  const { directory } = await fixture(t);
  const tournament = join(directory, 'local-tournament.json');
  const options = {
    localTournamentPath: tournament,
    matchManifestPath: join(directory, 'lkg.json'),
    rehearsalFixturePath: fileURLToPath(
      new URL('../../../fixtures/epl-s24/rehearsal.generated.json', import.meta.url),
    ),
  };
  let app = buildApp(options);
  t.onTestFinished(() => app.close());
  const command = (path: string, payload?: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/operator/' + path,
      headers: { host, origin },
      ...(payload ? { payload } : {}),
    });
  const first = await command('local-match/create', { teamA: 'A', teamB: 'B', format: 'bo3' });
  assert.equal(first.statusCode, 200, first.body);
  const a = first.json().matchId;
  const state = JSON.parse(await readFile(tournament, 'utf8'));
  const eventId = state.events[0].eventId;
  const second = await command('local-match/create', {
    teamA: 'C',
    teamB: 'D',
    format: 'bo3',
    eventId,
  });
  assert.equal(second.statusCode, 200, second.body);
  const b = second.json().matchId;
  await app.close();

  const legacy = JSON.parse(await readFile(tournament, 'utf8'));
  const document = legacy.matches.find((match: { matchId: string }) => match.matchId === a);
  await writeFile(
    tournament,
    JSON.stringify({
      ...legacy,
      matches: legacy.matches.filter((match: { matchId: string }) => match.matchId !== a),
      events: [{ ...legacy.events[0], matchIds: [b] }],
      trashedMatches: [
        {
          document,
          deletedAt: new Date().toISOString(),
          scheduleIndex: 0,
          scheduleMatchIds: [a, b],
        },
      ],
      selectedMatchId: b,
      selectedAt: new Date().toISOString(),
    }),
  );
  app = buildApp(options);
  const view = () => app.inject('/local/v1/tournament').then((response) => response.json());
  const current = () => app.inject('/local/v1/match-document').then((response) => response.json());
  const migrated = await view();
  assert.deepEqual(migrated.archivedMatches, [{ ...document, archived: true }]);
  assert.equal(migrated.selectedMatchId, b);

  const restored = await command('local-match/restore', { matchId: a, confirmed: true });
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual((await view()).events[0].matchIds, [a, b]);
  assert.equal((await current()).document.matchId, b);

  assert.equal((await command('rivals-rehearsal/load')).statusCode, 200);
  assert.equal((await current()).source, 'fixture');
  const archive = await command('local-match/archive', {
    matchId: b,
    confirmed: true,
    releaseCurrent: true,
  });
  assert.equal(archive.statusCode, 409, archive.body);
  const rehearsing = (await app.inject('/local/v1/rivals-rehearsal')).json();
  const index = rehearsing.stages.findIndex(
    (stage: { scene: string }) => stage.scene === 'gameplay',
  );
  assert.ok(index >= 0);
  assert.equal((await command('rivals-rehearsal/stage', { index })).statusCode, 200);
  const gameData = async () =>
    (await app.inject('/local/v1/readiness'))
      .json<{ id: string; ready: boolean }[]>()
      .find((item) => item.id === 'game-data')?.ready;
  assert.equal(await gameData(), true);
  assert.equal((await command('rivals-rehearsal/stop')).statusCode, 200);
  assert.equal(await gameData(), false);
  assert.equal((await current()).document.matchId, b);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'match-selection.json'), 'utf8')), {
    origin: 'local',
    matchId: b,
  });
  await assert.rejects(readFile(options.matchManifestPath), { code: 'ENOENT' });
});

test('website refresh preserves the authored BP across restart until the online plan is confirmed', async (t) => {
  const { directory } = await fixture(t);
  const manifest = JSON.parse(
    await readFile(
      new URL('./fixtures/rivalhub/broadcast-manifest-v1.valid.json', import.meta.url),
      'utf8',
    ),
  );
  const matchId = manifest.match.matchId;
  const open = async () => {
    const lkg = new MatchManifestLkgStore({ filePath: join(directory, 'lkg.json') });
    const controller = new MatchContextController({
      lkgStore: lkg,
      selectionStore: new MatchSelectionStore(join(directory, 'selection.json')),
    });
    const tournament = new LocalTournamentStore(join(directory, 'tournament.json'));
    await tournament.load();
    controller.attachLocalStore(tournament);
    return { controller, lkg };
  };
  const source = (value: unknown) => ({ kind: 'online' as const, load: async () => value });
  const { controller, lkg } = await open();
  assert.equal((await controller.selectMatch(matchId, source(manifest))).ok, true);
  const local = structuredClone(controller.getActiveBinding()!.manifest);
  const unplayed = local.maps[2]!;
  const edited = {
    ...local,
    maps: [...local.maps.slice(0, 2), { ...unplayed, teamAStartSide: 'ct' }],
  };
  const saved = await controller.selectLocalMatch(edited, controller.getActiveRevision());
  assert.equal(saved.ok, true, JSON.stringify(saved));

  const refreshed = await controller.refreshOnlineMatch(
    source({ ...manifest, revision: 'remote-refresh' }),
    () => true,
  );
  assert.equal(refreshed.ok, true);
  assert.equal(controller.getActiveBinding()?.manifest.maps[2]?.teamAStartSide, 'ct');
  assert.equal(
    controller.getPendingOnlineCandidate()?.binding.manifest.maps[2]?.teamAStartSide,
    null,
  );
  const remoteCache = await lkg.read(matchId);
  assert.ok(remoteCache.ok);
  assert.equal(remoteCache.value.manifest.maps[2]?.teamAStartSide, null);

  const restarted = (await open()).controller;
  assert.equal((await restarted.restoreLatest())?.manifest.maps[2]?.teamAStartSide, 'ct');
});
