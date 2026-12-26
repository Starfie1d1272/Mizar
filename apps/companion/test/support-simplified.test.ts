import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { unzipSync } from 'fflate';
import { createDemoMutationGuard } from '../src/demo-test/mutation-guard.js';
import { createLocalWebOriginPolicy } from '../src/local-web/origin-policy.js';
import { PerformanceWindow } from '../src/infrastructure/logging/performance-window.js';
import { registerSupportRoutes } from '../src/support/routes.js';
import { projectObsCaptureDiagnostic } from '../src/obs/capture-diagnostic.js';
import { collectObsNativeEvidence, redactObsNativeText } from '../src/obs/native-evidence.js';
import { ProgramChatNativeInput } from '../src/program-chat/native-input.js';
import { SESSION_LIMITS, SessionJournal } from '../src/infrastructure/logging/session-journal.js';
import { registerOperationDiagnostics } from '../src/support/operation-diagnostics.js';
import { createSupportBundle } from '../src/support/support-bundle.js';

test('journal rotates within configured retention, cleans old metadata and redacts credentials', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-journal-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'session-retention.json'), '{}');
  await mkdir(join(root, 'host-pins'));
  for (let i = 0; i < SESSION_LIMITS.segments + 1; i++)
    await writeFile(join(root, `session-old-${i}.ndjson`), 'old\n');
  const journal = new SessionJournal(root);
  for (let i = 0; i < 30; i++)
    await journal.recordCommitted('test', { token: 'private-value', text: 'x'.repeat(190_000) });
  await journal.close();
  const names = await readdir(root);
  const files = names.filter((name) => name.startsWith('session-') && name.endsWith('.ndjson'));
  assert.equal(files.length, SESSION_LIMITS.segments);
  assert.equal(journal.health().rotatedSegments, 3);
  assert.ok(!names.includes('host-pins') && !names.includes('session-retention.json'));
  for (const name of files) {
    assert.ok((await stat(join(root, name))).size <= 5 * 1024 * 1024);
    assert.ok(!(await readFile(join(root, name), 'utf8')).includes('private-value'));
  }
});

test('steady native pulses never read control snapshots, while renewal transitions remain observable', async (t) => {
  const { logsDirectory } = await logsRoot(t, 'mizar-renewal-');
  const journal = new SessionJournal(logsDirectory);
  const entries: { stage: string; evidence: Record<string, unknown> }[] = [];
  journal.subscribe((line) => entries.push(JSON.parse(line)));
  const app = Fastify();
  t.onTestFinished(() => app.close());
  t.onTestFinished(() => journal.close());
  let readCount = 0;
  const flush = registerOperationDiagnostics(app, journal, () => {
    readCount++;
    return { production: null, program: null, runtime: null, hud: null, match: null };
  });
  let state = 'active';
  app.post('/operator/runtime/observer', (_request, reply) =>
    state === 'failed'
      ? reply.code(409).send({ error: 'observer_unavailable' })
      : { ok: true, enabled: true, active: state === 'active', timestamp: performance.now() },
  );
  const pulse = () =>
    app.inject({
      method: 'POST',
      url: '/operator/runtime/observer',
      payload: { action: 'pulse' },
    });
  for (const next of ['active', 'active', 'failed', 'failed', 'inactive', 'inactive']) {
    state = next;
    await pulse();
  }
  flush();
  await journal.flush();
  assert.equal(readCount, 0);
  assert.deepEqual(
    entries.map(({ stage }) => stage),
    [
      'session_start',
      'runtime_renewal_changed',
      'runtime_renewal_failed',
      'runtime_renewal_failed',
      'runtime_renewal_recovered',
      'runtime_renewal_changed',
    ],
  );
  assert.equal(entries[3]?.evidence.totalOccurrences, 2);
});

