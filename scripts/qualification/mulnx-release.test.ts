import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  latestMulnxRelease,
  mulnxReleaseRoot,
  MULNX_REPOSITORY,
} from '../../apps/companion/src/orchestration/tool-release.js';

function release(tag: string, id: number, publishedAt: string, name = 'TakeSense.7z') {
  return {
    id,
    draft: false,
    published_at: publishedAt,
    tag_name: tag,
    assets: [
      {
        id: id + 1000,
        name,
        digest: `sha256:${'a'.repeat(64)}`,
        size: 1024,
        browser_download_url: `https://github.com/${MULNX_REPOSITORY}/releases/download/${tag}/${name}`,
      },
    ],
  };
}

test('TakeSense selects the newest published version, including GitHub prereleases', async () => {
  const selected = await latestMulnxRelease(async () => [
    release('Beta3.0.0', 2, '2026-12-20T17:01:25Z'),
    { ...release('Beta3.1.0', 3, '2026-12-26T11:40:02Z'), prerelease: true },
    { ...release('Beta3.2.0', 4, '2026-12-27T11:40:02Z'), draft: true },
  ]);

  assert.equal(selected.tag, 'Beta3.1.0');
  assert.equal(selected.id, 3);
  assert.equal(selected.assetId, 1003);
  assert.equal(mulnxReleaseRoot(selected), 'TakeSense');
});

test('TakeSense fails closed when the newest release has no recognized asset', async () => {
  await assert.rejects(
    latestMulnxRelease(async () => [
      release('Beta3.1.0', 3, '2026-12-26T11:40:02Z', 'Other.7z'),
      release('Beta3.0.0', 2, '2026-12-20T17:01:25Z'),
    ]),
    /mulnx_latest_release_incomplete/,
  );
});

test('known old installation receipts still resolve their local root without rewriting', () => {
  const tag = 'Beta2.2.1';
  const url = `https://github.com/Co1Swet/MulNX_CS2/releases/download/${tag}/MulNX.7z`;
  assert.equal(mulnxReleaseRoot({ tag, url }), 'MulNX');
  assert.throws(() => mulnxReleaseRoot({ tag, url: `${url}?ignored` }), /mulnx_url_forbidden/);
});
