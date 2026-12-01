import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StableSource } from '../src/updates/source.js';

const DRYRUN_ENVELOPE_PATH = '/tmp/mizar-dryrun-envelope/update-envelope.json';

test('v1.15.1 StableSource verifies real release.yml update-envelope.json via Sigstore/TUF', async (t) => {
  if (!existsSync(DRYRUN_ENVELOPE_PATH)) {
    t.skip('Real dry-run envelope not present at /tmp/mizar-dryrun-envelope/update-envelope.json');
    return;
  }
  const envelopeBytes = await readFile(DRYRUN_ENVELOPE_PATH);
  const tufCache = await mkdtemp(join(tmpdir(), 'mizar-tuf-bridge-'));
  try {
    const requested: string[] = [];
    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      if (url.endsWith('/releases/latest/download/update-envelope.json')) {
        return new Response(envelopeBytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const source = new StableSource(tufCache, fetcher);
    const direct = await source.authenticateMetadata(envelopeBytes, AbortSignal.timeout(30_000));
    assert.equal(direct.version, '1.15.0');
    const { manifest, metadataBytes } = await source.latest(AbortSignal.timeout(30_000), '1.15.0');
    assert.equal(manifest.version, '1.15.0');
    assert.match(manifest.installer.name, /^Mizar-v1\.15\.0-Windows-x64-Core-Setup\.exe$/);
    assert.ok(manifest.coreArchiveSha256);
    assert.deepEqual(metadataBytes, envelopeBytes);

    // Offline re-authentication used by UpdateManager during install/prepare must also succeed.
    const offline = await source.authenticateMetadata(metadataBytes, AbortSignal.timeout(30_000));
    assert.equal(offline.installer.name, manifest.installer.name);

    // Rollback protection rejects when minimumVersion is higher than envelope version.
    await assert.rejects(
      source.latest(AbortSignal.timeout(30_000), '1.15.1'),
      /update_rollback_rejected/,
    );
  } finally {
    await rm(tufCache, { recursive: true, force: true });
  }
});

test('v1.15.1 StableSource falls back to machine-metadata.json on 404 and preserves authenticateVersion', async () => {
  const tufCache = await mkdtemp(join(tmpdir(), 'mizar-tuf-fallback-'));
  try {
    const requested: string[] = [];
    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      return new Response('not found', { status: 404 });
    };
    const source = new StableSource(tufCache, fetcher);

    await assert.rejects(source.latest(AbortSignal.timeout(10_000)));
    assert.ok(requested.some((u) => u.endsWith('/releases/latest/download/update-envelope.json')));
    assert.ok(requested.some((u) => u.endsWith('/releases/latest/download/machine-metadata.json')));

    requested.length = 0;
    await assert.rejects(source.authenticateVersion('1.15.0', AbortSignal.timeout(10_000)));
    assert.ok(requested.every((u) => u.includes('/machine-metadata.json')));
  } finally {
    await rm(tufCache, { recursive: true, force: true });
  }
});