test('diagnostic snapshot failures preserve the control handler and its response', async (t) => {
  const { logsDirectory } = await logsRoot(t, 'mizar-control-diagnostic-');
  const journal = new SessionJournal(logsDirectory);
  const entries: { stage: string; evidence: Record<string, unknown> }[] = [];
  journal.subscribe((line) => entries.push(JSON.parse(line)));
  const app = Fastify();
  t.onTestFinished(() => app.close());
  t.onTestFinished(() => journal.close());
  registerOperationDiagnostics(app, journal, () => {
    throw new Error('snapshot unavailable');
  });
  app.post('/operator/control-test', (_request, reply) => reply.code(202).send({ applied: true }));

  const response = await app.inject({ method: 'POST', url: '/operator/control-test' });
  assert.equal(response.statusCode, 202);
  assert.deepEqual(response.json(), { applied: true });
  await journal.flush();
  const failure = { error: 'control_snapshot_unavailable' };
  assert.deepEqual(
    entries.find(({ stage }) => stage === 'operation_received')?.evidence.before,
    failure,
  );
  assert.deepEqual(
    entries.find(({ stage }) => stage === 'operation_result')?.evidence.after,
    failure,
  );
});

test('local export keeps more than 12 MiB of source logs and reports the retained three-hour window', async (t) => {
  const { logsDirectory } = await logsRoot(t, 'mizar-local-retention-');
  const lastAt = Date.now();
  const firstAt = lastAt - 3 * 60 * 60 * 1000;
  const observed = [firstAt, firstAt + 3_600_000, firstAt + 7_200_000, lastAt];
  const rawPadding = 'x'.repeat(18 * 1024);
  for (const [index, timestamp] of observed.entries()) {
    const row = JSON.stringify({
      time: new Date(timestamp).toISOString(),
      evidence: rawPadding,
      journalRetention: { rotatedSegments: index, writeFailures: 1, dropped: 2 },
    });
    const path = join(logsDirectory, `session-test-${index}.ndjson`);
    await writeFile(path, (row + '\n').repeat(192));
    await utimes(path, timestamp / 1000, timestamp / 1000);
  }
  await writeFile(
    join(logsDirectory, 'companion.log'),
    JSON.stringify({ time: firstAt + 90_000, msg: 'companion ready' }) + '\n',
  );
  const generated = await createSupportBundle({ logsDirectory, local: true });
  const zip = unzipSync(await readFile(generated.path));
  const manifest = JSON.parse(Buffer.from(zip['manifest.json']!).toString('utf8'));
  const source = manifest.sources.companion;
  assert.ok(source.bytes > 12 * 1024 * 1024);
  assert.equal(source.files, observed.length + 1);
  assert.equal(source.truncated, false);
  assert.deepEqual(source.coverage, {
    firstAt: new Date(firstAt).toISOString(),
    lastAt: new Date(lastAt).toISOString(),
  });
  assert.equal(
    source.filesCoverage.find(({ path }: { path: string }) => path === 'logs/session-test-3.ndjson')
      .journalRetention.rotatedSegments,
    3,
  );
  assert.deepEqual(
    source.filesCoverage.find(({ path }: { path: string }) => path === 'logs/companion.log')
      .coverage,
    {
      firstAt: new Date(firstAt + 90_000).toISOString(),
      lastAt: new Date(firstAt + 90_000).toISOString(),
    },
  );
  assert.ok(zip['logs/session-test-0.ndjson']);
});

test('support bundle is bounded and contains snapshot and storage summary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-bundle-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const logsDirectory = join(root, 'logs');
  await mkdir(logsDirectory);
  await writeFile(
    join(logsDirectory, 'session-test.ndjson'),
    JSON.stringify({ time: new Date().toISOString(), token: 'private-value' }) + '\n',
  );
  const result = await createSupportBundle({
    logsDirectory,
    snapshot: () => ({ appVersion: '1' }),
  });
  const bytes = await readFile(result.path);
  assert.ok(bytes.length <= 10 * 1024 * 1024);
  const zip = unzipSync(bytes);
  assert.ok(zip['snapshot.json'] && zip['storage-summary.txt']);
  assert.ok(!Buffer.from(zip['logs/session-test.ndjson']!).toString().includes('private-value'));
});
const sample = (n: number) => ({
  time: new Date(1_700_000_000_000 + n * 250).toISOString(),
  monotonicMs: n * 250,
  sequence: n,
  evidence: { n },
});

