import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { REPLAY_IDS, type OfficialResourceManifest } from '@mizar/resource-pack-contract';
import { fetchOfficialResource } from '../distribution/resources.js';
import { ResourceStoreError, type PrepareOfficialResource } from './contract.js';

export function prepareCurrentResource(
  manifest: OfficialResourceManifest,
): PrepareOfficialResource {
  return async ({ directory, signal: operationSignal, onProgress }) => {
    const signal = AbortSignal.any([operationSignal, AbortSignal.timeout(600_000)]);
    let verified;
    try {
      verified = await fetchOfficialResource({
        manifest,
        signal,
        stagingParent: dirname(directory),
        onProgress,
      });
    } catch (error) {
      signal.throwIfAborted();
      throw new ResourceStoreError('resource_preparation_failed', undefined, { cause: error });
    }
    for (const file of verified.manifest.files) {
      signal.throwIfAborted();
      const path = join(directory, file.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, verified.entries.get(file.path)!, { flag: 'wx', mode: 0o600 });
    }
    return {
      version: manifest.version,
      sha256: manifest.sha256,
      manifestDigest: verified.manifestSha256,
    };
  };
}

export function isOfficialWebResource(path: string): boolean {
  return (
    REPLAY_IDS.some((id) => path.startsWith(`fixtures/${id}/`)) ||
    path.startsWith('fixture-media/epl-s24/')
  );
}
