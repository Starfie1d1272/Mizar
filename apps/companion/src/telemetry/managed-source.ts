import { randomUUID, timingSafeEqual } from 'node:crypto';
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
  z.strictObject({
    action: z.literal('prepare'),
    requestId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9_-]+$/),
    preparationId: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({
    action: z.literal('commit'),
    ticket: z.string().uuid(),
    managedSessionIdentity: identitySchema,
  }),
  z.strictObject({
    action: z.literal('resume'),
    ticket: z.string().uuid(),
    sourceId: z.string().uuid(),
    managedSessionIdentity: identitySchema,
  }),
  z.strictObject({
    action: z.literal('rebind'),
    ticket: z.string().uuid(),
    sourceId: z.string().uuid(),
    managedSessionIdentity: identitySchema,
  }),
  z.strictObject({
    action: z.literal('cancel'),
    ticket: z.string().uuid().optional(),
    requestId: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({
    action: z.literal('retire'),
    phase: z.enum(['prepare', 'settle', 'confirm', 'abort']),
    ticket: z.string().uuid().optional(),
    expectedSourceId: z.string().uuid().optional(),
  }),
]);

type Prepared = {
  ticket: string;
  sourceId: string;
  requestId: string;
  matchId: string | null;
  productionSession: string;
  plan: string | null;
  preparationId?: string;
  identity?: string;
};
type Retirement = {
  ticket: string;
  sourceId: string | null;
  productionSession: string;
  generation: number;
  sequence: number | null;
  settled: boolean;
  expectedSourceId?: string;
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
  },
) {
  let slot: (Prepared & { phase: 'pending' | 'active'; activated: boolean }) | undefined;
  let retirement: Retirement | undefined;
  let completedRetirement: string | undefined;
  const retiredSources = new Set<string>();
  const pendingSlot = () => (slot?.phase === 'pending' ? slot : undefined);
  const activeSlot = () => (slot?.phase === 'active' ? slot : undefined);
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
  const sameOwnerPlan = (item: Prepared) =>
    (binding()?.context.matchId ?? null) === item.matchId && plan() === item.plan;
  const sameSelection = (item: Prepared) =>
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
      request.headers.origin !== undefined ||
      expected.length === 0 ||
      supplied.length !== expected.length ||
      !timingSafeEqual(expected, supplied)
    )
      return reply.code(403).send({ error: 'runtime_control_denied' });
    const parsed = sourceRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'managed_source_invalid' });
    const body = parsed.data;
    const active = activeSlot();
    const pending = pendingSlot();
    const clearDanglingRetirement = () => {
      if (retirement && retirement.sourceId === null && !activeSlot()) retirement = undefined;
    };
    const conflictContext = () => ({
      ...(activeSlot() ? { activeSourceId: activeSlot()!.sourceId } : {}),
      ...(retirement
        ? { retirementTicket: retirement.ticket, retirementSourceId: retirement.sourceId }
        : {}),
    });
    const makeEntry = (
      ticket: string,
      sourceId: string,
      requestId: string,
      phase: 'pending' | 'active',
      activated: boolean,
      identity?: string,
    ) => ({
      ticket,
      sourceId,
      requestId,
      matchId: binding()?.context.matchId ?? null,
      productionSession: options.productionSession(),
      plan: plan(),
      phase,
      activated,
      ...(identity !== undefined ? { identity } : {}),
    });
    if (body.action === 'forget-session') {
      // Only the native Host sends this after verifying game exit. A stale
      // cleanup can never retire a different active/pending source.
      if (slot && slot.sourceId !== body.sourceId)
        return reply.code(409).send({ error: 'managed_retirement_changed' });
      if (retirement) {
        // A legacy local-match qualification is in progress. The caller can
        // keep recovery pending until that path records its final witness.
        if (retirement.sourceId !== body.sourceId)
          return reply.code(409).send({ error: 'managed_retirement_changed' });
        return reply.code(409).send({ error: 'managed_retirement_in_progress' });
      }
      if (active) advanceSourceContinuity();
      retiredSources.add(body.sourceId);
      slot = undefined;
      return { ok: true };
    }
    if (body.action === 'session') {
      clearDanglingRetirement();
      const identity = JSON.stringify(body.managedSessionIdentity);
      if (
        body.preparationId &&
        (!options.preparationEntered?.(body.preparationId) ||
          options.preparationCancelled?.(body.preparationId))
      )
        return reply.code(409).send({ error: 'managed_source_selection_changed' });
      if (retirement || pending || retiredSources.has(body.sourceId))
        return reply
          .code(409)
          .send({ error: 'managed_source_resume_unavailable', ...conflictContext() });
      if (active && (active.sourceId !== body.sourceId || active.identity !== identity))
        return reply
          .code(409)
          .send({ error: 'managed_source_identity_changed', ...conflictContext() });
      // A current matching process is idempotent. Only an explicit rebind may
      // change the match/plan; observing an old process cannot grant a new match.
      if (active && !sameSelection(active) && !body.rebind)
        return reply.code(409).send({ error: 'managed_source_selection_changed' });
      if (!active) advanceIfLiveTelemetrySeen();
      slot = {
        ...makeEntry(
          body.sourceId,
          body.sourceId,
          '',
          'active',
          active?.activated ?? false,
          identity,
        ),
        ...(body.preparationId ? { preparationId: body.preparationId } : {}),
      };
      return { ok: true };
    }
    if (body.action === 'prepare') {
      clearDanglingRetirement();
      if (active || retirement)
        return reply.code(409).send({ error: 'managed_source_not_retired', ...conflictContext() });
      if (pending && pending.requestId !== body.requestId)
        return reply.code(409).send({ error: 'managed_source_pending' });
      slot ??= {
        ...makeEntry(randomUUID(), randomUUID(), body.requestId, 'pending', false),
        ...(body.preparationId ? { preparationId: body.preparationId } : {}),
      };
      if (!sameSelection(slot))
        return reply.code(409).send({ error: 'managed_source_selection_changed' });
      return {
        ticket: slot.ticket,
        sourceId: slot.sourceId,
        gsiUri: `http://127.0.0.1:3000/gsi?source=${slot.sourceId}`,
      };
    }
    if (body.action === 'resume') {
      const currentMatch = binding()?.context.matchId ?? null;
      const identity = JSON.stringify(body.managedSessionIdentity);
      if (active) {
        if (
          active.ticket === body.ticket &&
          active.sourceId === body.sourceId &&
          active.identity === identity &&
          active.matchId === currentMatch
        )
          return { ok: true };
        return reply.code(409).send({ error: 'managed_source_identity_changed' });
      }
      if (pending || retirement || retiredSources.has(body.sourceId))
        return reply
          .code(409)
          .send({ error: 'managed_source_resume_unavailable', ...conflictContext() });
      // The authenticated Host independently verifies PID, creation time, executable and CFG.
      advanceIfLiveTelemetrySeen();
      slot = makeEntry(body.ticket, body.sourceId, '', 'active', true, identity);
      return { ok: true };
    }
    if (body.action === 'rebind') {
      clearDanglingRetirement();
      if (retirement)
        return reply
          .code(409)
          .send({ error: 'managed_retirement_in_progress', ...conflictContext() });
      if (retiredSources.has(body.sourceId))
        return reply.code(409).send({ error: 'managed_source_already_retired' });
      const identity = JSON.stringify(body.managedSessionIdentity);
      if (
        active &&
        (active.sourceId !== body.sourceId || (active.identity && active.identity !== identity))
      )
        return reply
          .code(409)
          .send({ error: 'managed_source_identity_changed', ...conflictContext() });
      if (pending && pending.sourceId !== body.sourceId)
        return reply.code(409).send({ error: 'managed_source_pending' });
      if (!active || active.sourceId !== body.sourceId) advanceIfLiveTelemetrySeen();
      slot = makeEntry(
        body.ticket,
        body.sourceId,
        slot?.requestId ?? '',
        'active',
        active?.activated ?? false,
        identity,
      );
      return { ok: true };
    }
    if (body.action === 'commit') {
      if (retirement)
        return reply
          .code(409)
          .send({ error: 'managed_retirement_in_progress', ...conflictContext() });
      const item = slot?.ticket === body.ticket ? slot : undefined;
      if (!item || !sameSelection(item))
        return reply.code(409).send({ error: 'managed_source_selection_changed' });
      const identity = JSON.stringify(body.managedSessionIdentity);
      if (item.identity && item.identity !== identity)
        return reply.code(409).send({ error: 'managed_source_identity_changed' });
      if (item.phase !== 'active') {
        advanceIfLiveTelemetrySeen();
        item.identity = identity;
        item.phase = 'active';
      }
      return { ok: true };
    }
    if (body.action === 'cancel') {
      if (!body.ticket && !body.requestId)
        return reply.code(400).send({ error: 'managed_source_invalid' });
      if (pending && (pending.ticket === body.ticket || pending.requestId === body.requestId))
        slot = undefined;
      else if (active && (active.ticket === body.ticket || active.requestId === body.requestId))
        return reply.code(409).send({ error: 'managed_source_already_active' });
      return { ok: true };
    }
    if (body.phase === 'prepare') {
      if (
        body.expectedSourceId &&
        (slot?.sourceId ?? body.expectedSourceId) !== body.expectedSourceId
      )
        return reply.code(409).send({ error: 'managed_retirement_changed' });
      if (retirement) {
        const currentSource = active?.sourceId ?? null;
        if (
          retirement.productionSession === options.productionSession() &&
          retirement.sourceId === currentSource
        ) {
          if (
            body.expectedSourceId &&
            retirement.expectedSourceId &&
            retirement.expectedSourceId !== body.expectedSourceId
          )
            return reply.code(409).send({ error: 'managed_retirement_changed' });
          const current = source();
          if (current.generation !== retirement.generation)
            retirement = {
              ...retirement,
              generation: current.generation,
              sequence: current.lastAccepted?.sequence ?? null,
              settled: false,
            };
          if (body.expectedSourceId) retirement.expectedSourceId ??= body.expectedSourceId;
          return { ticket: retirement.ticket };
        }
      }
      const current = source();
      retirement = {
        ticket: randomUUID(),
        sourceId: active?.sourceId ?? null,
        productionSession: options.productionSession(),
        generation: current.generation,
        sequence: current.lastAccepted?.sequence ?? null,
        settled: false,
        ...(body.expectedSourceId ? { expectedSourceId: body.expectedSourceId } : {}),
      };
      return { ticket: retirement.ticket };
    }
    if (body.phase === 'abort') {
      if (!body.ticket) return reply.code(400).send({ error: 'managed_source_invalid' });
      if (body.ticket === completedRetirement) return { ok: true };
      if (retirement && retirement.ticket !== body.ticket)
        return reply.code(409).send({ error: 'managed_retirement_changed' });
      retirement = undefined;
      return { ok: true };
    }
    if (body.ticket && body.ticket === completedRetirement) return { ok: true };
    if (
      !retirement ||
      retirement.ticket !== body.ticket ||
      retirement.productionSession !== options.productionSession() ||
      retirement.sourceId !== (active?.sourceId ?? null)
    )
      return reply.code(409).send({ error: 'managed_retirement_changed' });
    const current = source();
    if (body.phase === 'settle') {
      retirement = {
        ...retirement,
        generation: current.generation,
        sequence: current.lastAccepted?.sequence ?? null,
        settled: true,
      };
      return { ok: true };
    }
    if (
      !retirement.settled ||
      retirement.generation !== current.generation ||
      retirement.sequence !== (current.lastAccepted?.sequence ?? null)
    )
      return reply.code(409).send({ error: 'managed_retirement_changed' });
    const retiredId = active?.sourceId ?? retirement.sourceId;
    if (retiredId) {
      retiredSources.add(retiredId);
      advanceSourceContinuity();
    }
    slot = undefined;
    retirement = undefined;
    completedRetirement = body.ticket;
    return { ok: true };
  });
  return {
    classify(sourceId: string | undefined): 'managed' | 'external' | 'drop' {
      const active = activeSlot();
      if (sourceId !== undefined)
        return active?.sourceId === sourceId &&
          (active.ticket !== active.sourceId || sameSelection(active))
          ? 'managed'
          : 'drop';
      return active ? 'drop' : 'external';
    },
    confirmFirstObservation(sourceId: string): void {
      const active = activeSlot();
      if (active?.sourceId === sourceId) active.activated = true;
    },
  };
}