async function logsRoot(t: { onTestFinished: (fn: () => Promise<void>) => void }, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const logsDirectory = join(root, 'logs');
  await mkdir(logsDirectory);
  return { root, logsDirectory };
}

test('performance anomaly persists 30s before and 10s after, merges triggers and bounds the directory', async (t) => {
  const { logsDirectory } = await logsRoot(t, 'mizar-incident-');
  const journal = new SessionJournal(logsDirectory);
  t.onTestFinished(() => journal.close());
  let now = 0;
  const window = new PerformanceWindow(journal, () => now, logsDirectory);
  let n = 0;
  const advance = (until: number) => {
    for (; n * 250 <= until; n++) {
      now = n * 250;
      window.sample(sample(n));
    }
  };
  advance(40_000);
  window.trigger('first', { id: 1 });
  advance(48_000);
  window.trigger('second', { id: 2 });
  advance(60_000);
  await window.flush();
  const directory = join(logsDirectory, 'incidents');
  const names = (await readdir(directory)).filter((name) => /^incident-.*\.json\.gz$/.test(name));
  assert.equal(names.length, 1);
  const incident = JSON.parse(
    gunzipSync(await readFile(join(directory, names[0]!))).toString(),
  ) as {
    reasons: { reason: string }[];
    preSamples: { monotonicMs: number }[];
    postSamples: { monotonicMs: number }[];
  };
  assert.deepEqual(
    incident.reasons.map(({ reason }) => reason),
    ['first', 'second'],
  );
  assert.ok(incident.preSamples.length >= 110 && incident.preSamples.length <= 121);
  assert.ok(incident.preSamples[0]!.monotonicMs >= 10_000);
  // The second trigger at 48s extends the first 10s window to 58s, capped at 70s.
  assert.ok(incident.postSamples.at(-1)!.monotonicMs >= 58_000);
  assert.ok(incident.postSamples.at(-1)!.monotonicMs <= 59_000);

  const bundle = await createSupportBundle({ logsDirectory });
  assert.ok(unzipSync(await readFile(bundle.path))['incidents/' + names[0]]);

  // Eviction: three 6 MiB files plus a new incident exceed 16 MiB; the oldest goes first.
  for (const [index, name] of [
    'incident-a.json.gz',
    'incident-b.json.gz',
    'incident-c.json.gz',
  ].entries()) {
    await writeFile(join(directory, name), Buffer.alloc(6 * 1024 * 1024));
    await utimes(join(directory, name), 1_000 + index, 1_000 + index);
  }
  await utimes(join(directory, names[0]!), 5_000, 5_000);
  now = 100_000;
  window.trigger('third');
  await window.flush();
  const after = await readdir(directory);
  assert.ok(!after.includes('incident-a.json.gz'));
  assert.ok(after.includes('incident-b.json.gz'));
  let total = 0;
  for (const name of after) total += (await stat(join(directory, name))).size;
  assert.ok(total <= 16 * 1024 * 1024);
  await window.close();
});

