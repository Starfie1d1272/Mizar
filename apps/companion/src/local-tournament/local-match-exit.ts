import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { lifecycleErrors, qualificationSchema } from '../match-context/lifecycle-contract.js';
import type { MatchContextController } from '../match-context/controller.js';
import type { ProgramRuntime } from '../runtime/program-runtime.js';

const commandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('prepare') }),
  z.strictObject({ action: z.literal('invalidate') }),
  z.strictObject({ action: z.literal('settle'), qualification: qualificationSchema }),
  z.strictObject({ action: z.literal('confirm'), qualification: qualificationSchema }),
]);

interface ExitWitness {
  readonly matchId: string;
  readonly contextRevision: string;
  readonly productionSession: string;
  readonly sourceGeneration: number;
  readonly receiveSequence: number | null;
  readonly receivedMonotonicMs: number | null;
}

/** Per-run Host authorization only; this is not a second source of game or match state. */
export function registerLocalMatchExitRoutes(
  app: FastifyInstance,
  options: {
    readonly controlToken: string | undefined;
    readonly loopback: boolean;
    readonly controller: MatchContextController;
    readonly runtime: ProgramRuntime;
    readonly eligibleSession: () => boolean;
    readonly isPreparation: () => boolean;
    readonly productionSession: () => string;
  },
) {
  let hostConfirmationRequired = false;
  let pending:
    | {
        readonly ticket: string;
        readonly witness: ExitWitness;
        readonly settled: boolean;
        readonly detached?: boolean;
      }
    | undefined;
  let confirmed: ExitWitness | undefined;
  const witness = (): ExitWitness | undefined => {
    const binding = options.controller.getActiveBinding();
    if (
      !options.eligibleSession() ||
      binding?.origin !== 'local' ||
      binding.localAuthoringMode !== 'standalone'
    )
      return undefined;
    const source = options.runtime.getSnapshot().current.programSource;
    return {
      matchId: binding.context.matchId,
      contextRevision: options.controller.getActiveRevision(),
      productionSession: options.productionSession(),
      sourceGeneration: source.generation,
      receiveSequence: source.lastAccepted?.sequence ?? null,
      receivedMonotonicMs: source.lastAccepted?.receivedMonotonicMs ?? null,
    };
  };
  const matchesIdentity = (expected: ExitWitness, current: ExitWitness | undefined) =>
    current !== undefined &&
    expected.matchId === current.matchId &&
    expected.contextRevision === current.contextRevision &&
    expected.productionSession === current.productionSession &&
    expected.sourceGeneration === current.sourceGeneration;
  const matches = (expected: ExitWitness, current: ExitWitness | undefined) =>
    matchesIdentity(expected, current) &&
    current !== undefined &&
    expected.receiveSequence === current.receiveSequence &&
    expected.receivedMonotonicMs === current.receivedMonotonicMs;
  const requireHostConfirmation = () => {
    hostConfirmationRequired = true;
    pending = undefined;
    confirmed = undefined;
  };

  app.post('/operator/runtime/local-match-exit', { bodyLimit: 2048 }, (request, reply) => {
    const expected = Buffer.from(options.controlToken ?? '');
    const token = request.headers['x-runtime-token'];
    const supplied = Buffer.from(typeof token === 'string' ? token : '');
    if (
      !options.loopback ||
      request.headers.origin !== undefined ||
      expected.length === 0 ||
      supplied.length !== expected.length ||
      !timingSafeEqual(expected, supplied)
    )
      return reply
        .code(lifecycleErrors.runtimeControlDenied.status)
        .send(lifecycleErrors.runtimeControlDenied);
    const parsed = commandSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(lifecycleErrors.exitQualificationInvalid.status).send({
        ...lifecycleErrors.exitQualificationInvalid,
        message: '游戏退出确认请求无效，请通过桌面重新确认。',
      });
    const body = parsed.data;
    if (body.action === 'invalidate') {
      requireHostConfirmation();
      return { ok: true };
    }
    if (body.action === 'prepare') {
      const current = witness();
      requireHostConfirmation();
      if (!current) return { qualification: null };
      pending = { ticket: randomUUID(), witness: current, settled: false };
      return {
        qualification: {
          ticket: pending.ticket,
          matchId: current.matchId,
          contextRevision: current.contextRevision,
        },
      };
    }
    const current = witness();
    if (
      !pending ||
      body.qualification.ticket !== pending.ticket ||
      body.qualification.matchId !== pending.witness.matchId ||
      body.qualification.contextRevision !== pending.witness.contextRevision ||
      !(body.action === 'settle'
        ? !pending.settled &&
          (pending.detached
            ? matches(pending.witness, current)
            : matchesIdentity(pending.witness, current) &&
              (pending.witness.receiveSequence === null ||
                (current?.receiveSequence !== null &&
                  current?.receiveSequence !== undefined &&
                  current.receiveSequence >= pending.witness.receiveSequence &&
                  current.receivedMonotonicMs !== null &&
                  pending.witness.receivedMonotonicMs !== null &&
                  current.receivedMonotonicMs >= pending.witness.receivedMonotonicMs)))
        : matches(pending.witness, current))
    )
      return reply.code(lifecycleErrors.exitQualificationChanged.status).send({
        ...lifecycleErrors.exitQualificationChanged,
        message: '比赛或制作状态已变化，本场收尾未确认。请通过桌面重新关闭游戏并确认。',
      });
    if (body.action === 'settle') {
      pending = { ticket: pending.ticket, witness: current!, settled: true };
      return { ok: true };
    }
    confirmed = pending.witness;
    pending = undefined;
    return { ok: true };
  });

  return {
    requireHostConfirmation,
    sourceDetached: (previousGeneration: number) => {
      const current = witness();
      if (
        pending &&
        !pending.settled &&
        current &&
        current.sourceGeneration === previousGeneration + 1 &&
        matchesIdentity(pending.witness, { ...current, sourceGeneration: previousGeneration })
      ) {
        // The final GSI receive cursor remains readable after the managed sender
        // is fenced. Only this exact source boundary carries the pending proof.
        // Freeze the final cursor at detach. Both settle and confirm reject
        // subsequently accepted untagged/foreign observations.
        if (
          pending.witness.receiveSequence !== null &&
          (current.receiveSequence === null ||
            current.receivedMonotonicMs === null ||
            pending.witness.receivedMonotonicMs === null ||
            current.receiveSequence < pending.witness.receiveSequence ||
            current.receivedMonotonicMs < pending.witness.receivedMonotonicMs)
        )
          return;
        pending = { ...pending, witness: current, detached: true };
      }
    },
    canConfirmLocalExit: () => Boolean(options.controlToken) && witness() !== undefined,
    canReleaseLocalSelection: () => {
      if (!options.isPreparation()) return false;
      const current = witness();
      if (!current) return false;
      return (
        (confirmed !== undefined && matches(confirmed, current)) ||
        (!hostConfirmationRequired && current.receiveSequence === null)
      );
    },
  };
}
