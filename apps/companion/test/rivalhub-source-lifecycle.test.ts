import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import { parseLiveSnapshotV1 } from '@mizar/protocol/output';
import { RivalHubConnection } from '../src/rivalhub/rivalhub-connection.js';
import { RivalHubReadClient } from '../src/rivalhub/rivalhub-read-client.js';

import Fastify from 'fastify';
import { registerRivalHubConnectionRoutes } from '../src/rivalhub/rivalhub-routes.js';

test('manifest refresh bounds automatic retries, allows explicit recovery, and honors Retry-After', async () => {
  const fixture = async (name: string) =>
    JSON.parse(await readFile(new URL(`./fixtures/rivalhub/${name}`, import.meta.url), 'utf8'));
  const manifest = await fixture('broadcast-manifest-v1.valid.json');
  const schedule = await fixture('broadcast-schedule-window-v1.valid.json');
  const installation = {
    baseUrl: 'https://example.com',
    credential: 'test-credential',
    installationId: 'installation-a',
    competitionId: 'competition-m2',
    displayName: 'test',
  };
  let now = 0;
  let requests = 0;
  let scheduleRequests = 0;
  let status = 503;
  const diagnostics: string[] = [];
  const client = new RivalHubReadClient(
    'unused',
    async () => {
      requests++;
      if (status === 200) return Response.json(manifest);
      return new Response(null, { status, headers: { 'Retry-After': '120' } });
    },
    () => installation,
    async () => {
      scheduleRequests++;
      return Response.json(schedule);
    },
    (response) => response.json(),
    () => now,
    async () => {},
    (stage) => diagnostics.push(stage),
  );
  const matchId = manifest.match.matchId;
  const explicit = client.matchSource(matchId, true);
  await assert.rejects(explicit.load(), /503/);
  for (; now < 10000; now += 1000) {
    assert.equal(client.automaticManifestDeferred(matchId), true);
    await assert.rejects(client.matchSource(matchId, false).load(), /503/);
  }
  assert.equal(requests, 1);
  assert.deepEqual(diagnostics, ['manifest_refresh_failed']);
  assert.equal(client.automaticManifestDeferred(matchId), false);
  status = 200;
  const [a, b] = await Promise.all([explicit.load(), explicit.load()]);
  assert.equal(requests, 2);
  assert.deepEqual(a, b);
  assert.equal(diagnostics.at(-1), 'manifest_refresh_recovered');
  status = 429;
  await assert.rejects(explicit.load(), /429/);
  await assert.rejects(explicit.load(), (error: { status?: number }) => error.status === 429);
  assert.equal(requests, 3);
  assert.equal(client.automaticManifestDeferred(matchId), true);
  await Promise.all([
    client.schedule(schedule.from, schedule.to),
    client.schedule(schedule.from, schedule.to),
    client.schedule('2026-09-16T07:00:00.000Z', schedule.to),
  ]);
  assert.equal(scheduleRequests, 2);
});

