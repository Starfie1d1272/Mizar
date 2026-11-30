import assert from 'node:assert/strict';
import { test } from 'node:test';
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
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { unzipSync } from 'fflate';
import { createDemoMutationGuard } from '../src/demo-test/mutation-guard.js';
import { createLocalWebOriginPolicy } from '../src/local-web/origin-policy.js';
import { PerformanceWindow } from '../src/support/performance-window.js';
import { registerSupportRoutes } from '../src/support/routes.js';
import { SessionJournal } from '../src/support/session-journal.js';
import { createSupportBundle } from '../src/support/support-bundle.js';

test('journal rotates within five files, cleans old metadata and redacts credentials', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-journal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'session-retention.json'), '{}');
  await mkdir(join(root, 'host-pins'));
  for (let i = 0; i < 6; i++) await writeFile(join(root, `session-old-${i}.ndjson`), 'old\n');
  const journal = new SessionJournal(root);
  for (let i = 0; i < 30; i++)
    await journal.recordCommitted('test', { token: 'private-value', text: 'x'.repeat(190_000) });
  await journal.close();
  const names = await readdir(root);
  const files = names.filter((name) => name.startsWith('session-') && name.endsWith('.ndjson'));
  assert.ok(files.length <= 5);
  assert.ok(!names.includes('host-pins') && !names.includes('session-retention.json'));
  for (const name of files) {
    assert.ok((await stat(join(root, name))).size <= 5 * 1024 * 1024);
    assert.ok(!(await readFile(join(root, name), 'utf8')).includes('private-value'));
  }
});

test('support bundle is bounded and contains snapshot and storage summary', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-bundle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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

async function logsRoot(t: { after: (fn: () => Promise<void>) => void }, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logsDirectory = join(root, 'logs');
  await mkdir(logsDirectory);
  return { root, logsDirectory };
}

test('performance anomaly persists 30s before and 10s after, merges triggers and bounds the directory', async (t) => {
  const { logsDirectory } = await logsRoot(t, 'mizar-incident-');
  const journal = new SessionJournal(logsDirectory);
  t.after(() => journal.close());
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
  t.after(() => app.close());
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
