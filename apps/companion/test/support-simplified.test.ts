import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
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
