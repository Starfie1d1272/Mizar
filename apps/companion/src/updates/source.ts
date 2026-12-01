import { MACHINE_METADATA_NAME, readMachineFile } from '@mizar/resource-pack-contract/transport';
import { createHash } from 'node:crypto';
import { selectQualifiedCore } from './core.js';
import { verifyAttestation } from './attestation.js';
import type { Bundle, BundleVerifier } from 'sigstore';
import { createTufVerifier } from '@mizar/resource-pack-contract/attestation';
import { z } from 'zod';
import { MACHINE_METADATA_MAX_BYTES } from '@mizar/resource-pack-contract/transport';
import { DistributionHttpError, type FetchLike as UpdateFetch } from '../distribution/http.js';
import { fetchVerifiedMetadata } from '../distribution/transfer.js';
import {
  compareVersions,
  SINGLE_RELEASE_WORKFLOW,
  toLegacyUpdateManifest,
  UPDATE_REPOSITORY,
  UPDATE_WORKFLOW,
  PUBLICATION_WORKFLOW,
  updateEnvelopeManifestSchema,
  updatePublicationSchema,
  updateManifestSchema,
  type UpdateManifest,
} from './contract.js';

const envelopeSchema = z.strictObject({
  schemaVersion: z.literal('mizar.update-envelope.v1'),
  manifestBase64: z
    .string()
    .max(96_000)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  provenance: z.unknown(),
});

