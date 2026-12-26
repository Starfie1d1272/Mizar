import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseOfficialResourceManifest,
  type OfficialResourceManifest,
} from '@mizar/resource-pack-contract';
import { verifyPackBytes, type VerifiedPackContent } from '@mizar/resource-pack-contract/content';
import { errorEvidence } from '../infrastructure/logging/diagnostic-value.js';
import type { FetchLike } from './http.js';
import { downloadVerifiedAsset } from './transfer.js';

export interface OfficialResourceDownloadOptions {
  manifest: OfficialResourceManifest;
  signal: AbortSignal;
  stagingParent?: string;
  fetcher?: FetchLike;
  onProgress?: (bytes: number) => void;
}

/** Download the official EPL archive via GitHub + mirrors, verify SHA-256 once, and validate ZIP entries. */
export async function fetchOfficialResource(
  options: OfficialResourceDownloadOptions,
): Promise<VerifiedPackContent> {
  const manifest = parseOfficialResourceManifest(options.manifest);
  const directory = await mkdtemp(
    join(options.stagingParent ?? tmpdir(), 'mizar-resource-download-'),
  );
  const target = join(directory, 'archive.zip');
  const log = (stage: string, fields: Record<string, unknown> = {}) =>
    process.stderr.write(
      `${JSON.stringify({
        stage,
        packId: manifest.packId,
        version: manifest.version,
        ...fields,
      })}\n`,
    );
  let selected: string | undefined;
  try {
    const result = await downloadVerifiedAsset({
      origin: manifest.url,
      target,
      bytes: manifest.bytes,
      sha256: manifest.sha256,
      integrityError: 'resource_archive_integrity',
      fetcher: options.fetcher,
      signal: options.signal,
      onDiagnostic: ({ error, ...diagnostic }) =>
        log('resource_sources', {
          ...diagnostic,
          ...(error === undefined ? {} : { error: errorEvidence(error) }),
        }),
      onProgress: (bytes, source) => {
        options.onProgress?.(bytes);
        selected = source.name;
        if (bytes === 0) log('resource_downloading', { source: selected });
      },
      onVerifying: (source) => {
        selected = source.name;
        log('resource_verifying', { source: selected });
      },
      onFallback: (error, source) => {
        log('resource_fallback', { source: source.name, error: errorEvidence(error) });
      },
    });
    selected = result.source.name;
    log('resource_verified', { source: selected, bytes: manifest.bytes, sha256: manifest.sha256 });
    const archiveBytes = await readFile(target);
    return verifyPackBytes(archiveBytes, {
      expectedArchive: { format: 'zip', bytes: manifest.bytes, sha256: manifest.sha256 },
    });
  } catch (error) {
    log('resource_download_failed', { source: selected, error: errorEvidence(error) });
    throw error;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
