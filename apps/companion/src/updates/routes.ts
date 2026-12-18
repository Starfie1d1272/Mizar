import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import type { ObsOutputsStatus } from '@mizar/protocol/obs';
import type { ProgramSceneController } from '../program-scenes/controller.js';
import type { createProduction } from '../program-scenes/production.js';
import { UpdateManager, safeCode, updateFailure } from './manager.js';
import type { MulnxTool } from '../orchestration/tool.js';

const AUTO_APPLY_SETTLE_MS = 15_000;

function outputBlockReason(obs: ObsOutputsStatus | undefined): string | null {
  const outputs = obs ? [obs.stream, obs.record] : [];
  if (
    outputs.some(
      (output) =>
        output.active === true ||
        output.phase === 'active' ||
        output.phase === 'reconnecting' ||
        output.phase === 'paused',
    )
  )
    return '停止 OBS 推流或录制后可更新。';
  if (
    outputs.some(
      (output) =>
        output.pending !== null || output.phase === 'starting' || output.phase === 'stopping',
    )
  )
    return 'OBS 正在启动或停止输出，请等这次操作结束后安装。';
  return null;
}

function autoOutputBlockReason(obs: ObsOutputsStatus | undefined): string | null {
  if (!obs) return 'OBS 状态尚未确认，暂不自动更新。';
  const active = outputBlockReason(obs);
  if (active) return active;
  if ([obs.stream, obs.record].some((output) => output.active !== false || output.phase !== 'idle'))
    return 'OBS 状态尚未确认，暂不自动更新。';
  return null;
}
export function registerUpdateRoutes(
  app: FastifyInstance,
  options: {
    manager: UpdateManager;
    originPolicy: LocalWebOriginPolicy;
    controlToken: string;
    production: ReturnType<typeof createProduction>;
    scenes: ProgramSceneController;
    obs: () => Promise<ObsOutputsStatus | undefined>;
    obsExtraBlock?: () => string | null;
    demoActive?: () => boolean;
    mulnx?: () => MulnxTool | undefined;
    autoApplySettleMs?: number;
    now?: () => number;
  },
) {
  const { manager, production, scenes } = options;
  const now = () => options.now?.() ?? Date.now();
  const settleMs = options.autoApplySettleMs ?? AUTO_APPLY_SETTLE_MS;
  let updateReserved = false;
  let reservedAuto = false;
  let sawNonPreparation = false;
  let returnSettleUntil = 0;
  const onModeChange = (mode: 'preparation' | 'live' | 'hidden') => {
    if (mode !== 'preparation') {
      sawNonPreparation = true;
      returnSettleUntil = 0;
    } else if (sawNonPreparation) {
      sawNonPreparation = false;
      returnSettleUntil = now() + settleMs;
    }
  };
  const syncMode = () => onModeChange(production.get().mode);
  const releaseUpdate = () => {
    manager.release();
    if (updateReserved) {
      updateReserved = false;
      reservedAuto = false;
      production.releaseUpdate();
      scenes.setUpdatePending(false);
    }
  };
  const assess = async () => outputBlockReason(await options.obs().catch(() => undefined));
  const assessAutoApplySession = (): string | null => {
    const prod = production.get();
    if (prod.mode !== 'preparation') return '正在制播工作台，暂不自动更新。';
    if (prod.canEnter === false) return '当前有进行中的会话或操作，暂不自动更新。';
    if (typeof production.canControl === 'function' && !production.canControl())
      return '当前有进行中的操作，暂不自动更新。';
    if (typeof production.isTrialPending === 'function' && production.isTrialPending())
      return '当前有进行中的试播准备，暂不自动更新。';
    if (options.demoActive?.()) return '当前有进行中的 Demo 试播，暂不自动更新。';
    if (typeof scenes.get === 'function' && scenes.get().preparing !== undefined)
      return '正在切换播出场景，暂不自动更新。';
    return null;
  };
  const assessAutoApplyFromObs = (obs: ObsOutputsStatus | undefined): string | null =>
    assessAutoApplySession() ?? autoOutputBlockReason(obs) ?? options.obsExtraBlock?.() ?? null;
  const assessAutoApply = async (): Promise<string | null> => {
    const sessionBlock = assessAutoApplySession();
    if (sessionBlock) return sessionBlock;
    const obs = await options.obs().catch(() => undefined);
    return autoOutputBlockReason(obs) ?? options.obsExtraBlock?.() ?? null;
  };
  manager.setCanAutoDownload(async () => {
    if (production.get().mode !== 'preparation') return false;
    return (await assess()) === null;
  });
  const publicView = async () => {
    const status = manager.status();
    const tool = options.mulnx?.()?.view();
    let installBlockedReason: string | null = null;
    let autoApplyBlockedReason: string | null = null;
    if (status.staged !== null) {
      const obs = await options.obs().catch(() => undefined);
      installBlockedReason = outputBlockReason(obs);
      autoApplyBlockedReason = assessAutoApplyFromObs(obs);
    }
    return {
      ...status,
      mulnx: tool ?? null,
      installBlockedReason,
      autoApplyBlockedReason,
    };
  };
  app.get('/local/v1/updates', async (_request, reply) =>
    reply.header('cache-control', 'no-store').send(await publicView()),
  );
  app.post('/operator/updates', { bodyLimit: 1024 }, async (request, reply) => {
    if (
      options.originPolicy.mode !== 'loopback' ||
      !checkLocalWebOrigin(options.originPolicy, request.headers.origin).allowed
    )
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    const body = request.body as {
      action?: unknown;
      enabled?: unknown;
    } | null;
    try {
      if (body?.action === 'check') {
        await Promise.allSettled([
          manager.check('manual', 'manual'),
          options.mulnx?.()?.check() ?? Promise.resolve(),
        ]);
      } else if (body?.action === 'download') await manager.download();
      else if (body?.action === 'cancel') await manager.cancel();
      else if (body?.action === 'automatic' && typeof body.enabled === 'boolean')
        await manager.setAutomatic(body.enabled);
      else return reply.code(400).send({ error: 'update_action_invalid' });
      return await publicView();
    } catch (e) {
      manager.failure('operator_action', e);
      return reply
        .code(409)
        .send({ error: safeCode(e), failureDetails: manager.status().failureDetails });
    }
  });
  // Single install-plan endpoint: checks OBS gating and returns the verified package plan.
  app.post('/operator/updates/install-plan', { bodyLimit: 1024 }, async (request, reply) => {
    const expected = Buffer.from(options.controlToken),
      token = request.headers['x-runtime-token'];
    const supplied = Buffer.from(typeof token === 'string' ? token : '');
    if (
      request.headers.origin !== undefined ||
      !expected.length ||
      expected.length !== supplied.length ||
      !timingSafeEqual(expected, supplied)
    )
      return reply.code(403).send({ error: 'update_host_required' });
    const body = request.body as {
      action?: unknown;
      sessionId?: unknown;
      trigger?: unknown;
      expectedVersion?: unknown;
      version?: unknown;
    } | null;
    if (body?.action === 'startup') {
      if (
        typeof body.sessionId !== 'string' ||
        !/^(?:[a-f0-9]{32}-[a-f0-9]{8}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(
          body.sessionId,
        )
      )
        return reply.code(400).send({ error: 'update_action_invalid' });
      manager.desktopStartup(body.sessionId);
      const state = manager.autoApplyState();
      return {
        accepted: true,
        stagedPriority: state.eligible,
        version: state.version,
      };
    }
    if (body?.action === 'auto-status') {
      const state = manager.autoApplyState();
      if (!state.eligible) {
        return {
          shouldAutoApply: false,
          version: state.version,
          reason: state.reason,
          blockedReason: null,
        };
      }
      syncMode();
      if (now() < returnSettleUntil) {
        return {
          shouldAutoApply: false,
          version: state.version,
          reason: 'settling',
          blockedReason: '刚返回准备中心，稍后确认空闲后自动更新。',
        };
      }
      const sessionBlock = assessAutoApplySession();
      if (sessionBlock) {
        return {
          shouldAutoApply: false,
          version: state.version,
          reason: 'unsafe_session',
          blockedReason: sessionBlock,
        };
      }
      const obsBlock = await assessAutoApply();
      if (obsBlock) {
        return {
          shouldAutoApply: false,
          version: state.version,
          reason: 'obs_not_idle',
          blockedReason: obsBlock,
        };
      }
      return {
        shouldAutoApply: true,
        version: state.version,
        reason: null,
        blockedReason: null,
      };
    }
    if (body?.action === 'auto-apply-failed') {
      if (typeof body.version !== 'string')
        return reply.code(400).send({ error: 'update_action_invalid' });
      manager.recordAutoApplyFailure(body.version);
      return { recorded: true };
    }
    if (body?.action === 'release') {
      releaseUpdate();
      return { released: true };
    }
    const isAuto = body?.trigger === 'auto';
    let blockedReason: string | null = null;
    try {
      if (isAuto) {
        syncMode();
        const state = manager.autoApplyState();
        if (!state.eligible) {
          blockedReason = '当前更新暂不满足自动应用条件。';
          throw new Error(blockedReason);
        }
        if (now() < returnSettleUntil) {
          blockedReason = '刚返回准备中心，稍后确认空闲后自动更新。';
          throw new Error(blockedReason);
        }
        blockedReason = await assessAutoApply();
        if (blockedReason) throw new Error(blockedReason);
      } else {
        blockedReason = await assess();
        if (blockedReason) throw new Error(blockedReason);
      }
      const plan = await manager.prepare(
        isAuto
          ? {
              auto: true,
              ...(typeof body?.expectedVersion === 'string'
                ? { expectedVersion: body.expectedVersion }
                : {}),
            }
          : undefined,
      );
      if (isAuto) {
        // Re-check strict safety window after up to 60s of pre-install re-auth and file verification.
        blockedReason = await assessAutoApply();
        if (blockedReason) throw new Error(blockedReason);
      }
      if (!production.reserveUpdate()) {
        blockedReason = '应用正在退出，请等当前操作结束。';
        throw new Error(blockedReason);
      }
      updateReserved = true;
      reservedAuto = isAuto;
      scenes.setUpdatePending(true);
      return plan;
    } catch (e) {
      manager.failure('install_plan', e);
      const failure = updateFailure('install_plan', e, '');
      releaseUpdate();
      return reply.code(409).send({
        message: blockedReason ?? `${failure.summary} ${failure.nextStep}`,
      });
    }
  });
  app.addHook('onListen', () => {
    manager.start();
    return Promise.resolve();
  });
  app.addHook('onClose', () => manager.close());
  return {
    onModeChange,
    beforeStop: async () => {
      if (!updateReserved) return null;
      const reason = reservedAuto ? await assessAutoApply() : await assess();
      if (reason) releaseUpdate();
      return reason;
    },
  };
}
