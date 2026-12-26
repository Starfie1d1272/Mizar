import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MULNX_COMPATIBLE_TAG,
  isCompatibleMulnxRelease,
  latestMulnxRelease,
} from '../../apps/companion/src/orchestration/tool-release.js';

function release(tag: string, id: number, publishedAt: string) {
  return {
    id,
    draft: false,
    published_at: publishedAt,
    tag_name: tag,
    assets: [
      {
        id: id + 1000,
        name: 'MulNX.7z',
        digest: `sha256:${'a'.repeat(64)}`,
        size: 1024,
        browser_download_url: `https://github.com/Co1Swet/MulNX_CS2/releases/download/${tag}/MulNX.7z`,
      },
    ],
  };
}

test('MulNX selection skips newer releases with an incompatible launcher contract', async () => {
  const selected = await latestMulnxRelease(async () => [
    release('Beta2.3.0', 3, '2026-11-28T11:59:34Z'),
    release(MULNX_COMPATIBLE_TAG, 2, '2026-11-20T11:59:34Z'),
  ]);

  assert.equal(selected.tag, MULNX_COMPATIBLE_TAG);
  assert.equal(selected.id, 2);
  assert.equal(selected.assetId, 1002);
  assert.equal(isCompatibleMulnxRelease(selected), true);
  assert.equal(isCompatibleMulnxRelease({ tag: 'Beta2.3.0' }), false);
});

test('MulNX selection fails closed when the compatible release is unavailable', async () => {
  await assert.rejects(
    latestMulnxRelease(async () => [release('Beta2.3.0', 3, '2026-11-28T11:59:34Z')]),
    /mulnx_latest_release_incomplete/,
  );
});