export class StableSource {
  constructor(
    private readonly cachePath: string,
    private readonly fetcher: UpdateFetch = globalThis.fetch,
    private readonly diagnostic?: (stage: string, error: unknown, durationMs?: number) => void,
  ) {}
  private async verifier(identity: string, signal: AbortSignal): Promise<BundleVerifier> {
    return this.phase('trust_metadata', signal, 20_000, async (deadline) => {
      // SDK verifies cached roles and target hashes; expired/corrupt metadata
      // triggers its normal root rotation and refresh. Never use a custom root.
      const pending = createTufVerifier(
        {
          certificateIssuer: 'https://token.actions.githubusercontent.com',
          certificateIdentityURI: '^' + identity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$',
          ctLogThreshold: 1,
          tlogThreshold: 1,
          tufCachePath: this.cachePath,
          tufForceCache: true,
          retry: { retries: 1, minTimeout: 250, maxTimeout: 250 },
          timeout: 8000,
        },
        deadline,
      );
      let aborted: (() => void) | undefined;
      try {
        deadline.throwIfAborted();
        return await Promise.race([
          pending,
          new Promise<never>((_resolve, reject) => {
            aborted = () => {
              const reason: unknown = deadline.reason;
              reject(
                reason instanceof Error
                  ? reason
                  : new Error('update_trust_metadata_failed', { cause: reason }),
              );
            };
            deadline.addEventListener('abort', aborted, { once: true });
          }),
        ]);
      } catch (cause) {
        throw new Error('update_trust_metadata_failed', { cause });
      } finally {
        if (aborted) deadline.removeEventListener('abort', aborted);
      }
    });
  }
  private async phase<T>(
    stage: string,
    signal: AbortSignal,
    timeoutMs: number,
    operation: (deadline: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const began = Date.now();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    try {
      deadline.throwIfAborted();
      const result = await operation(deadline);
      deadline.throwIfAborted();
      this.diagnostic?.(stage, undefined, Date.now() - began);
      return result;
    } catch (error) {
      this.diagnostic?.(stage, error, Date.now() - began);
      throw error;
    }
  }
  private async verify(
    bytes: Buffer,
    bundle: Bundle,
    signal: AbortSignal,
  ): Promise<UpdateManifest> {
    const verifier = await this.verifier(UPDATE_WORKFLOW, signal);
    signal.throwIfAborted();
    let commit: string;
    try {
      commit = verifyAttestation(bytes, 'update-manifest.json', bundle, verifier);
    } catch (cause) {
      throw new Error('update_provenance_failed', { cause });
    }
    const manifest = updateManifestSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (manifest.gitSha !== commit) throw new Error('update_source_mismatch');
    return manifest;
  }
  private async selectCore(manifest: UpdateManifest, signal: AbortSignal, carrier: Buffer) {
    if (compareVersions(manifest.version, '1.2.0') < 0) return manifest;
    const verifier = await this.verifier(UPDATE_WORKFLOW, signal);
    signal.throwIfAborted();
    return selectQualifiedCore(carrier, manifest, verifier);
  }
  private async verifyPublication(
    bytes: Buffer,
    bundle: Bundle,
    manifestBytes: Buffer,
    manifest: UpdateManifest,
    signal: AbortSignal,
  ) {
    const verifier = await this.verifier(PUBLICATION_WORKFLOW, signal);
    signal.throwIfAborted();
    const promotionSha = verifyAttestation(
      bytes,
      'update-publication.json',
      bundle,
      verifier,
      'promotion',
    );
    const publication = updatePublicationSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (
      publication.promotionSha !== promotionSha ||
      publication.version !== manifest.version ||
      publication.gitSha !== manifest.gitSha ||
      publication.manifestSha256 !== createHash('sha256').update(manifestBytes).digest('hex')
    )
      throw new Error('update_publication_mismatch');
    return publication;
  }
  private async authenticateIndex(indexBytes: Buffer, signal: AbortSignal) {
    const index = z
      .strictObject({
        schemaVersion: z.literal('mizar.update-index.v2'),
        manifestBase64: z
          .string()
          .max(90_000)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/),
        provenance: z.unknown(),
        publicationBase64: z
          .string()
          .max(90_000)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/),
        publicationProvenance: z.unknown(),
      })
      .parse(JSON.parse(indexBytes.toString('utf8')));
    const bytes = Buffer.from(index.manifestBase64, 'base64');
    if (bytes.length > 64 * 1024 || bytes.toString('base64') !== index.manifestBase64)
      throw new Error('update_metadata_corrupt');
    const manifest = await this.verify(bytes, index.provenance as Bundle, signal);
    const publicationBytes = Buffer.from(index.publicationBase64, 'base64');
    if (
      publicationBytes.length > 64 * 1024 ||
      publicationBytes.toString('base64') !== index.publicationBase64
    )
      throw new Error('update_metadata_corrupt');
    const publication = await this.verifyPublication(
      publicationBytes,
      index.publicationProvenance as Bundle,
      bytes,
      manifest,
      signal,
    );
    return { manifest, publication };
  }
  async authenticateEnvelope(carrier: Buffer, signal: AbortSignal): Promise<UpdateManifest> {
    const envelope = envelopeSchema.parse(JSON.parse(carrier.toString('utf8')));
    const bytes = Buffer.from(envelope.manifestBase64, 'base64');
    if (bytes.length > 64 * 1024 || bytes.toString('base64') !== envelope.manifestBase64)
      throw new Error('update_metadata_corrupt');
    const verifier = await this.verifier(SINGLE_RELEASE_WORKFLOW, signal);
    signal.throwIfAborted();
    let commit: string;
    try {
      commit = verifyAttestation(
        bytes,
        'update-manifest.json',
        envelope.provenance as Bundle,
        verifier,
        'release',
      );
    } catch (cause) {
      throw new Error('update_provenance_failed', { cause });
    }
    const manifest = updateEnvelopeManifestSchema.parse(JSON.parse(bytes.toString('utf8')));
    if (manifest.gitSha !== commit) throw new Error('update_source_mismatch');
    return toLegacyUpdateManifest(manifest);
  }
  /** Authenticate raw update-envelope.json or legacy machine-metadata.json bytes using Sigstore/TUF. */
  async authenticateMetadata(carrier: Buffer, signal: AbortSignal): Promise<UpdateManifest> {
    if (carrier.subarray(0, 64).toString('utf8').trimStart().startsWith('{')) {
      return this.authenticateEnvelope(carrier, signal);
    }
    const { manifest } = await this.authenticateIndex(
      readMachineFile(carrier, 'update-index.json'),
      signal,
    );
    return this.selectCore(manifest, signal, carrier);
  }
  private async fetchAndVerifyManifest<T>(
    version: string | undefined,
    signal: AbortSignal,
    verifyCarrier: (carrier: Buffer, attemptSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const path = version === undefined ? 'latest/download' : `download/v${version}`;
    const origin = `https://github.com/${UPDATE_REPOSITORY}/releases/${path}/${MACHINE_METADATA_NAME}`;
    const began = Date.now();
    try {
      const result = await fetchVerifiedMetadata({
        origin,
        maxBytes: MACHINE_METADATA_MAX_BYTES,
        signal,
        fetcher: this.fetcher,
        verify: verifyCarrier,
        onDiagnostic: (stage, { index, error }) => {
          if (stage === 'metadata_fallback') {
            this.diagnostic?.(
              index === 0 ? 'github_metadata_fallback' : 'proxy_metadata_failed',
              error,
            );
          }
        },
      });
      this.diagnostic?.('github_metadata', undefined, Date.now() - began);
      return result;
    } catch (error) {
      const normalized = normalizeMetadataError(error);
      this.diagnostic?.('github_metadata', normalized, Date.now() - began);
      throw normalized;
    }
  }
  async latest(
    signal: AbortSignal,
    minimumVersion?: string,
  ): Promise<{ manifest: UpdateManifest; metadataBytes: Buffer }> {
    const envelopeOrigin = `https://github.com/${UPDATE_REPOSITORY}/releases/latest/download/update-envelope.json`;
    try {
      return await fetchVerifiedMetadata({
        origin: envelopeOrigin,
        maxBytes: 2 * 1024 * 1024,
        signal,
        fetcher: this.fetcher,
        verify: async (carrier, attemptSignal) => {
          const manifest = await this.authenticateEnvelope(carrier, attemptSignal);
          if (minimumVersion && compareVersions(manifest.version, minimumVersion) < 0)
            throw new Error('update_rollback_rejected');
          return { manifest, metadataBytes: carrier };
        },
      });
    } catch (error) {
      signal.throwIfAborted();
      const cause = error instanceof AggregateError ? error.cause : error;
      if (cause instanceof Error && cause.message === 'update_rollback_rejected') throw cause;
    }
    return this.fetchAndVerifyManifest(undefined, signal, async (carrier, attemptSignal) => {
      const manifest = await this.authenticateMetadata(carrier, attemptSignal);
      if (minimumVersion && compareVersions(manifest.version, minimumVersion) < 0)
        throw new Error('update_rollback_rejected');
      return { manifest, metadataBytes: carrier };
    });
  }
  /** Fixed-version installers authenticate that version's original dual-signed index. */
  async authenticateVersion(version: string, signal: AbortSignal): Promise<UpdateManifest> {
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
      throw new Error('update_version_invalid');
    return this.fetchAndVerifyManifest(version, signal, async (carrier, attemptSignal) => {
      const manifest = await this.authenticateMetadata(carrier, attemptSignal);
      if (manifest.version !== version) throw new Error('update_tag_mismatch');
      return manifest;
    });
  }
}
function normalizeMetadataError(error: unknown): unknown {
  const cause = error instanceof AggregateError ? error.cause : error;
  if (cause instanceof DistributionHttpError) return cause;
  if (cause instanceof Error && /^update_[a-z_]{1,50}$/.test(cause.message)) {
    return cause;
  }
  return error;
}

export function installerUrl(manifest: UpdateManifest): string {
  return `https://github.com/${UPDATE_REPOSITORY}/releases/download/v${manifest.version}/${manifest.installer.name}`;
}