async function setup(t: TestContext, fetcher: typeof fetch) {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-lease-'));
  const path = join(dir, 'connection.json');
  const snapshot = parseLiveSnapshotV1(
    JSON.parse(
      await readFile(
        new URL('../../../packages/protocol/test/fixtures/live-snapshot-v1.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  snapshot.cursor.liveSessionId = 'live-a';
  await writeFile(
    path,
    JSON.stringify({
      baseUrl: 'https://example.com',
      credential: 'fixture-key',
      installationId: 'installation-a',
      competitionId: snapshot.competitionId,
      displayName: 'test',
    }),
  );
  const connection = new RivalHubConnection(path, fetcher);
  t.onTestFinished(async () => {
    await connection.shutdownSource();
    await rm(dir, { recursive: true, force: true });
  });
  await connection.load();
  return { connection, snapshot, dir };
}

test('background maintenance records blocked sync without opening its status page', async (t) => {
  const h = await setup(t, async () => new Response(null, { status: 404 }));
  const logs: { msg?: string; diagnostic?: { snapshotAvailable: boolean } }[] = [];
  const app = Fastify({
    logger: { stream: { write: (line: string) => logs.push(JSON.parse(line)) } },
  });
  t.onTestFinished(() => app.close());
  vi.useFakeTimers({ toFake: ['setInterval'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  let snapshot: typeof h.snapshot | null = null;
  registerRivalHubConnectionRoutes(app, {
    connection: h.connection,
    controller: null,
    currentSnapshot: () => snapshot,
    originPolicy: { mode: 'loopback', bindHost: '127.0.0.1', allowedOrigins: [] },
  });
  await app.ready();
  const evidence = () =>
    logs.filter((entry) => entry.msg === 'Website sync prerequisites and health changed');
  vi.advanceTimersByTime(10_000);
  assert.equal(evidence().length, 1);
  assert.equal(evidence()[0]?.diagnostic?.snapshotAvailable, false);
  vi.advanceTimersByTime(10_000);
  assert.equal(evidence().length, 1, 'unchanged background state must not flood the journal');
  snapshot = h.snapshot;
  vi.advanceTimersByTime(10_000);
  assert.equal(evidence().length, 2);
  assert.equal(evidence()[1]?.diagnostic?.snapshotAvailable, true);
  await app.inject({ method: 'GET', url: '/local/v1/rivalhub-connection' });
  assert.equal(evidence().length, 2, 'UI reads share the same evidence deduplication');
});

test('retries a lost claim with the same UUID and renews and releases only the returned revision', async (t) => {
  const requests: {
    operation: string;
    authority: string | null;
    input: Record<string, unknown>;
  }[] = [];
  const h = await setup(t, async (url, init) => {
    const operation = new URL(String(url)).pathname.split('/').at(-1)!;
    requests.push({
      operation,
      authority: new Headers(init?.headers).get('x-rivalhub-authority'),
      input: JSON.parse(String(init?.body)),
    });
    if (requests.length === 1) throw new Error('lost response');
    if (operation === 'claim') return Response.json({ claimed: true, authorityRevision: 7 });
    return new Response(null, { status: 204 });
  });
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  await assert.rejects(h.connection.claim(h.snapshot, 'rev', false));
  assert.equal(h.connection.reliableExactSource(), undefined);
  await h.connection.claim(h.snapshot, 'rev', false);
  assert.match(String(requests[0]?.input.claimRequestId), /^[0-9a-f-]{36}$/);
  assert.equal(requests[0]?.input.lease, true);
  assert.deepEqual(requests[1]?.input, requests[0]?.input);
  assert.equal(h.connection.reliableExactSource()?.authorityRevision, 7);

  vi.advanceTimersByTime(14_999);
  assert.equal(requests.length, 2);
  vi.advanceTimersByTime(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await h.connection.release();
  await h.connection.release();
  vi.advanceTimersByTime(60_000);
  const identity = {
    matchId: h.snapshot.matchId,
    producerInstanceId: h.snapshot.cursor.producerInstanceId,
    liveSessionId: h.snapshot.cursor.liveSessionId,
  };
  assert.deepEqual(requests.slice(2), [
    { operation: 'renew', authority: '7', input: identity },
    { operation: 'release', authority: '7', input: identity },
  ]);
  assert.equal(h.connection.reliableExactSource(), undefined);
});

test('renewal rejection removes live authority while preserving the exact late result identity', async (t) => {
  const h = await setup(t, async (url) => {
    if (String(url).endsWith('/claim'))
      return Response.json({ claimed: true, authorityRevision: 12 });
    return new Response(null, { status: 403 });
  });
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  await h.connection.claim(h.snapshot, 'rev', true);
  vi.advanceTimersByTime(15_000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(h.connection.view().activeSourceMatchId, null);
  assert.equal(h.connection.reliableExactSource(), undefined);
  assert.equal(h.connection.reliableExactSource(true)?.authorityRevision, 12);
});

test('a late claim after a binding switch only releases the original source', async (t) => {
  let finish!: () => void;
  let started!: () => void;
  const response = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const claimStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const releases: unknown[] = [];
  const h = await setup(t, async (url, init) => {
    if (String(url).endsWith('/claim')) {
      started();
      await response;
      return Response.json({ claimed: true, authorityRevision: 3 });
    }
    releases.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  });
  const pending = h.connection.claim(h.snapshot, 'rev', false);
  await claimStarted;
  h.connection.bindingChanged('new-match');
  finish();
  await assert.rejects(pending, /比赛已变化/);
  assert.deepEqual(releases, [
    {
      matchId: h.snapshot.matchId,
      producerInstanceId: h.snapshot.cursor.producerInstanceId,
      liveSessionId: h.snapshot.cursor.liveSessionId,
    },
  ]);
  assert.equal(h.connection.view().activeSourceMatchId, null);
});

test('upgrade discards retired source files and preserves the reliable queue', async (t) => {
  const h = await setup(t, async () => new Response(null, { status: 204 }));
  const path = join(h.dir, 'rivalhub-source-state.json');
  const revoked = path + '.revoked';
  const outbox = join(h.dir, 'reliable-outbox.json');
  await mkdir(revoked);
  await Promise.all([
    writeFile(path, '{}'),
    writeFile(path + '.owner.sqlite', 'retired'),
    writeFile(join(revoked, 'legacy.json'), '{}'),
    writeFile(outbox, 'queue'),
  ]);
  await h.connection.load();
  await assert.rejects(access(path), { code: 'ENOENT' });
  await assert.rejects(access(path + '.owner.sqlite'), { code: 'ENOENT' });
  await assert.rejects(access(revoked), { code: 'ENOENT' });
  assert.equal(await readFile(outbox, 'utf8'), 'queue');
});
