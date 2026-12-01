import { parseOfficialResourceManifest } from '@mizar/resource-pack-contract';
import { StableSource } from '../updates/source.js';

/** Authenticate the single-layer signed update-manifest.json and return its officialResource manifest. */
export async function authenticatePublishedBootstrap({
  version,
  expectedCore,
  tufCachePath,
  signal,
}) {
  const manifest = await new StableSource(tufCachePath).authenticateVersion(version, signal);
  if (
    manifest.version !== expectedCore.version ||
    manifest.gitSha !== expectedCore.gitSha ||
    manifest.installer.contentDigest !== expectedCore.contentDigest ||
    manifest.installer.sha256 !== expectedCore.sha256 ||
    manifest.installer.bytes !== expectedCore.bytes ||
    manifest.coreArchiveSha256 !== expectedCore.coreSha256
  )
    throw new Error('Published NSIS differs from the fixed native release identity');
  if (!manifest.officialResource)
    throw new Error('Published update manifest is missing officialResource metadata');
  return {
    updateManifest: manifest,
    resourceManifest: parseOfficialResourceManifest(manifest.officialResource),
  };
}
