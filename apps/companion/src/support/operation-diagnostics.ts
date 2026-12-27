import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RepeatedDiagnostic } from '../infrastructure/logging/repeated-diagnostic.js';
import { object } from './business-evidence.js';
import { diagnosticValue, type SessionJournal } from '../infrastructure/logging/session-journal.js';

type ControlState = {
  production: unknown;
  program: unknown;
  runtime: unknown;
  hud: unknown;
  match: unknown;
};

export function registerOperationDiagnostics(
  app: FastifyInstance,
  sessionJournal: SessionJournal | undefined,
  readState: () => ControlState,
): () => void {
  const browserOperationId = (value: unknown): string | null =>
    typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
      ? value
      : null;
  const requestEvidence = (request: FastifyRequest) => ({
    requestId: request.id,
    browserOperationId: browserOperationId(request.headers['x-mizar-operation-id']),
    method: request.method,
    route: request.routeOptions.url,
  });
  app.addHook('onRequest', (request, _reply, done) => {
    if (sessionJournal)
      sessionJournal.withRequest(
        {
          requestId: request.id,
          browserOperationId: browserOperationId(request.headers['x-mizar-operation-id']),
          taskId: browserOperationId(request.headers['x-mizar-task-id']),
          parentOperationId: browserOperationId(request.headers['x-mizar-parent-operation-id']),
          attemptId: browserOperationId(request.headers['x-mizar-attempt-id']),
          trigger:
            request.headers['x-mizar-trigger'] === 'user'
              ? 'user'
              : request.headers['x-mizar-trigger'] === 'system'
                ? 'system'
                : 'unattributed',
        },
        done,
      );
    else done();
  });
  const isControl = (request: FastifyRequest) =>
    request.method !== 'GET' &&
    /^(?:\/operator\/|\/runtime\/)/.test(request.routeOptions.url ?? '');
  const renewalRoutes = ['/operator/runtime/observer', '/operator/runtime/camera-session'];
  const isRenewalRoute = (request: FastifyRequest) =>
    request.method === 'POST' && renewalRoutes.includes(request.routeOptions.url ?? '');
  const isPulse = (request: FastifyRequest) =>
    isRenewalRoute(request) && object(request.body).action === 'pulse';
  const renewals = new Map(
    renewalRoutes.map((route) => [
      route,
      {
        last: '',
        failures: new RepeatedDiagnostic((stage, evidence) =>
          sessionJournal?.withSystem(() => sessionJournal?.record(stage, evidence)),
        ),
      },
    ]),
  );
  const readControlEvidence = () => {
    try {
      return readState();
    } catch {
      return { error: 'control_snapshot_unavailable' };
    }
  };
  const recordReceived = (request: FastifyRequest) =>
    sessionJournal?.record('operation_received', {
      ...requestEvidence(request),
      before: readControlEvidence(),
    });
  app.addHook('onRequest', (request, _reply, done) => {
    if (isControl(request) && !isRenewalRoute(request)) recordReceived(request);
    done();
  });
  app.addHook('preHandler', (request, _reply, done) => {
    if (isControl(request) && !isPulse(request)) {
      if (isRenewalRoute(request)) recordReceived(request);
      sessionJournal?.record('operation_begin', {
        ...requestEvidence(request),
        parameters: diagnosticValue(request.body),
        filename: request.headers['x-mizar-filename'],
      });
    }
    done();
  });
  app.addHook('onSend', (request, reply, payload, done) => {
    if (sessionJournal && isControl(request)) {
      let result: unknown = payload;
      if (typeof payload === 'string') {
        try {
          result = JSON.parse(payload);
        } catch {
          result = { bytes: Buffer.byteLength(payload) };
        }
      }
      const renewal = renewals.get(request.routeOptions.url ?? '');
      if (renewal && isPulse(request)) {
        const outcome = object(result);
        const reason =
          typeof outcome.error === 'string'
            ? outcome.error
            : typeof outcome.stopReason === 'string'
              ? outcome.stopReason
              : null;
        const state = {
          httpStatus: reply.statusCode,
          enabled: outcome.enabled !== false,
          active: typeof outcome.active === 'boolean' ? outcome.active : null,
          reason,
        };
        const key = JSON.stringify(state);
        const evidence = { ...requestEvidence(request), ...state };
        if (reply.statusCode >= 400 || outcome.ok !== true || outcome.failed === true) {
          renewal.last = '';
          renewal.failures.record('runtime_renewal_failed', key, evidence);
        } else {
          renewal.failures.clear(state.enabled ? 'runtime_renewal_recovered' : undefined);
          if (key !== renewal.last) sessionJournal.record('runtime_renewal_changed', evidence);
          renewal.last = key;
        }
      } else {
        // Control handoffs, unlike pulses, are retained as individual operations.
        if (renewal) renewal.last = '';
        sessionJournal.record('operation_result', {
          ...requestEvidence(request),
          httpStatus: reply.statusCode,
          result,
          ...(renewal && request.body === undefined ? {} : { after: readControlEvidence() }),
        });
      }
    }
    done(null, payload);
  });
  app.addHook('onResponse', async (request, reply) => {
    if (
      !isPulse(request) &&
      (reply.statusCode >= 400 ||
        (request.method !== 'GET' && request.routeOptions.url?.startsWith('/operator/')))
    )
      request.log.info(
        {
          method: request.method,
          route: request.routeOptions.url,
          res: { statusCode: reply.statusCode },
        },
        'Local operation completed',
      );
  });
  app.addHook('onError', async (request, _reply, error) => {
    if (isPulse(request)) return;
    sessionJournal?.record('request_error', {
      ...requestEvidence(request),
      error,
    });
    request.log.error({ err: error, route: request.routeOptions.url }, 'Local operation failed');
  });
  return () => {
    for (const renewal of renewals.values()) renewal.failures.flush();
  };
}