test('support bundle isolates unreadable files and includes manifest, state and redacted evidence', async (t) => {
  const { root, logsDirectory } = await logsRoot(t, 'mizar-bundle-full-');
  const secrets = [
    'obs-pass-1',
    'streamkey-abc9',
    'cookie-secret-3',
    'bearer-secret-4',
    'gsi-token-5',
    'plain-bearer-6',
    'plain-cookie-7',
    'plain-streamkey-8',
  ];
  const time = new Date().toISOString();
  const line = JSON.stringify({
    time,
    password: secrets[0],
    rtmp: 'rtmp://live.example.test/app/' + secrets[1],
    headers: { cookie: 'sid=' + secrets[2], authorization: 'Bearer ' + secrets[3] },
    gsi: { auth: { token: secrets[4] } },
  });
  const plain =
    'Authorization: Bearer ' +
    secrets[5] +
    '\nCookie: sid=' +
    secrets[6] +
    '\nstream rtmp://live.example.test/app/' +
    secrets[7] +
    '\n';
  const uuid = '3f2b8c1e-0d4a-4b6e-8a1c-9d7e5f402b13';
  await writeFile(join(logsDirectory, 'session-a.ndjson'), line + '\n');
  await writeFile(join(logsDirectory, 'companion.log'), plain);
  await writeFile(join(logsDirectory, 'companion.log.1'), plain);
  await writeFile(join(logsDirectory, 'desktop-' + uuid + '.ndjson'), line + '\n');
  await writeFile(join(logsDirectory, 'supervisor.ndjson'), line + '\n');
  await writeFile(join(logsDirectory, 'session-denied.ndjson'), line + '\n');
  await chmod(join(logsDirectory, 'session-denied.ndjson'), 0);
  await mkdir(join(root, 'data', 'observer', uuid), { recursive: true });
  await mkdir(join(root, 'data', 'observer', 'ok-attempt'), { recursive: true });
  await writeFile(
    join(root, 'data', 'observer', uuid, 'report.json'),
    JSON.stringify({ outcome: 'failed', reason: 'Bearer ' + secrets[3], password: secrets[0] }),
  );
  await writeFile(
    join(root, 'data', 'observer', 'ok-attempt', 'report.json'),
    JSON.stringify({ outcome: 'closed' }),
  );
  await writeFile(join(root, 'data', 'frame-rate-live.json'), JSON.stringify({ fps: 144 }));
  const result = await createSupportBundle({
    logsDirectory,
    flush: () => Promise.reject(new Error('flush down')),
    snapshot: () => ({ obsPassword: secrets[0], cookie: secrets[2], token: secrets[4] }),
    journalHealth: () => ({ dropped: 0 }),
    appVersion: '9.9.9',
  });
  const zip = unzipSync(await readFile(result.path));
  const text = (name: string) => Buffer.from(zip[name]!).toString();
  const manifest = JSON.parse(text('manifest.json')) as {
    schema: string;
    windowDays: number;
    appVersion: string;
    sources: Record<string, { files: number; status: string }>;
    journalHealth: unknown;
    warnings: string[];
  };
  assert.equal(manifest.schema, 'mizar-support-bundle/4');
  assert.equal(manifest.windowDays, 3);
  assert.equal(manifest.appVersion, '9.9.9');
  assert.deepEqual(manifest.journalHealth, { dropped: 0 });
  assert.ok(manifest.warnings.some((warning) => warning.startsWith('flush_failed')));
  assert.equal(manifest.sources.companion!.files >= 3, true);
  assert.equal(manifest.sources.desktop!.files, 2);
  assert.equal(manifest.sources.observer!.files, 2);
  assert.ok(zip['logs/desktop-' + uuid + '.ndjson'] && zip['logs/supervisor.ndjson']);
  assert.ok(zip['logs/companion.log.1']);
  assert.ok(zip['observer/' + uuid + '/report.json'] && zip['observer/ok-attempt/report.json']);
  assert.equal(
    (JSON.parse(text('snapshot.json')) as { frameRateLive: { value: { fps: number } } })
      .frameRateLive.value.fps,
    144,
  );
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    assert.ok(!zip['logs/session-denied.ndjson']);
    assert.ok(manifest.warnings.some((warning) => warning.includes('session-denied.ndjson')));
  }
  const everything = Object.values(zip)
    .map((bytes) => Buffer.from(bytes).toString())
    .join('\n');
  for (const secret of secrets) assert.ok(!everything.includes(secret), secret);
  await chmod(join(logsDirectory, 'session-denied.ndjson'), 0o600);
});

