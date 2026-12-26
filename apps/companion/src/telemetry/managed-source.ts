import { timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { seriesCheckpointIdentity } from '@mizar/core/series-progress';
import type { MatchContextController } from '../match-context/controller.js';
import type { ProgramCommitResult, ProgramRuntime } from '../runtime/program-runtime.js';

const identitySchema = z.strictObject({
  pid: z.number().int().positive(),
  created: z.string().regex(/^\d+$/),
  executable: z.string().min(1).max(32768),
});
const sourceRequest = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('forget-session'),
    sourceId: z.string().uuid(),
  }),
  z.strictObject({
    action: z.literal('session'),
    sourceId: z.string().uuid(),
    managedSessionIdentity: identitySchema,
    preparationId: z.string().min(1).max(64).optional(),
    rebind: z.boolean().default(false),
  }),
]);

type ManagedSession = {
  sourceId: string;
  matchId: string | null;
  productionSession: string;
  plan: string | null;
  preparationId?: string;
  identity: string;
};

/** Host-authenticated source lifecycle; the GSI installation token remains the authenticator. */
export function registerManagedSourceRoutes(
  app: FastifyInstance,
  options: {
    controlToken: string | undefined;
    loopback: boolean;
    controller: MatchContextController | null;
    runtime: ProgramRuntime;
    productionSession: () => string;
    preparationCancelled?: (id: string) => boolean;
    preparationEntered?: (id: string) => boolean;
    onRuntimeCommit: (result: ProgramCommitResult) => void;
    onSessionBound?: () => void;
    onSessionDetached?: (generation: number) => void;
  },
) {
  let active: ManagedSession | undefined;
  const retiredSources = new Set<string>();
  const binding = () => options.controller?.getActiveBinding();
  const source = () => options.runtime.getCurrentState().programSource;
  const advanceSourceContinuity = () => {
    const at = { monotonicMs: performance.now(), utc: new Date().toISOString() };
    const genResult = options.runtime.advanceProgramSourceGeneration(at);
    options.onRuntimeCommit(genResult);
    if (options.runtime.getCurrentState().map.epoch > 0) {
      const mapResult = options.runtime.resetMapExecution('restore', at);
      options.onRuntimeCommit(mapResult);
    }
  };
  const advanceIfLiveTelemetrySeen = () => {
    const current = source();
    if (
      current.lastAccepted !== undefined &&
      current.lastAccepted.generation === current.generation
    ) {
      advanceSourceContinuity();
    }
  };
  const plan = () =>
    binding() ? JSON.stringify(seriesCheckpointIdentity(binding()!.context)) : null;
  const sameOwnerPlan = (item: ManagedSession) =>
    (binding()?.context.matchId ?? null) === item.matchId && plan() === item.plan;
  const sameSelection = (item: ManagedSession) =>
    sameOwnerPlan(item) &&
    options.productionSession() === item.productionSession &&
    (!item.preparationId || !options.preparationCancelled?.(item.preparationId));
  app.post('/operator/runtime/managed-source', { bodyLimit: 65536 }, (request, reply) => {
    const expected = Buffer.from(options.controlToken ?? '');
    const supplied = Buffer.from(
      typeof request.headers['x-runtime-token'] === 'string'
        ? request.headers['x-runtime-token']
        : '',
    );
    if (
      !options.loopback ||
      request.ip !== '127.0.0.1' ||
      request.headers.origin !== undefined ||
      request.headers['sec-fetch-site'] !== undefined ||
      expected.length === 0 ||
      supplied.length !== expected.length ||
      !timingSafeEqual(expected, supplied)
    )
      return reply.code(403).send({ error: 'runtime_control_denied' });
    const parsed = sourceRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'managed_source_invalid' });
    const body = parsed.data;
    if (body.action === 'forget-session') {
      // Only the native Host sends this after verifying game exit. A stale
      // cleanup can never retire a different active source.
      if (active && active.sourceId !== body.sourceId)
        return reply.code(409).send({ error: 'managed_retirement_changed' });
      if (active) {
        const generation = source().generation;
        const sameOwner = sameSelection(active);
        // Block any late tagged frame before publishing the source boundary.
        active = undefined;
        retiredSources.add(body.sourceId);
        advanceSourceContinuity();
        if (sameOwner) options.onSessionDetached?.(generation);
        else options.onSessionBound?.();
      } else {
        retiredSources.add(body.sourceId);
      }
      return { ok: true };
    }
    const identity = JSON.stringify(body.managedSessionIdentity);
    if (
      body.preparationId &&
      (!options.preparationEntered?.(body.preparationId) ||
        options.preparationCancelled?.(body.preparationId))
    )
      return reply.code(409).send({ error: 'managed_source_selection_changed' });
    if (retiredSources.has(body.sourceId))
      return reply.code(409).send({ error: 'managed_source_already_retired' });
    if (active && (active.sourceId !== body.sourceId || active.identity !== identity))
      return reply.code(409).send({ error: 'managed_source_identity_changed' });
    // A current matching process is idempotent. Only an explicit rebind may
    // change the match/plan; observing an old process cannot grant a new match.
    if (active && !sameSelection(active) && !body.rebind)
      return reply.code(409).send({ error: 'managed_source_selection_changed' });
    if (!active || !sameSelection(active)) options.onSessionBound?.();
    const replacing = !active;
    active = {
      sourceId: body.sourceId,
      matchId: binding()?.context.matchId ?? null,
      productionSession: options.productionSession(),
      plan: plan(),
      identity,
      ...(body.preparationId ? { preparationId: body.preparationId } : {}),
    };
    if (replacing) advanceIfLiveTelemetrySeen();
    return { ok: true };
  });
  return {
    classify(sourceId: string | undefined): 'managed' | 'external' | 'drop' {
      if (sourceId !== undefined)
        return active?.sourceId === sourceId && sameSelection(active) ? 'managed' : 'drop';
      return active ? 'drop' : 'external';
    },
  };
}
