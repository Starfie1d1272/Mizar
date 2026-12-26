import { diagnosticValue } from '../infrastructure/logging/session-journal.js';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_LOCAL_BP_MAP_POOL, LOCAL_BP_MAP_CATALOG } from '@mizar/core/projection';
import { bpWorkspaceSchema, localBpDraftSchema } from '@mizar/protocol/bp';
import type { MatchContextController } from '../match-context/index.js';
import {
  bpAuthoringDraftFromBinding,
  createLocalBpManifest,
  localBpDraftFromBinding,
} from './local-draft.js';
import { localAuthoringMode } from '../match-context/lkg-store.js';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import { toMatchDocumentV1 } from '../rivalhub/contract/index.js';
import type { MatchDocumentV1 } from '@mizar/core/match-context';
import type { LocalTournamentStore } from '../local-tournament/local-tournament-store.js';
import type { ProjectionCoordinator } from '../projections/projection-coordinator.js';
import type { BpDemoStateController } from './demo-state.js';

function canMutate(policy: LocalWebOriginPolicy, origin: string | undefined): boolean {
  return policy.mode === 'loopback' && checkLocalWebOrigin(policy, origin).allowed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function registerBpWorkspaceRoutes(
  app: FastifyInstance,
  options: {
    readonly originPolicy: LocalWebOriginPolicy;
    readonly controller: MatchContextController | null;
    readonly projections: ProjectionCoordinator;
    readonly demoState: BpDemoStateController;
    readonly localTournamentStore?: LocalTournamentStore;
  },
) {
  app.get('/local/v1/bp-workspace', (_request, reply) => {
    const binding = options.controller?.getActiveBinding();
    const pending = options.controller?.getPendingOnlineCandidate();
    const eventRules =
      binding === undefined || !options.localTournamentStore?.getAvailability().available
        ? undefined
        : options.localTournamentStore
            ?.getSnapshot()
            .events.find((event) => event.eventId === binding.context.competition?.competitionId)
            ?.bo3Rules;
    const publicSource =
      binding?.origin === 'online'
        ? 'online'
        : binding?.origin === 'local'
          ? 'local'
          : binding?.origin === 'fixture'
            ? 'fixture'
            : binding?.origin === 'cache'
              ? 'cache'
              : 'none';
    const assessment = options.projections.getBpAssessment();
    const match =
      binding === undefined
        ? null
        : {
            competition: binding.context.competition?.name,
            stage: binding.context.stageLabel ?? binding.context.stage,
            format: binding.context.format,
            entrants: {
              a: {
                name: binding.context.entrants.a.name,
                logoUrl: binding.context.entrants.a.logoUrl,
              },
              b: {
                name: binding.context.entrants.b.name,
                logoUrl: binding.context.entrants.b.logoUrl,
              },
            },
          };
    const response = bpWorkspaceSchema.parse({
      schemaVersion: 'mizar.bp-workspace.v5',
      demo: { active: options.demoState.getState() },
      source: publicSource,
      authoringMode: localAuthoringMode(binding) ?? 'standalone',
      contextRevision: options.controller?.getActiveRevision() ?? 'unavailable',
      freshness: binding?.freshness ?? 'none',
      readiness:
        binding === undefined
          ? 'unbound'
          : binding.context.veto.length === 0
            ? 'missing'
            : assessment.readiness,
      match,
      authoringDraft:
        binding === undefined ? null : bpAuthoringDraftFromBinding(binding, eventRules),
      localDraft: binding === undefined ? null : localBpDraftFromBinding(binding, eventRules),
      pendingRivalhub:
        pending === undefined
          ? null
          : {
              revision: pending.revision,
              competition: pending.binding.context.competition?.name,
              stage: pending.binding.context.stageLabel ?? pending.binding.context.stage,
              format: pending.binding.context.format,
              entrants: {
                a: { name: pending.binding.context.entrants.a.name },
                b: { name: pending.binding.context.entrants.b.name },
              },
            },
      mapPoolOptions: LOCAL_BP_MAP_CATALOG,
      defaultMapPool: DEFAULT_LOCAL_BP_MAP_POOL,
    });
    return reply.header('cache-control', 'no-store').send(response);
  });

  app.post('/operator/bp-local-save', { bodyLimit: 65_536 }, async (request, reply) => {
    if (!canMutate(options.originPolicy, request.headers.origin))
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    if (options.controller === null)
      return reply
        .code(503)
        .send({ error: 'bp_authoring_unavailable', message: '本地 BP 保存服务尚未启动。' });
    const body = request.body;
    if (!isRecord(body) || typeof body.expectedContextRevision !== 'string' || !('draft' in body))
      return reply
        .code(400)
        .send({ error: 'invalid_bp_draft_command', message: '本地 BP 信息格式有误。' });
    const parsed = localBpDraftSchema.safeParse(body.draft);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: 'bp_draft_invalid', message: '本地 BP 信息格式有误，请检查填写内容。' });
    if (body.expectedContextRevision !== options.controller.getActiveRevision())
      return reply.code(409).send({
        error: 'bp_context_conflict',
        message: '比赛上下文已更新，请核对后再保存。',
      });
    const activeBinding = options.controller.getActiveBinding();
    if (activeBinding && localAuthoringMode(activeBinding) !== 'standalone')
      return reply.code(409).send({
        error: 'bp_website_readonly',
        message: '网站比赛的 BP 请在网站修改，Mizar 会自动同步。',
      });
    if (options.localTournamentStore && !options.localTournamentStore.getAvailability().available)
      return reply.code(503).send({
        error: 'local_tournament_unavailable',
        reason: options.localTournamentStore.getAvailability().reason,
        message: '本地赛事资料库无法读取，原文件已保留。请修复后重新加载。',
      });
    const eventRules =
      activeBinding === undefined
        ? undefined
        : options.localTournamentStore
            ?.getSnapshot()
            .events.find(
              (event) => event.eventId === activeBinding.context.competition?.competitionId,
            )?.bo3Rules;
    const draft = {
      ...parsed.data,
      bo3Rules:
        parsed.data.bo3Rules ??
        (activeBinding && bpAuthoringDraftFromBinding(activeBinding, eventRules).bo3Rules),
    };
    const compiled = createLocalBpManifest(draft, activeBinding);
    if (!compiled.ok)
      return reply.code(400).send({ error: compiled.code, message: compiled.message });
    const active = options.controller.getActiveBinding();
    if (
      options.localTournamentStore !== undefined &&
      (active === undefined ||
        (active.origin === 'local' && active.localAuthoringMode === 'standalone'))
    ) {
      try {
        const prior = active?.context as MatchDocumentV1 | undefined;
        const document = {
          ...toMatchDocumentV1(compiled.manifest),
          mapPool: parsed.data.mapPool,
          roundLabel: prior?.roundLabel ?? null,
          matchLabel: prior?.matchLabel ?? null,
          stakesLabel: prior?.stakesLabel ?? null,
        };
        await options.controller.saveCurrentLocalMatch(
          options.localTournamentStore,
          document,
          body.expectedContextRevision,
          active === undefined
            ? { create: true, ...(draft.bo3Rules ? { bo3Rules: draft.bo3Rules } : {}) }
            : {},
        );
        return { ok: true, message: '本地 BP 已保存。' };
      } catch (error) {
        request.log.warn(
          { stage: 'control_failure', error: diagnosticValue(error) },
          'Product control failed',
        );
        if (error instanceof Error && error.message === 'local_context_conflict')
          return reply
            .code(409)
            .send({ error: 'bp_context_conflict', message: '比赛上下文已更新，请核对后再保存。' });
        return reply.code(400).send({ error: 'bp_save_failed', message: '本地 BP 保存失败。' });
      }
    }
    const result = await options.controller.selectLocalMatch(
      compiled.manifest,
      body.expectedContextRevision,
    );
    if (!result.ok) {
      const stale = result.diagnostics.some((diagnostic) => diagnostic.code === 'selection_stale');
      const identityConflict = result.diagnostics.some(
        (diagnostic) => diagnostic.code === 'local_identity_mismatch',
      );
      const persistenceFailed = result.diagnostics.some(
        (diagnostic) => diagnostic.code === 'lkg_persistence_failed',
      );
      return reply.code(stale || identityConflict ? 409 : persistenceFailed ? 500 : 400).send({
        error: stale
          ? 'bp_context_conflict'
          : identityConflict
            ? 'bp_identity_conflict'
            : persistenceFailed
              ? 'bp_save_failed'
              : 'bp_draft_invalid',
        message: stale
          ? '比赛上下文已更新，请核对后再保存。'
          : identityConflict
            ? '当前比赛身份已改变，请重新载入 BP 工作台。'
            : persistenceFailed
              ? '保存失败，当前 BP 保持不变。'
              : '本地 BP 无法转换为有效比赛上下文。',
      });
    }
    return { ok: true, message: '本地 BP 已保存。' };
  });

  app.post('/operator/bp-rivalhub', { bodyLimit: 4096 }, async (request, reply) => {
    if (!canMutate(options.originPolicy, request.headers.origin))
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    if (options.controller === null)
      return reply
        .code(503)
        .send({ error: 'rivalhub_unavailable', message: 'RivalHub 来源尚未接入。' });
    const body = request.body;
    if (
      !isRecord(body) ||
      typeof body.expectedContextRevision !== 'string' ||
      typeof body.expectedPendingRevision !== 'string'
    )
      return reply.code(400).send({ error: 'invalid_bp_source_command' });
    const result = await options.controller.activatePendingOnlineMatch(
      body.expectedContextRevision,
      body.expectedPendingRevision,
    );
    if (!result.ok) {
      const persistenceFailed = result.diagnostics.some(
        (diagnostic) => diagnostic.code === 'lkg_persistence_failed',
      );
      return reply.code(persistenceFailed ? 500 : 409).send({
        error: persistenceFailed ? 'bp_source_save_failed' : 'bp_source_unavailable',
        message: persistenceFailed
          ? '无法安全切回 RivalHub BP，本地比赛保持不变。'
          : 'RivalHub BP 尚未就绪，当前比赛保持不变。',
      });
    }
    return { ok: true, message: '已切回 RivalHub BP。' };
  });
}
