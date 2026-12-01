import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyGroupedReleaseAttestations } from './release-identity.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sha = 'a'.repeat(40);
const bundle = (subjects) =>
  Buffer.from(
    JSON.stringify({
      dsseEnvelope: {
        payloadType: 'application/vnd.in-toto+json',
        payload: Buffer.from(
          JSON.stringify({ _type: 'https://in-toto.io/Statement/v1', subject: subjects }),
        ).toString('base64'),
      },
    }),
  );
const subject = (name, data) => ({ name, digest: { sha256: hash(Buffer.from(data)) } });

test('same signed bytes share one gh verification, every named snapshot is checked', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-group-proof-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'one'), 'first');
  await writeFile(join(dir, 'two'), 'second');
  const bytes = bundle([subject('one', 'first'), subject('two', 'second')]);
  await writeFile(join(dir, 'proof-a'), bytes);
  await writeFile(join(dir, 'proof-b'), bytes);
  const subjects = [
    { file: join(dir, 'one'), sourceSha: sha, bundle: join(dir, 'proof-a') },
    { file: join(dir, 'two'), sourceSha: sha, bundle: join(dir, 'proof-b') },
  ];
  const calls = [];
  const fakeGh = async (_name, args) => {
    calls.push(args);
  };
  assert.deepEqual(await verifyGroupedReleaseAttestations(subjects, fakeGh), {
    groups: 1,
    calls: 1,
  });
  assert.equal(calls[0][calls[0].indexOf('--source-ref') + 1], 'refs/heads/main');
  assert.equal(calls[0][calls[0].indexOf('--source-digest') + 1], sha);
  assert.match(
    calls[0][calls[0].indexOf('--signer-workflow') + 1],
    /release\.yml@refs\/heads\/main$/,
  );
  await writeFile(join(dir, 'two'), 'changed');
  await assert.rejects(verifyGroupedReleaseAttestations(subjects, fakeGh), /字节不一致/);
  await writeFile(join(dir, 'two'), 'second');
  await writeFile(
    join(dir, 'proof-a'),
    bundle([subject('one', 'first'), subject('two', 'second'), subject('two', 'second')]),
  );
  await assert.rejects(verifyGroupedReleaseAttestations(subjects, fakeGh), /重复/);
  await writeFile(join(dir, 'proof-a'), bytes);
  await assert.rejects(
    verifyGroupedReleaseAttestations(subjects, async () => {
      await writeFile(join(dir, 'proof-b'), 'changed');
    }),
    /bundle 已变化/,
  );
  await writeFile(join(dir, 'proof-b'), bytes);
  await assert.rejects(
    verifyGroupedReleaseAttestations(subjects, async () => {
      await writeFile(join(dir, 'one'), 'raced');
    }),
    /字节不一致/,
  );
});
