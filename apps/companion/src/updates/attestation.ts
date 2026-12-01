import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { platform } from 'node:process';
import { createVerifier, type Bundle, type BundleVerifier, type VerifyOptions } from 'sigstore';
import { z } from 'zod';
import { UPDATE_REPOSITORY } from './contract.js';

const tufInitializations = new Map<string, Promise<BundleVerifier>>();

export function createTufVerifier(
  options: VerifyOptions,
  signal?: AbortSignal,
): Promise<BundleVerifier> {
  const path = options.tufCachePath === undefined ? 'sdk-default' : resolve(options.tufCachePath);
  const key = platform === 'win32' ? path.toLowerCase() : path;
  const previous = tufInitializations.get(key) ?? Promise.resolve();
  const pending = previous
    .catch(() => undefined)
    .then(() => {
      signal?.throwIfAborted();
      return createVerifier(options);
    });
  tufInitializations.set(key, pending);
  void pending
    .finally(() => {
      if (tufInitializations.get(key) === pending) tufInitializations.delete(key);
    })
    .catch(() => undefined);
  return pending;
}

const attestationSchema = z.object({
  _type: z.literal('https://in-toto.io/Statement/v1'),
  subject: z.array(z.object({ name: z.string(), digest: z.object({ sha256: z.string() }) })),
  predicateType: z.literal('https://slsa.dev/provenance/v1'),
  predicate: z.object({
    buildDefinition: z.object({
      resolvedDependencies: z.array(
        z.object({
          uri: z.string(),
          digest: z.object({ gitCommit: z.string().regex(/^[a-f0-9]{40}$/) }),
        }),
      ),
      externalParameters: z.object({
        workflow: z.object({
          repository: z.literal(`https://github.com/${UPDATE_REPOSITORY}`),
          path: z.literal('.github/workflows/release.yml'),
          ref: z.literal('refs/heads/main'),
        }),
      }),
    }),
  }),
});

export function verifyAttestation(
  bytes: Buffer,
  name: string,
  bundle: Bundle,
  verifier: BundleVerifier,
): string {
  // Verify the envelope before interpreting any of its claims. The configured
  // certificate policy is mandatory and is never taken from the envelope.
  verifier.verify(bundle);
  const envelope = (bundle as { dsseEnvelope?: { payloadType?: string; payload?: string } })
    .dsseEnvelope;
  if (
    envelope?.payloadType !== 'application/vnd.in-toto+json' ||
    typeof envelope.payload !== 'string'
  )
    throw new Error('update_provenance_invalid');
  const statement = attestationSchema.parse(
    JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8')),
  );
  const sha = createHash('sha256').update(bytes).digest('hex');
  const subjects = statement.subject.filter((subject) => subject.name === name);
  if (subjects.length !== 1 || subjects[0]!.digest.sha256 !== sha)
    throw new Error('update_subject_mismatch');
  const source = statement.predicate.buildDefinition.resolvedDependencies.filter(
    (d) => d.uri === `git+https://github.com/${UPDATE_REPOSITORY}@refs/heads/main`,
  );
  if (source.length !== 1) throw new Error('update_source_mismatch');
  return source[0]!.digest.gitCommit;
}
