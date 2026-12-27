import { isDocumentDiagnosticEvent } from '@mizar/protocol';
import type { FastifyInstance } from 'fastify';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import type { ProgramChatNativeInput } from '../program-chat/native-input.js';
import type { ProjectionBundle } from '../projections/projection-coordinator.js';
import type { ProductRuntime } from '../runtime/product-runtime.js';
import type { WorkspaceObserver } from '../telemetry/observer-workspace.js';
import type { PerformanceWindow } from '../infrastructure/logging/performance-window.js';
import { registerRuntimeEvidence } from './runtime-evidence.js';
import type { BusinessJournal } from './business-journal.js';
import { registerSupportRoutes } from './routes.js';
import type { SessionJournal } from '../infrastructure/logging/session-journal.js';
import { closeSupportEvidence } from './shutdown.js';

export function registerSupportRuntime(
  app: FastifyInstance,
  options: {
    evidence: Omit<
      Parameters<typeof registerRuntimeEvidence>[1],
      'sessionJournal' | 'performanceContext' | 'readNativeHealth'
    >;
    businessJournal: BusinessJournal | undefined;
    supportLogsDirectory: string | undefined;
    product: ProductRuntime | undefined;
    endpoint: string | undefined;
    endpointSource: string | undefined;
    fetch: typeof fetch | undefined;
    obs: () => Promise<unknown>;
    obsOutputActive?: () => boolean | null;
    obsAudioDiagnostics: () => Promise<unknown>;
    program: () => unknown;
    gsiConfigured: boolean;
    productStatus: () => unknown;
    workspaceObserver: WorkspaceObserver | undefined;
    originPolicy: LocalWebOriginPolicy;
    sessionJournal: SessionJournal | undefined;
    performanceContext: PerformanceWindow | undefined;
    flushOperationDiagnostics: () => void;
    recordConfiguration: () => Promise<void>;
    nativeSource: ProgramChatNativeInput | undefined;
    projection: () => ProjectionBundle;
  },
) {
  const { sessionJournal, performanceContext, flushOperationDiagnostics, recordConfiguration } =
    options;
  const { runtimeObservation, getDebugResponse, runtimeSummary, recorder, delivery, readHosts } =
    registerRuntimeEvidence(app, {
      ...options.evidence,
      sessionJournal,
      performanceContext,
      readNativeHealth: () => options.nativeSource?.health() ?? null,
    });
  app.post('/debug/control-event', { bodyLimit: 32 * 1024 }, async (request, reply) => {
    if (
      !checkLocalWebOrigin(options.originPolicy, request.headers.origin).allowed ||
      options.originPolicy.mode !== 'loopback'
    )
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    const body = request.body;
    if (!isDocumentDiagnosticEvent(body))
      return reply.code(400).send({ error: 'document_event_invalid' });
    if (!sessionJournal) return reply.code(503).send({ error: 'diagnostic_writer_unavailable' });
    await sessionJournal.recordDocumentCommitted(body);
    const obsOutputActive = options.obsOutputActive?.() ?? null;
    const browserPerformance = body.evidence as { activeSourceAnomalies?: number } | null;
    if (
      body.kind === 'browser_error' ||
      body.kind === 'browser_unhandled_rejection' ||
      (body.kind === 'browser_performance' &&
        obsOutputActive === true &&
        Number(browserPerformance?.activeSourceAnomalies) > 0)
    )
      performanceContext?.trigger('browser_anomaly', {
        operation: body.kind,
        observedAt: body.observedAt,
        browserDocumentId: body.producerRunId,
        contextCapturedAt: new Date().toISOString(),
        obsOutputActive,
        originalEvidence: body.evidence,
      });
    return reply.code(204).send();
  });
  const unsubscribeObserverEvidence = options.workspaceObserver?.subscribeEvidence((evidence) =>
    sessionJournal?.record('observer_attempt_terminal', evidence),
  );
  registerSupportRoutes(app, {
    originPolicy: options.originPolicy,
    logsDirectory: options.supportLogsDirectory,
    endpoint: options.endpoint,
    fetch: options.fetch,
    appVersion: options.product?.appVersion ?? 'unknown',
    journalHealth: () => sessionJournal?.health() ?? null,
    flush: async () => {
      flushOperationDiagnostics();
      await recordConfiguration();
      await performanceContext?.flush();
      await sessionJournal?.flush();
    },
    snapshot: async () => ({
      app: options.product && {
        appVersion: options.product.appVersion,
        gitSha: options.product.gitSha,
        artifactSha256: options.product.artifactSha256,
      },
      obs: await options.obs().catch(() => null),
      obsAudio: await options.obsAudioDiagnostics().catch(() => null),
      program: options.program(),
      runtime: runtimeSummary(),
      hosts: readHosts(),
      recorder: recorder.getHealth(),
      delivery: delivery(),
      observer: options.workspaceObserver?.view() ?? null,
      gsiConfigured: options.gsiConfigured,
      performance: performanceContext?.snapshot() ?? null,
      projection: (() => {
        const { operator, program, identity } = options.projection();
        return {
          map: operator.runtime.mapName,
          matchContext: operator.matchContext.freshness,
          identity: identity.state,
          binding: program.series?.bindingState ?? null,
          series: operator.seriesProgress ?? null,
          telemetry: operator.runtime.telemetryFreshness,
        };
      })(),
      productStatus: options.productStatus(),
    }),
  });

  return {
    runtimeObservation,
    getDebugResponse,
    close: (closeDiagnostic: Parameters<typeof closeSupportEvidence>[1]) =>
      closeSupportEvidence(
        {
          closeNativeSource: () => options.nativeSource?.close(),
          performanceContext,
          unsubscribeObserver: unsubscribeObserverEvidence,
          flushOperationDiagnostics,
          sessionJournal,
        },
        closeDiagnostic,
      ),
  };
}
