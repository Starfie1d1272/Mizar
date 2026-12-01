import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { setImmediate } from 'node:timers/promises';
import {
  markLatest,
  publishDraftAssets,
  readPublishedRelease,
  reconcileAssets,
  stageDraftAssets,
} from './release-assets.mjs';

const sha = 'a'.repeat(40);
const tag = 'v1.10.1';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const missingTag = () =>
  Object.assign(new Error('Not found'), { stderr: Buffer.from('(HTTP 404)') });

function draftApi(expected, initial = []) {
  const files = new Map(
    initial.map((asset, index) => [asset.name, { id: index + 1, bytes: asset.bytes }]),
  );
  const calls = [];
  const actions = [];
  let failAfterUpload = false;
  let published = false;
  let publishedSha = sha;
  let corruptReads = false;
  const release = () => ({
    id: 81,
    draft: !published,
    prerelease: false,
    tag_name: tag,
    target_commitish: sha,
    ...(published ? { published_at: '2026-01-01T00:00:00Z' } : {}),
    assets: [...files].map(([name, item]) => ({
      id: item.id,
      name,
      state: 'uploaded',
      size: item.bytes.length,
      digest: `sha256:${hash(item.bytes)}`,
      ...(published
        ? {
            browser_download_url: `https://github.com/Starfie1d1272/Mizar/releases/download/${tag}/${name}`,
          }
        : {}),
    })),
  });
  const api = (args) => {
    const last = args.at(-1);
    if (args[0] === '--method' && args[1] === 'PATCH') {
      actions.push('publish');
      published = true;
      return Buffer.from('{}');
    }
    if (last.includes('/git/ref/tags/')) {
      if (!published) throw missingTag();
      return Buffer.from(JSON.stringify({ object: { type: 'commit', sha: publishedSha } }));
    }
    if (last.includes('/releases/tags/')) return Buffer.from(JSON.stringify(release()));
    if (last.endsWith('/releases/81')) return Buffer.from(JSON.stringify(release()));
    if (last.includes('/releases/assets/')) {
      const id = Number(last.split('/').at(-1));
      const bytes = [...files.values()].find((item) => item.id === id).bytes;
      return corruptReads ? Buffer.alloc(bytes.length) : bytes;
    }
    if (last.startsWith('https://uploads.github.com/')) {
      const name = new URL(last).searchParams.get('name');
      const entry = expected.find((asset) => asset.name === name);
      calls.push(name);
      files.set(name, { id: files.size + 1, bytes: entry.bytes });
      if (failAfterUpload) {
        failAfterUpload = false;
        throw new Error('connection lost after write');
      }
      return Buffer.from('{}');
    }
    throw new Error('Unexpected fake API');
  };
  return {
    api,
    calls,
    actions,
    release,
    failNextUpload: () => {
      failAfterUpload = true;
    },
    corruptReads: () => {
      corruptReads = true;
    },
    wrongPublishedSha: () => {
      publishedSha = 'b'.repeat(40);
    },
  };
}

