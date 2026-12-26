import { test } from 'vitest';
import assert from 'node:assert/strict';
import { assertReleaseIdentity, releaseAttestationArgs } from './release-identity.mjs';

const sha = 'a'.repeat(40);

test('assertReleaseIdentity pins main release.yml workflow and exact SHA', () => {
  const validContext = {
    repository: 'Starfie1d1272/Mizar',
    ref: 'refs/heads/main',
    sha,
    event: 'workflow_dispatch',
    workflowRef: 'Starfie1d1272/Mizar/.github/workflows/release.yml@refs/heads/main',
  };
  assert.equal(assertReleaseIdentity(validContext, sha, sha, sha), sha);
  assert.throws(
    () => assertReleaseIdentity({ ...validContext, ref: 'refs/heads/other' }, sha, sha, sha),
    /main/,
  );
  assert.throws(() => assertReleaseIdentity(validContext, sha, 'b'.repeat(40), sha), /SHA/);
  const args = releaseAttestationArgs('update-manifest.json', sha, 'bundle.json');
  assert.equal(
    args[args.indexOf('--signer-workflow') + 1],
    'Starfie1d1272/Mizar/.github/workflows/release.yml@refs/heads/main',
  );
});
