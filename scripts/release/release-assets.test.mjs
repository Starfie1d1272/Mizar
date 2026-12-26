import { test } from 'vitest';
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyLocalReleaseAssets, verifyRemoteRelease } from './release-assets.mjs';

const sha = 'a'.repeat(40);
const hash = (value) => createHash('sha256').update(value).digest('hex');

test('verifyLocalReleaseAssets checks exact filenames, non-zero sizes, and SHA-256 digests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-release-assets-'));
  try {
    const releaseRoot = join(root, 'release');
    const resourceRoot = join(root, 'resources');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(releaseRoot, { recursive: true });
    await mkdir(resourceRoot, { recursive: true });

    const files = {
      'Mizar-v1.16.0-Windows-x64.zip': Buffer.from('full-zip'),
      'Mizar-v1.16.0-Windows-x64-Setup.exe': Buffer.from('full-exe'),
      'Mizar-v1.16.0-Windows-x64-Core.zip': Buffer.from('core-zip'),
      'Mizar-v1.16.0-Windows-x64-Core-Setup.exe': Buffer.from('core-exe'),
      'Mizar-v1.16.0-Windows-x64-WebInstaller.exe': Buffer.from('web-exe'),
      'update-envelope.json': Buffer.from(
        JSON.stringify({ schemaVersion: 'mizar.update-envelope.v1' }),
      ),
    };
    for (const [name, bytes] of Object.entries(files)) {
      await writeFile(join(releaseRoot, name), bytes);
    }
    const packBytes = Buffer.from('epl-pack-zip');
    await writeFile(join(resourceRoot, 'Mizar-official-epl-default-1.16.0.zip'), packBytes);

    await writeFile(
      join(releaseRoot, 'release-manifest.json'),
      JSON.stringify({
        archive: 'Mizar-v1.16.0-Windows-x64.zip',
        archiveSha256: hash(files['Mizar-v1.16.0-Windows-x64.zip']),
      }),
    );
    await writeFile(
      join(releaseRoot, 'distribution-manifest.json'),
      JSON.stringify({
        archive: 'Mizar-v1.16.0-Windows-x64-Setup.exe',
        archiveSha256: hash(files['Mizar-v1.16.0-Windows-x64-Setup.exe']),
      }),
    );
    await writeFile(
      join(releaseRoot, 'core-release-manifest.json'),
      JSON.stringify({
        archive: 'Mizar-v1.16.0-Windows-x64-Core.zip',
        archiveSha256: hash(files['Mizar-v1.16.0-Windows-x64-Core.zip']),
      }),
    );
    await writeFile(
      join(releaseRoot, 'core-distribution-manifest.json'),
      JSON.stringify({
        archive: 'Mizar-v1.16.0-Windows-x64-Core-Setup.exe',
        archiveSha256: hash(files['Mizar-v1.16.0-Windows-x64-Core-Setup.exe']),
      }),
    );
    await writeFile(
      join(releaseRoot, 'web-installer-build.json'),
      JSON.stringify({
        artifact: 'Mizar-v1.16.0-Windows-x64-WebInstaller.exe',
        sha256: hash(files['Mizar-v1.16.0-Windows-x64-WebInstaller.exe']),
        bytes: files['Mizar-v1.16.0-Windows-x64-WebInstaller.exe'].length,
      }),
    );
    await writeFile(
      join(resourceRoot, 'build-report.json'),
      JSON.stringify({
        packVersion: '1.16.0',
        archive: {
          name: 'Mizar-official-epl-default-1.16.0.zip',
          sha256: hash(packBytes),
          bytes: packBytes.length,
        },
      }),
    );

    const verified = await verifyLocalReleaseAssets(releaseRoot, resourceRoot, 'v1.16.0');
    assert.equal(verified.length, 7);

    // Reject digest mismatch
    await writeFile(join(releaseRoot, 'Mizar-v1.16.0-Windows-x64.zip'), Buffer.from('tampered'));
    await assert.rejects(
      verifyLocalReleaseAssets(releaseRoot, resourceRoot, 'v1.16.0'),
      /SHA-256 mismatch/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('verifyRemoteRelease verifies asset digests, tag commit target, and publication/immutable state', () => {
  const expected = [{ name: 'a.zip', size: 5, sha256: hash('hello') }];
  const draft = {
    tag_name: 'v1.16.0',
    prerelease: false,
    draft: true,
    immutable: false,
    assets: [{ name: 'a.zip', size: 5, digest: `sha256:${hash('hello')}` }],
  };
  const draftCheck = verifyRemoteRelease(
    draft,
    null,
    expected,
    { tag: 'v1.16.0', gitSha: sha },
    { expectPublished: false },
  );
  assert.equal(draftCheck.published, false);

  const published = {
    ...draft,
    draft: false,
    immutable: true,
    published_at: '2026-12-01T00:00:00Z',
    assets: [
      {
        name: 'a.zip',
        size: 5,
        digest: `sha256:${hash('hello')}`,
        browser_download_url:
          'https://github.com/Starfie1d1272/Mizar/releases/download/v1.16.0/a.zip',
      },
    ],
  };
  const pubCheck = verifyRemoteRelease(
    published,
    { object: { type: 'commit', sha } },
    expected,
    { tag: 'v1.16.0', gitSha: sha },
    { expectPublished: true },
  );
  assert.equal(pubCheck.published, true);
  assert.equal(pubCheck.immutable, true);

  assert.throws(
    () =>
      verifyRemoteRelease(
        published,
        { object: { type: 'commit', sha: 'b'.repeat(40) } },
        expected,
        { tag: 'v1.16.0', gitSha: sha },
        { expectPublished: true },
      ),
    /does not point to/,
  );
});
