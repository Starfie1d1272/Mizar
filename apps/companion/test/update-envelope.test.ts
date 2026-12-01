import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { getDistributionConfig } from '../src/distribution/sources.js';
import { preferredInstaller, updateManifestSchema } from '../src/updates/contract.js';
import { installerUrl, StableSource } from '../src/updates/source.js';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore untyped build script
import { buildUpdateManifest } from '../../../scripts/qualification/update-manifest.mjs';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

test('buildUpdateManifest output validates against updateManifestSchema and StableSource mirror fallback', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-update-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const releaseMeta = JSON.parse(
    readFileSync(join(process.cwd(), 'scripts/qualification/update-release.json'), 'utf8'),
  ) as { version: string; minimumVersion: string; maximumVersionExclusive: string };
  const version = releaseMeta.version;
  const gitSha = 'a'.repeat(40);
  const fullContentDigest = hash('full-content');
  const fullArchiveSha = hash('full-zip');
  const fullSetupSha = hash('full-setup');
  const coreContentDigest = hash('core-content');
  const coreArchiveSha = hash('core-zip');
  const coreSetupSha = hash('core-setup');
  const eplSha = hash('epl-zip');

  await writeFile(
    join(root, 'release-manifest.json'),
    JSON.stringify({
      appVersion: version,
      gitSha,
      archive: `Mizar-v${version}-Windows-x64.zip`,
      archiveSha256: fullArchiveSha,
      contentDigest: fullContentDigest,
      developmentOnly: false,
      desktopBuildProfile: 'release',
    }),
  );
  await writeFile(
    join(root, 'distribution-manifest.json'),
    JSON.stringify({
      appVersion: version,
      gitSha,
      archive: `Mizar-v${version}-Windows-x64-Setup.exe`,
      archiveSha256: fullSetupSha,
      archiveBytes: 123456,
      originalArchiveSha256: fullArchiveSha,
      contentDigest: fullContentDigest,
      format: 'nsis-setup',
    }),
  );
  await writeFile(
    join(root, 'core-release-manifest.json'),
    JSON.stringify({
      appVersion: version,
      gitSha,
      resourceMode: 'core',
      archive: `Mizar-v${version}-Windows-x64-Core.zip`,
      archiveSha256: coreArchiveSha,
      contentDigest: coreContentDigest,
    }),
  );
  await writeFile(
    join(root, 'core-distribution-manifest.json'),
    JSON.stringify({
      appVersion: version,
      gitSha,
      archive: `Mizar-v${version}-Windows-x64-Core-Setup.exe`,
      archiveSha256: coreSetupSha,
      archiveBytes: 65432,
      originalArchiveSha256: coreArchiveSha,
      contentDigest: coreContentDigest,
      format: 'nsis-setup',
    }),
  );
  await writeFile(
    join(root, 'resource-report.json'),
    JSON.stringify({
      packVersion: version,
      archive: {
        name: `Mizar-official-epl-default-${version}.zip`,
        sha256: eplSha,
        bytes: 4096,
      },
    }),
  );

  const generated = await buildUpdateManifest(root, join(root, 'resource-report.json'));
  assert.ok(generated);
  const parsed = updateManifestSchema.parse(generated);
  assert.equal(parsed.installer.name, `Mizar-v${version}-Windows-x64-Setup.exe`);
  assert.equal(parsed.coreInstaller?.name, `Mizar-v${version}-Windows-x64-Core-Setup.exe`);
  assert.equal(preferredInstaller(parsed).name, `Mizar-v${version}-Windows-x64-Core-Setup.exe`);
  assert.match(installerUrl(parsed), /Windows-x64-Core-Setup\.exe$/);

  const manifestBytes = Buffer.from(JSON.stringify(parsed));
  const validEnvelope = Buffer.from(
    JSON.stringify({
      schemaVersion: 'mizar.update-envelope.v1',
      manifestBase64: manifestBytes.toString('base64'),
      provenance: { mock: true },
    }),
  );

  const config = getDistributionConfig();
  const proxy1Host = config.githubReleaseProxies[0]
    ? new URL(config.githubReleaseProxies[0]).hostname
    : '';
  const attempts: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : input.toString();
    attempts.push(url);
    if (url.startsWith('https://github.com/'))
      return new Response('upstream down', { status: 503 });
    if (proxy1Host && url.includes(proxy1Host)) {
      return new Response(
        JSON.stringify({
          schemaVersion: 'mizar.update-envelope.v1',
          manifestBase64: 'bad',
          provenance: {},
        }),
        { status: 200 },
      );
    }
    return new Response(validEnvelope, { status: 200 });
  };

  const tufDir = join(root, 'tuf');
  await mkdir(tufDir);
  const source = new StableSource(tufDir, fetcher);
  source.authenticateMetadata = async (carrier) => {
    const env = JSON.parse(carrier.toString('utf8')) as {
      schemaVersion: string;
      manifestBase64: string;
    };
    assert.equal(env.schemaVersion, 'mizar.update-envelope.v1');
    const raw = Buffer.from(env.manifestBase64, 'base64');
    return updateManifestSchema.parse(JSON.parse(raw.toString('utf8')));
  };

  const result = await source.latest(new AbortController().signal, releaseMeta.minimumVersion);
  assert.equal(result.manifest.version, version);
  assert.equal(result.manifest.coreInstaller?.archiveSha256, coreArchiveSha);
  assert.ok(attempts.length >= 2);
});
