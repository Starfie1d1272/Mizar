import type { Bundle, BundleVerifier } from 'sigstore';
import { z } from 'zod';
import { DistributionHttpError, type FetchLike as UpdateFetch } from '../distribution/http.js';
import { fetchVerifiedMetadata } from '../distribution/transfer.js';
import { createTufVerifier, verifyAttestation } from './attestation.js';
import {
  compareVersions,
  preferredInstaller,
  UPDATE_ENVELOPE_NAME,
  UPDATE_MANIFEST_NAME,
  UPDATE_REPOSITORY,
  UPDATE_WORKFLOW,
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

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ENVELOPE_BYTES = 2 * 1024 * 1024;

export class StableSource {
  constructor(
    private readonly cachePath: string,
    private readonly fetcher: UpdateFetch = globalThis.fetch,
    private readonly diagnostic?: (stage: string, error: unknown, durationMs?: number) => void,
  ) {}

  private async verifier(identity: string, signal: AbortSignal): Promise<BundleVerifier> {
    return this.phase('trust_metadata', signal, 20_000, async (deadline) => {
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

  private async verifyManifestWithBundle(
    manifestBytes: Buffer,
    bundle: Bundle,
    signal: AbortSignal,
  ): Promise<UpdateManifest> {
    const verifier = await this.verifier(UPDATE_WORKFLOW, signal);
    signal.throwIfAborted();
    let commit: string;
    try {
      commit = verifyAttestation(manifestBytes, UPDATE_MANIFEST_NAME, bundle, verifier);
    } catch (cause) {
      throw new Error('update_provenance_failed', { cause });
    }
    const manifest = updateManifestSchema.parse(JSON.parse(manifestBytes.toString('utf8')));
    if (manifest.gitSha !== commit) throw new Error('update_source_mismatch');
    return manifest;
  }

  /** Authenticate update-envelope.json bytes (online or offline) using Sigstore/TUF. */
  async authenticateMetadata(carrier: Buffer, signal: AbortSignal): Promise<UpdateManifest> {
    const envelope = envelopeSchema.parse(JSON.parse(carrier.toString('utf8')));
    const manifestBytes = Buffer.from(envelope.manifestBase64, 'base64');
    if (
      manifestBytes.length > MAX_MANIFEST_BYTES ||
      manifestBytes.toString('base64') !== envelope.manifestBase64
    )
      throw new Error('update_metadata_corrupt');
    return this.verifyManifestWithBundle(manifestBytes, envelope.provenance as Bundle, signal);
  }

  private async fetchAndVerifyManifest<T>(
    version: string | undefined,
    signal: AbortSignal,
    verifyEnvelope: (carrier: Buffer, attemptSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const path = version === undefined ? 'latest/download' : `download/v${version}`;
    const origin = `https://github.com/${UPDATE_REPOSITORY}/releases/${path}/${UPDATE_ENVELOPE_NAME}`;
    const began = Date.now();
    try {
      const result = await fetchVerifiedMetadata({
        origin,
        maxBytes: MAX_ENVELOPE_BYTES,
        signal,
        fetcher: this.fetcher,
        verify: verifyEnvelope,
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
    return this.fetchAndVerifyManifest(undefined, signal, async (carrier, attemptSignal) => {
      const manifest = await this.authenticateMetadata(carrier, attemptSignal);
      if (minimumVersion && compareVersions(manifest.version, minimumVersion) < 0)
        throw new Error('update_rollback_rejected');
      return { manifest, metadataBytes: carrier };
    });
  }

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
  const target = preferredInstaller(manifest);
  return `https://github.com/${UPDATE_REPOSITORY}/releases/download/v${manifest.version}/${target.name}`;
}
