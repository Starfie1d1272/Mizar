import { parseOfficialResourceManifest } from '@mizar/resource-pack-contract';
import { StableSource } from '../updates/source.js';

/** Authenticate the single-layer signed update-envelope.json and return its officialResource manifest. */
export async function authenticatePublishedBootstrap({
  version,
  expectedCore,
  tufCachePath,
  signal,
}) {
  const manifest = await new StableSource(tufCachePath).authenticateVersion(version, signal);
  const core = manifest.coreInstaller;
  if (
    !core ||
    manifest.version !== expectedCore.version ||
    manifest.gitSha !== expectedCore.gitSha ||
    core.contentDigest !== expectedCore.contentDigest ||
    core.sha256 !== expectedCore.sha256 ||
    core.bytes !== expectedCore.bytes ||
    core.archiveSha256 !== expectedCore.coreSha256
  )
    throw new Error('Published Core NSIS differs from the fixed native release identity');
  if (!manifest.officialResource)
    throw new Error('Published update manifest is missing officialResource metadata');
  return {
    updateManifest: manifest,
    resourceManifest: parseOfficialResourceManifest(manifest.officialResource),
  };
}