test('draft recovery checks existing bytes first, fills only missing files, and survives an uncertain write', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-draft-test-'));
  try {
    const expected = await Promise.all(
      ['a.zip', 'b.exe'].map(async (name) => {
        const bytes = Buffer.from(`original-${name}`),
          path = join(dir, name);
        await writeFile(path, bytes);
        return { name, path, bytes, size: bytes.length, sha256: hash(bytes) };
      }),
    );
    const identity = { tag, gitSha: sha };
    const conflict = draftApi(expected, [{ name: 'b.exe', bytes: Buffer.from('wrong') }]);
    await assert.rejects(
      stageDraftAssets('81', identity, expected, conflict.api),
      /metadata differs/,
    );
    assert.deepEqual(conflict.calls, []);
    const corrupt = draftApi(expected, [expected[1]]);
    corrupt.corruptReads();
    await assert.rejects(publishDraftAssets('81', identity, expected, corrupt.api), /bytes differ/);
    assert.deepEqual(corrupt.calls, []);
    assert.deepEqual(corrupt.actions, []);
    const box = draftApi(expected, [expected[0]]);
    box.failNextUpload();
    await assert.rejects(publishDraftAssets('81', identity, expected, box.api), /connection lost/);
    assert.deepEqual(box.actions, []);
    const result = await publishDraftAssets('81', identity, expected, box.api);
    assert.deepEqual(box.calls, ['b.exe']);
    assert.deepEqual(box.actions, ['publish']);
    assert.equal(result.release.id, 81);
    assert.equal(result.ref.object.sha, sha);
    const wrongRef = draftApi(expected, expected);
    wrongRef.wrongPublishedSha();
    await assert.rejects(publishDraftAssets('81', identity, expected, wrongRef.api), /身份不一致/);
    const ref = { object: { type: 'commit', sha } };
    const published = {
      ...box.release(),
      draft: false,
      published_at: '2026-01-01T00:00:00Z',
      assets: box.release().assets.map((asset) => ({
        ...asset,
        browser_download_url: `https://github.com/Starfie1d1272/Mizar/releases/download/${tag}/${asset.name}`,
      })),
    };
    await reconcileAssets(
      published,
      ref,
      identity,
      expected,
      async (name) => readFile(join(dir, name)),
      async () => {
        throw new Error('Unexpected upload');
      },
    );
    await assert.rejects(
      reconcileAssets(
        published,
        { object: { type: 'commit', sha: 'b'.repeat(40) } },
        identity,
        expected,
        async () => Buffer.alloc(0),
        async () => {},
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('failed final draft readback waits for active reads and never publishes', async () => {
  const expected = Array.from({ length: 5 }, (_, index) => {
    const name = `${index}.zip`,
      bytes = Buffer.from(name);
    return { name, path: name, bytes, size: bytes.length, sha256: hash(bytes) };
  });
  const box = draftApi(expected);
  let finish,
    started = 0,
    settled = false;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const api = async (args) => {
    if (args.at(-1).includes('/releases/assets/')) {
      const index = started++;
      if (index === 0) throw new Error('readback failed');
      await pending;
    }
    return box.api(args);
  };
  const publication = publishDraftAssets('81', { tag, gitSha: sha }, expected, api).finally(() => {
    settled = true;
  });
  await setImmediate();
  assert.ok(started > 1);
  const startedBeforeSettlement = started;
  assert.equal(settled, false);
  finish();
  await assert.rejects(publication, /readback failed/);
  assert.equal(started, startedBeforeSettlement);
  assert.deepEqual(box.actions, []);
});

test('known release readback retries transient 404 and rejects a conflicting ID immediately', async () => {
  const expected = { tag, gitSha: sha };
  const release = { id: 81, tag_name: tag, draft: false, prerelease: false, published_at: 'now' };
  let reads = 0;
  const api = ([path]) => {
    if (path.includes('/releases/tags/')) {
      if (++reads < 2) throw missingTag();
      return Buffer.from(JSON.stringify(release));
    }
    return Buffer.from(JSON.stringify({ object: { type: 'commit', sha } }));
  };
  assert.equal(
    (await readPublishedRelease('81', expected, undefined, api, async () => {})).release.id,
    81,
  );
  await assert.rejects(
    readPublishedRelease('82', expected, undefined, api, async () => {}),
    /ID differs/,
  );
  assert.equal(reads, 3);
});

test('Latest advances after machine metadata exists and historical recovery cannot downgrade it', async () => {
  let latest = { id: 80, tag_name: 'v1.10.0' };
  const release = {
    id: 81,
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: 'now',
    assets: [{ name: 'machine-metadata.json' }],
  };
  const writes = [];
  const api = (args) => {
    if (args[0] === '--method') {
      writes.push(args);
      latest = { id: 81, tag_name: tag };
    }
    return Buffer.from(JSON.stringify(latest));
  };
  await assert.rejects(markLatest({ ...release, assets: [] }, api), /update metadata/);
  assert.equal(writes.length, 0);
  await markLatest(release, api);
  await markLatest({ ...release, id: 80, tag_name: 'v1.10.0' }, api);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].includes('make_latest=true'));
});
