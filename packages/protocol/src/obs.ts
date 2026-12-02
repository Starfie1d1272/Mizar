import { z } from 'zod';

/** Operator-only bindings; UUID and collection are checked again against OBS on every use. */
export const obsAudioRoleSchema = z.enum(['game', 'remoteCommentary', 'microphone']);
export const obsAudioBindingSchema = z
  .object({
    inputUuid: z.string().min(1).max(256),
    inputKind: z.string().min(1).max(256),
    collection: z.string().min(1).max(256),
    endpoint: z.string().min(1).max(256),
  })
  .strict();
export const obsAudioBindCommandSchema = z
  .object({
    role: obsAudioRoleSchema,
    inputUuid: z.string().min(1).max(256).nullable(),
    revision: z.string().uuid(),
  })
  .strict();
export type ObsAudioRole = z.infer<typeof obsAudioRoleSchema>;
export type ObsAudioBinding = z.infer<typeof obsAudioBindingSchema>;
export type ObsAudioBindCommand = z.infer<typeof obsAudioBindCommandSchema>;
export const obsGameAudioPolicySchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('keep') }).strict(),
  z.object({ mode: z.literal('mute') }).strict(),
  z.object({ mode: z.literal('attenuate'), db: z.number().finite().positive().max(60) }).strict(),
]);
export const obsGameAudioPolicyCommandSchema = z
  .object({ revision: z.string().uuid(), policy: obsGameAudioPolicySchema })
  .strict();
export const obsGameAudioReleaseSchema = z.object({ revision: z.string().uuid() }).strict();
export interface ObsAudioRoutingStatus {
  revision: string;
  endpoint: string;
  collection: string;
  desktop: ObsAudioBinding | null;
  desktopMicrophone?: (ObsAudioBinding & { valid: boolean; name: string | null }) | null;
  mode: 'desktop' | 'independent';
  independentCommentaryDisabled?: boolean;
  bindings: Record<
    ObsAudioRole,
    (ObsAudioBinding & { valid: boolean; name: string | null }) | null
  >;
  candidates: { name: string; kind: string; uuid: string }[];
  findings: string[];
}

/** Local operator output control, never part of the public program projection. */
export const obsOutputCommandSchema = z
  .object({
    output: z.enum(['stream', 'record']),
    action: z.enum(['start', 'stop']),
    expectedRevision: z.string().uuid().nullable(),
  })
  .strict();
export type ObsOutputCommand = z.infer<typeof obsOutputCommandSchema>;
export type ObsOutputKind = ObsOutputCommand['output'];
export type ObsOutputPhase =
  'unknown' | 'idle' | 'starting' | 'active' | 'stopping' | 'reconnecting' | 'paused';
export interface ObsOutputResult {
  readonly action: 'start' | 'stop';
  readonly state: 'accepted' | 'pending' | 'started' | 'stopped' | 'failed' | 'unknown';
  readonly code?: string;
  readonly message?: string;
}
export interface ObsOutputStatus {
  readonly ownedBySession?: boolean;
  readonly result?: ObsOutputResult;
  readonly phase: ObsOutputPhase;
  readonly active: boolean | null;
  readonly pending: 'start' | 'stop' | null;
  readonly revision: string;
  readonly health?: {
    readonly durationMs: number | null;
    readonly bitrateKbps: number | null;
    readonly droppedFrames: number | null;
  };
}
export interface ObsOutputsStatus {
  readonly streamDestination?: 'configured' | 'unconfigured' | 'unknown';
  readonly preparation?: 'checking' | 'cleanup_pending' | null;
  readonly stream: ObsOutputStatus;
  readonly record: ObsOutputStatus;
}

export interface ObsFinding {
  readonly code: string;
  readonly scene?: string;
  readonly message: string;
}

export type ObsPreparationResult =
  | { readonly ok: true; readonly findings: readonly ObsFinding[]; readonly ready: boolean }
  | { readonly ok: false; readonly error: string; readonly message: string };

/** The current or most recent preparation task on GET /local/v1/obs. */
export interface ObsPreparationTaskStatus {
  readonly action: 'ensure' | 'repair' | 'reset';
  readonly running: boolean;
  readonly result: ObsPreparationResult | null;
}

/** OBS log evidence, never a proof of current visible frames or a black-screen root cause. */
export interface ObsCaptureDiagnostic {
  readonly state: 'unknown' | 'needs_attention' | 'reported_success';
  readonly reason:
    | 'access_denied'
    | 'process_open_failed'
    | 'hook_file_locked'
    | 'hook_pending'
    | 'capture_failed'
    | null;
  readonly code: number | null;
  readonly lastFailure: {
    readonly reason: ObsCaptureDiagnostic['reason'];
    readonly code: number | null;
  } | null;
  readonly owner: 'unknown';
}

/** Independent observations for setup guidance. Unknown is never inferred as stopped. */
export interface ObsConnectionFacts {
  readonly executable: 'found' | 'not_found' | 'unknown';
  readonly process: 'running' | 'stopped' | 'unknown';
  readonly listener: 'reachable' | 'refused' | 'unknown';
  readonly authentication: 'accepted' | 'required' | 'rejected' | 'unknown';
  readonly resources: 'ready' | 'needs_configuration' | 'unknown';
}