test('demo trial still allows feedback and local bundle; same-origin browser download works', async (t) => {
  const { logsDirectory } = await logsRoot(t, 'mizar-routes-');
  const app = Fastify();
  t.onTestFinished(() => app.close());
  createDemoMutationGuard().register(app, { get: () => ({ active: true }) } as never, () => true);
  app.post('/operator/other', async () => ({ ok: true }));
  registerSupportRoutes(app, {
    originPolicy: createLocalWebOriginPolicy(),
    logsDirectory,
    endpoint: 'https://diagnostics.example.test',
    fetch: (async () =>
      Response.json({ ok: true, reportId: 'MZ-ABC123' })) as unknown as typeof fetch,
    appVersion: '1',
    snapshot: () => ({}),
    flush: async () => undefined,
  });
  const origin = { origin: 'http://127.0.0.1:5173', 'content-type': 'application/json' };
  assert.equal(
    (await app.inject({ method: 'POST', url: '/operator/other', headers: origin, payload: '{}' }))
      .statusCode,
    409,
  );
  const saved = await app.inject({
    method: 'POST',
    url: '/operator/support-bundle',
    headers: origin,
    payload: '{}',
  });
  assert.equal(saved.statusCode, 200);
  const url =
    '/operator/support-bundle/' + saved.json<{ exportId: string }>().exportId + '/download';
  const same = await app.inject({
    method: 'GET',
    url,
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(same.statusCode, 200);
  assert.equal(same.headers['content-type'], 'application/zip');
  assert.equal(
    (await app.inject({ method: 'GET', url, headers: { 'sec-fetch-site': 'cross-site' } }))
      .statusCode,
    403,
  );
  const feedback = await app.inject({
    method: 'POST',
    url: '/operator/feedback',
    headers: origin,
    payload: JSON.stringify({ description: 'x', contact: '', hasBundle: true }),
  });
  assert.equal(feedback.statusCode, 200);
});
test('incident pre-window is durable immediately, redacted, and writes are dropped when the directory cannot shrink', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-incident-early-'));
  const logsDirectory = join(root, 'logs');
  const journal = new SessionJournal(logsDirectory);
  t.onTestFinished(async () => {
    await journal.close();
    await rm(root, { recursive: true, force: true });
  });
  let now = 0;
  const window = new PerformanceWindow(journal, () => now, logsDirectory);
  for (let n = 0; n < 8; n++) {
    now = n * 250;
    window.sample({
      ...sample(n),
      evidence: {
        token: 'incident-token-1',
        note: 'Bearer incident-bearer-2',
        kind: 'program_all_chat',
        body: 'chat-body-3',
      },
    });
  }
  window.trigger('early');
  const directory = join(logsDirectory, 'incidents');
  let name: string | undefined;
  for (let i = 0; i < 100 && !name; i++) {
    name = (await readdir(directory).catch(() => [])).find((entry) => entry.endsWith('.json.gz'));
    if (!name) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(name, 'pre-window must be written before the post window ends');
  const early = JSON.parse(gunzipSync(await readFile(join(directory, name!))).toString());
  assert.equal(early.postIncomplete, true);
  assert.equal(early.preSamples.length, 8);
  // Completing the window overwrites the same file.
  for (let n = 8; n <= 50; n++) {
    now = n * 250;
    window.sample(sample(n));
  }
  await window.flush();
  assert.deepEqual(await readdir(directory), [name]);
  const done = JSON.parse(gunzipSync(await readFile(join(directory, name!))).toString());
  assert.equal(done.postIncomplete, false);
  assert.ok(done.postSamples.length > 30);
  const bundle = await createSupportBundle({ logsDirectory });
  const embedded = gunzipSync(
    unzipSync(await readFile(bundle.path))['incidents/' + name]!,
  ).toString();
  for (const secret of ['incident-token-1', 'incident-bearer-2', 'chat-body-3'])
    assert.ok(!embedded.includes(secret), secret);

  // Reasons are bounded; extra reasons are only counted.
  now = 20_000;
  for (let i = 0; i < 40; i++) window.trigger('burst-' + i);
  await window.flush();
  const burstName = (await readdir(directory)).find((entry) => entry !== name)!;
  const burst = JSON.parse(gunzipSync(await readFile(join(directory, burstName))).toString());
  assert.equal(burst.reasons.length, 32);
  assert.equal(burst.omittedReasons, 8);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    for (const old of await readdir(directory))
      await writeFile(join(directory, old), Buffer.alloc(9 * 1024 * 1024));
    await chmod(directory, 0o500);
    try {
      const before = window.health().droppedWrites;
      now = 40_000;
      window.trigger('blocked');
      await window.flush();
      assert.ok(window.health().droppedWrites > before);
      assert.equal(window.health().writeError, null);
    } finally {
      await chmod(directory, 0o700);
    }
  }
  await window.close();
});

test('evidence export never blocks starting a trial and manifest matches a trimmed ZIP', async (t) => {
  const guard = createDemoMutationGuard();
  const app = Fastify();
  t.onTestFinished(() => app.close());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  guard.register(app, { get: () => ({ active: false }) } as never, () => false);
  app.post('/operator/feedback', async () => (await gate, { ok: true }));
  app.post('/operator/support-bundle', async () => (await gate, { ok: true }));
  const pending = ['/operator/feedback', '/operator/support-bundle'].map((url) =>
    app.inject({ method: 'POST', url, payload: {} }),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(guard.canBegin(), true);
  release();
  assert.deepEqual(
    (await Promise.all(pending)).map((response) => response.statusCode),
    [200, 200],
  );

  const { logsDirectory } = await logsRoot(t, 'mizar-trim-');
  const sizes = new Map<string, number>();
  for (const [index, name] of [
    'session-a.ndjson',
    'session-b.ndjson',
    'session-c.ndjson',
  ].entries()) {
    let text = '';
    for (let i = 0; i < 800; i++) text += 'x' + randomBytes(48).toString('hex') + '\n';
    await writeFile(join(logsDirectory, name), text);
    await utimes(join(logsDirectory, name), 1_900_000_000 + index, 1_900_000_000 + index);
    sizes.set('logs/' + name, Buffer.byteLength(text));
  }
  const result = await createSupportBundle({ logsDirectory, maxZipBytes: 70 * 1024 });
  const zip = unzipSync(await readFile(result.path));
  const kept = Object.keys(zip).filter((name) => name.startsWith('logs/'));
  assert.ok(kept.length >= 1 && kept.length < 3);
  const manifest = JSON.parse(Buffer.from(zip['manifest.json']!).toString()) as {
    sources: Record<string, { files: number; bytes: number }>;
    warnings: string[];
  };
  assert.equal(manifest.sources.companion!.files, kept.length);
  assert.equal(
    manifest.sources.companion!.bytes,
    kept.reduce((sum, name) => sum + sizes.get(name)!, 0),
  );
  assert.ok(manifest.warnings.includes('trimmed_for_size'));
});

test('a snapshot failure is isolated and large frame-rate identifiers keep precision', async (t) => {
  const { root, logsDirectory } = await logsRoot(t, 'mizar-snapshot-');
  await mkdir(join(root, 'data'));
  await writeFile(
    join(root, 'data', 'frame-rate-live.json'),
    '{"created":18446744073709551615,"pid":7}',
  );
  const result = await createSupportBundle({
    logsDirectory,
    snapshot: () => Promise.reject(new Error('snapshot down Bearer snap-secret-9')),
  });
  const zip = unzipSync(await readFile(result.path));
  const snapshot = JSON.parse(Buffer.from(zip['snapshot.json']!).toString()) as {
    runtime: unknown;
    frameRateLive: { value: { created: string } };
  };
  assert.deepEqual(snapshot.runtime, { collectionStatus: 'failed' });
  assert.equal(snapshot.frameRateLive.value.created, '18446744073709551615');
  const manifest = Buffer.from(zip['manifest.json']!).toString();
  assert.match(manifest, /snapshot_failed/);
  assert.ok(!manifest.includes('snap-secret-9'));
});

test('Host-shaped desktop logs are consumed by ProgramChatNativeInput', async (t) => {
  const { logsDirectory } = await logsRoot(t, 'mizar-native-');
  const journalDirectory = await mkdtemp(join(tmpdir(), 'mizar-native-journal-'));
  t.onTestFinished(() => rm(journalDirectory, { recursive: true, force: true }));
  const journal = new SessionJournal(journalDirectory);
  t.onTestFinished(() => journal.close());
  const uuid = '3f2b8c1e-0d4a-4b6e-8a1c-9d7e5f402b13';
  const time = new Date().toISOString();
  // Mirrors DesktopLog::write_event: identity, schemaVersion 1 and time.
  const entry = {
    schemaVersion: 1,
    startupSessionId: uuid,
    appVersion: '1',
    os: 'windows',
    pid: 1,
    schema: 'mizar-diagnostic-event/2',
    producerKind: 'host',
    producerRunId: uuid,
    sequence: 1,
    eventId: uuid + ':1',
    kind: 'program_all_chat',
    stage: 'program_all_chat',
    result: 'success',
    time,
    observedAt: time,
    recordedAt: time,
    monotonicMs: 1,
    evidence: { text: 'hello' },
  };
  await writeFile(join(logsDirectory, 'desktop-' + uuid + '.ndjson'), JSON.stringify(entry) + '\n');
  const records: unknown[] = [];
  const input = new ProgramChatNativeInput(logsDirectory, journal, (record) =>
    records.push(record),
  );
  await input.poll();
  assert.equal(records.length, 1);
  assert.equal(input.health().invalidRecords, 0);
  await input.close();
});
function obsLogTimestamp(date: Date) {
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((field) => String(field).padStart(2, '0'))
    .join(':');
}

function obsLogName(date: Date) {
  const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((field) => String(field).padStart(2, '0'))
    .join('-');
  return day + ' ' + obsLogTimestamp(date).replaceAll(':', '-') + '.txt';
}

test('OBS capture diagnostic uses recent failures from the running portable OBS session', async (t) => {
  const { root } = await logsRoot(t, 'mizar-obs-capture-');
  const install = join(root, 'portable');
  const logs = join(install, 'config', 'obs-studio', 'logs');
  await mkdir(logs, { recursive: true });
  await writeFile(join(install, 'obs_portable_mode.txt'), '');
  const now = Date.now();
  const started = new Date(now - 2000);
  const stamp = obsLogTimestamp(started);
  const filename = join(logs, obsLogName(started));
  const collect = () =>
    collectObsNativeEvidence({
      platform: 'win32',
      appData: root,
      now: () => now,
      readProcesses: async () => [
        {
          role: 'obs',
          pid: 23,
          startedAt: started.toISOString(),
          elevated: false,
          elevationError: null,
          allowThirdParty: null,
          portable: false,
          executablePath: join(install, 'bin', '64bit', 'obs64.exe'),
        },
      ],
    });

  await writeFile(
    filename,
    [
      stamp + ".000: [game-capture: '游戏画面'] hook_direct: could not open process: cs2.exe (5)",
      stamp + ".001: [game-capture: '其他游戏'] d3d11 shared texture capture successful",
      stamp + '.002: D3D11 GPU priority setup failed (not admin?)',
      stamp + ".003: [game-capture: '游戏画面'] hook not loaded yet, retrying..",
      '',
    ].join('\n'),
  );
  const evidence = await collect();
  assert.equal(evidence.roots.at(-1)?.location, 'portable_process');
  assert.equal('executablePath' in evidence.processes[0]!, false);
  assert.deepEqual(projectObsCaptureDiagnostic(evidence, now), {
    state: 'needs_attention',
    reason: 'hook_pending',
    code: null,
    owner: 'unknown',
    lastFailure: { reason: 'access_denied', code: 5 },
  });
  assert.equal(projectObsCaptureDiagnostic(evidence, now, now).state, 'unknown');

  await writeFile(
    filename,
    stamp + ".000: [window-capture: '游戏画面'] [WGC] Failed to get window\n",
  );
  assert.equal(
    (await collect()).roots.at(-1)?.logs[0]?.latestCaptureEvent?.category,
    'window_capture',
  );

  await writeFile(filename, stamp + '.000: Device Removed Reason: 887A0005\n');
  const renderer = await collect();
  assert.equal(renderer.roots.at(-1)?.logs[0]?.latestCaptureEvent?.category, 'renderer');
  assert.equal(projectObsCaptureDiagnostic(renderer, now).code, 0x887a0005);

  await writeFile(
    filename,
    stamp + ".000: [game-capture: '游戏画面'] d3d11 shared texture capture successful\n",
  );
  assert.equal(projectObsCaptureDiagnostic(await collect(), now).state, 'reported_success');
});

test('support ZIP retains the full OBS log and redacts credentials from OBS configuration', async (t) => {
  const { root, logsDirectory } = await logsRoot(t, 'mizar-obs-export-');
  const obs = join(root, 'obs-studio');
  const profile = join(obs, 'basic', 'profiles', 'Production');
  const websocket = join(obs, 'plugin_config', 'obs-websocket');
  const logs = join(obs, 'logs');
  await mkdir(profile, { recursive: true });
  await mkdir(websocket, { recursive: true });
  await mkdir(logs, { recursive: true });
  await writeFile(join(obs, 'user.ini'), '[Basic]\r\nProfileDir=Production\r\n');
  const streamKey = "unique'stream'value";
  const wsPassword = 'websocket-value-4139';
  await writeFile(join(profile, 'service.json'), JSON.stringify({ settings: { key: streamKey } }));
  await writeFile(join(websocket, 'config.json'), JSON.stringify({ server_password: wsPassword }));
  const longLine = 'payload ' + 'p'.repeat(6000) + ' end-of-long-line';
  const log = [
    "11:12:00.000: [game-capture: '游戏画面'] attempting to hook process: cs2.exe",
    longLine,
    ...Array.from({ length: 800 }, (_, i) => 'info ' + i + ' ' + 'y'.repeat(800)),
    '11:13:00.000: value ' + streamKey,
    '11:13:01.000: value ' + wsPassword,
    '11:13:02.000: end-of-file',
    '',
  ].join('\n');
  assert.ok(Buffer.byteLength(log) > 512 * 1024);
  await writeFile(join(logs, obsLogName(new Date())), log);

  const result = await createSupportBundle({
    logsDirectory,
    collectObsEvidence: (options) =>
      collectObsNativeEvidence({
        ...options,
        platform: 'win32',
        appData: root,
        readProcesses: async () => [],
      }),
  });
  const zip = unzipSync(await readFile(result.path));
  const exported = Buffer.from(zip['obs/root-0-0.log']!).toString();
  const expected = log
    .replaceAll(streamKey, '[redacted]')
    .replaceAll(wsPassword, '[redacted]')
    .split('\n')
    .map((line) => redactObsNativeText(line, Infinity))
    .join('\n');
  assert.equal(exported, expected);
  assert.ok(exported.includes(longLine));
  assert.ok(exported.includes('info 399 '));
  assert.ok(exported.endsWith('11:13:02.000: end-of-file\n'));
  const bundleText = Object.values(zip)
    .map((bytes) => Buffer.from(bytes).toString())
    .join('\n');
  assert.ok(!bundleText.includes(streamKey) && !bundleText.includes(wsPassword));
  assert.ok(!bundleText.includes('unique[quoted value]value'));
  assert.equal(redactObsNativeText(longLine).length, 320);
});
