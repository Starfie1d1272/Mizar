import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'Starfie1d1272/Mizar';
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function verifyLocalFile(path, expectedName, expectedSha256, expectedSize) {
  if (typeof expectedName !== 'string' || expectedName !== basename(expectedName)) {
    throw new Error(`Invalid asset filename: ${expectedName}`);
  }
  const bytes = await readFile(path);
  if (bytes.length === 0) throw new Error(`Release asset is empty: ${expectedName}`);
  if (expectedSize !== undefined && bytes.length !== expectedSize) {
    throw new Error(
      `Release asset size mismatch for ${expectedName}: ${bytes.length} !== ${expectedSize}`,
    );
  }
  const actualSha = sha256Hex(bytes);
  if (expectedSha256 !== undefined && actualSha !== expectedSha256) {
    throw new Error(
      `Release asset SHA-256 mismatch for ${expectedName}: ${actualSha} !== ${expectedSha256}`,
    );
  }
  return { name: expectedName, path, size: bytes.length, sha256: actualSha };
}

export async function verifyLocalReleaseAssets(
  releaseRoot,
  resourceRoot,
  tag,
  resourcePackVersion,
) {
  const version = tag.replace(/^v/, '');
  const isStable = /^\d+\.\d+\.\d+$/.test(version);
  const fullManifest = await readJson(join(releaseRoot, 'release-manifest.json'));
  const fullDist = await readJson(join(releaseRoot, 'distribution-manifest.json'));
  const coreManifest = await readJson(join(releaseRoot, 'core-release-manifest.json'));
  const coreDist = await readJson(join(releaseRoot, 'core-distribution-manifest.json'));
  const packReport = await readJson(join(resourceRoot, 'build-report.json'));

  const expectedPackVersion = resourcePackVersion || version.split('-')[0];
  if (packReport.packVersion !== expectedPackVersion) {
    throw new Error(
      `Resource pack version mismatch: ${packReport.packVersion} !== ${expectedPackVersion}`,
    );
  }

  const verified = [
    await verifyLocalFile(
      join(releaseRoot, fullManifest.archive),
      fullManifest.archive,
      fullManifest.archiveSha256,
    ),
    await verifyLocalFile(
      join(releaseRoot, fullDist.archive),
      fullDist.archive,
      fullDist.archiveSha256,
    ),
    await verifyLocalFile(
      join(releaseRoot, coreManifest.archive),
      coreManifest.archive,
      coreManifest.archiveSha256,
    ),
    await verifyLocalFile(
      join(releaseRoot, coreDist.archive),
      coreDist.archive,
      coreDist.archiveSha256,
    ),
    await verifyLocalFile(
      join(resourceRoot, packReport.archive.name),
      packReport.archive.name,
      packReport.archive.sha256,
      packReport.archive.bytes,
    ),
  ];

  if (isStable) {
    const webInstaller = await readJson(join(releaseRoot, 'web-installer-build.json'));
    const envelopePath = join(releaseRoot, 'update-envelope.json');
    const envelope = await readJson(envelopePath);
    if (envelope.schemaVersion !== 'mizar.update-envelope.v1') {
      throw new Error('Invalid update-envelope.json schemaVersion');
    }
    verified.push(
      await verifyLocalFile(
        join(releaseRoot, webInstaller.artifact),
        webInstaller.artifact,
        webInstaller.sha256,
        webInstaller.bytes,
      ),
      await verifyLocalFile(envelopePath, 'update-envelope.json'),
    );
  }

  const names = verified.map((item) => item.name);
  if (new Set(names).size !== names.length) {
    throw new Error('Duplicate release asset names detected');
  }
  return verified;
}

export function verifyRemoteRelease(release, ref, expected, identity, { expectPublished }) {
  const isStable = /^v\d+\.\d+\.\d+$/.test(identity.tag);
  if (
    !release ||
    release.tag_name !== identity.tag ||
    release.prerelease !== !isStable ||
    release.draft !== !expectPublished ||
    (expectPublished && !release.published_at)
  ) {
    throw new Error('Remote release identity or publication state mismatch');
  }
  if (ref) {
    if (ref.object?.type !== 'commit' || ref.object.sha !== identity.gitSha) {
      throw new Error(`Tag ${identity.tag} does not point to ${identity.gitSha}`);
    }
  }
  for (const asset of expected) {
    const matches = (release.assets ?? []).filter((item) => item.name === asset.name);
    if (matches.length !== 1) {
      throw new Error(`Expected exactly 1 remote asset for ${asset.name}, found ${matches.length}`);
    }
    const remote = matches[0];
    if (
      remote.size <= 0 ||
      remote.size !== asset.size ||
      remote.digest !== `sha256:${asset.sha256}` ||
      (expectPublished &&
        remote.browser_download_url !==
          `https://github.com/${REPO}/releases/download/${identity.tag}/${asset.name}`)
    ) {
      throw new Error(`Remote asset metadata mismatch for ${asset.name}`);
    }
  }
  return {
    tag: release.tag_name,
    published: !release.draft,
    immutable: release.immutable ?? null,
    verifiedAssets: expected.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'verify-local') {
    const [releaseRoot, resourceRoot, tag, resourcePackVersion] = args;
    const assets = await verifyLocalReleaseAssets(
      releaseRoot,
      resourceRoot,
      tag,
      resourcePackVersion,
    );
    console.log(JSON.stringify(assets));
  } else if (mode === 'verify-remote') {
    const [releasePath, refPath, expectedPath, tag, gitSha, state] = args;
    const release = await readJson(releasePath);
    const ref = refPath && refPath !== '-' ? await readJson(refPath) : null;
    const expected = await readJson(expectedPath);
    const result = verifyRemoteRelease(
      release,
      ref,
      expected,
      { tag, gitSha },
      { expectPublished: state === 'published' },
    );
    console.log(JSON.stringify(result));
  } else {
    throw new Error('Usage: release-assets.mjs <verify-local|verify-remote> ...');
  }
}
