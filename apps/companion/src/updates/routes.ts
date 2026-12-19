import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import type { ObsOutputsStatus } from '@mizar/protocol/obs';
import type { ProgramSceneController } from '../program-scenes/controller.js';
import type { createProduction } from '../program-scenes/production.js';
import { UpdateManager, safeCode, updateFailure } from './manager.js';
import type { MulnxTool } from '../orchestration/tool.js';

const AUTO_APPLY_SETTLE_MS = 15_000;
const DRAFT_LEASE_MS = 45_000;
const OBS_PROCESS_CACHE_MS = 10_000;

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
    obsProcessRunning?: () => Promise<boolean>;
    demoActive?: () => boolean;
    mulnx?: () => MulnxTool | undefined;
    autoApplySettleMs?: number;
    now?: () => number;
  },
) {
  const { manager, production, scenes } = options;
  const now = () => options.now?.() ?? Date.now();
  const settleMs = options.autoApplySettleMs ?? AUTO_APPLY_SETTLE_MS;
  let activeReservation: { token: symbol; auto: boolean } | null = null;
  let sawNonPreparation = false;
  let returnSettleUntil = 0;
  let draftLeaseUntil = 0;
  let lastProcessProbe: { at: number; running: boolean | null } | undefined;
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
  const releaseUpdate = (ownerToken?: symbol) => {
    if (ownerToken !== undefined && activeReservation?.token !== ownerToken) return;
    manager.release();
    if (activeReservation !== null) {
      activeReservation = null;
      production.releaseUpdate();
      scenes.setUpdatePending(false);
    }
  };
  const probeObsProcess = async (fresh: boolean): Promise<boolean | null> => {
    if (!options.obsProcessRunning) return null;
    if (!fresh && lastProcessProbe && now() - lastProcessProbe.at < OBS_PROCESS_CACHE_MS) {
      return lastProcessProbe.running;
    }
    const running = await options.obsProcessRunning().catch(() => null);
    lastProcessProbe = { at: now(), running };
    return running;
  };
  const assess = async () => outputBlockReason(await options.obs().catch(() => undefined));
  const assessAutoObs = async (
    cachedObs?: ObsOutputsStatus | undefined,
    hasCachedObs = false,
    freshProcessProbe = true,
  ): Promise<string | null> => {
    const obs = hasCachedObs ? cachedObs : await options.obs().catch(() => undefined);
    const active = outputBlockReason(obs);
    if (active) return active;
    const extraBlock = options.obsExtraBlock?.() ?? null;
    if (extraBlock && !/未确认/.test(extraBlock)) return extraBlock;
    const wsUnknown = autoOutputBlockReason(obs) !== null;
    if (!wsUnknown && extraBlock === null) return null;
    const running = await probeObsProcess(freshProcessProbe);
    if (running === false) return null;
    if (running === true) return extraBlock ?? 'OBS 正在运行但输出状态未确认，暂不自动更新。';
    return extraBlock ?? 'OBS 状态尚未确认，暂不自动更新。';
  };
  const assessAutoApplySession = (includeSelfReservation = false): string | null => {
    const prod = production.get();
    if (prod.mode !== 'preparation') return '正在制播工作台，暂不自动更新。';
    if (!includeSelfReservation) {
      if (prod.canEnter === false) return '当前有进行中的会话或操作，暂不自动更新。';
      if (typeof production.canControl === 'function' && !production.canControl())
        return '当前有进行中的操作，暂不自动更新。';
    }
    if (typeof production.isTrialPending === 'function' && production.isTrialPending())
      return '当前有进行中的试播准备，暂不自动更新。';
    if (options.demoActive?.()) return '当前有进行中的 Demo 试播，暂不自动更新。';
    if (typeof scenes.get === 'function' && scenes.get().preparing !== undefined)
      return '正在切换播出场景，暂不自动更新。';
    if (now() < draftLeaseUntil) return '当前有未保存的赛事或 BP 草稿，暂不自动更新。';
    return null;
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
      autoApplyBlockedReason = assessAutoApplySession() ?? (await assessAutoObs(obs, true, false));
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
      dirty?: unknown;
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
      else if (body?.action === 'draft' && typeof body.dirty === 'boolean')
        draftLeaseUntil = body.dirty ? now() + DRAFT_LEASE_MS : 0;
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
      const obsBlock = await assessAutoObs();
      if (obsBlock) {
        return {
          shouldAutoApply: false,
          version: state.version,
          reason: 'obs_not_idle',
          blockedReason: obsBlock,
        };
      }
      const finalSessionBlock = assessAutoApplySession();
      if (finalSessionBlock) {
        return {
          shouldAutoApply: false,
          version: state.version,
          reason: 'unsafe_session',
          blockedReason: finalSessionBlock,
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
    if (body?.action === 'confirm-exit') {
      const reservation = activeReservation;
      if (!reservation) {
        return reply.code(409).send({ message: '升级预约已失效，请重试。' });
      }
      const isAutoConfirm = reservation.auto || body?.trigger === 'auto';
      const reason = isAutoConfirm
        ? (assessAutoApplySession(true) ?? (await assessAutoObs()))
        : await assess();
      if (reason) {
        releaseUpdate(reservation.token);
        return reply.code(409).send({ message: reason });
      }
      const finalSessionReason = isAutoConfirm ? assessAutoApplySession(true) : null;
      if (finalSessionReason) {
        releaseUpdate(reservation.token);
        return reply.code(409).send({ message: finalSessionReason });
      }
      return { confirmed: true };
    }
    const isAuto = body?.trigger === 'auto';
    let clientDisconnected = false;
    let acquiredPrepare = false;
    let ownedToken: symbol | null = null;
    const cleanupOwned = () => {
      if (ownedToken !== null) {
        const token = ownedToken;
        ownedToken = null;
        releaseUpdate(token);
      } else if (acquiredPrepare) {
        acquiredPrepare = false;
        manager.release();
      }
    };
    const onClose = () => {
      if (!reply.raw.writableEnded) {
        clientDisconnected = true;
        if (ownedToken !== null) cleanupOwned();
      }
    };
    reply.raw.once('close', onClose);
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
        blockedReason = assessAutoApplySession();
        if (blockedReason) throw new Error(blockedReason);
        blockedReason = await assessAutoObs();
        if (blockedReason) throw new Error(blockedReason);
      } else {
        blockedReason = await assess();
        if (blockedReason) throw new Error(blockedReason);
      }
      if (clientDisconnected || reply.raw.destroyed) {
        blockedReason = '宿主连接已断开，升级计划已取消。';
        throw new Error(blockedReason);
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
      acquiredPrepare = true;
      if (isAuto) {
        // Re-check external OBS state after up to 60s of re-auth and file verification.
        blockedReason = await assessAutoObs();
        if (blockedReason) throw new Error(blockedReason);
        // Synchronously re-check mode/settle/session and atomically reserve in one tick.
        syncMode();
        if (now() < returnSettleUntil) {
          blockedReason = '刚返回准备中心，稍后确认空闲后自动更新。';
          throw new Error(blockedReason);
        }
        blockedReason = assessAutoApplySession();
        if (blockedReason) throw new Error(blockedReason);
      }
      if (clientDisconnected || reply.raw.destroyed) {
        blockedReason = '宿主连接已断开，升级计划已取消。';
        throw new Error(blockedReason);
      }
      if (!production.reserveUpdate(isAuto)) {
        blockedReason = isAuto
          ? '当前正在进入工作台或有进行中的操作，暂不自动更新。'
          : '应用正在退出，请等当前操作结束。';
        throw new Error(blockedReason);
      }
      const token = Symbol('update-reservation');
      activeReservation = { token, auto: isAuto };
      ownedToken = token;
      scenes.setUpdatePending(true);
      if (clientDisconnected || reply.raw.destroyed) {
        blockedReason = '宿主连接已断开，升级计划已取消。';
        throw new Error(blockedReason);
      }
      return plan;
    } catch (e) {
      manager.failure('install_plan', e);
      const failure = updateFailure('install_plan', e, '');
      cleanupOwned();
      if (clientDisconnected || reply.raw.destroyed) return reply;
      return reply.code(409).send({
        message: blockedReason ?? `${failure.summary} ${failure.nextStep}`,
      });
    } finally {
      reply.raw.removeListener('close', onClose);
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
      const reservation = activeReservation;
      if (!reservation) return null;
      // shutdown() has already set shuttingDown=true and our own reserveUpdate() set updatePending=true.
      // Only re-check external OBS safety here to avoid blocking our own handoff.
      const reason = reservation.auto ? await assessAutoObs() : await assess();
      if (reason) releaseUpdate(reservation.token);
      return reason;
    },
  };
}
