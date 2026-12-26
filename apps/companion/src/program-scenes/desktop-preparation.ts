// The Companion owns the OBS, game and capture preparation sequence. The
// Desktop accepts only the finite, authenticated native actions below.
import type { FastifyInstance } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { createProduction } from './production.js';

export type DesktopControl = { readonly address: string; readonly token: string };

const id = z.string().regex(/^[a-zA-Z0-9-]{1,64}$/);
const intent = z.object({
  id,
  revision: z.uuid(),
  stage: z.enum(['obs', 'game', 'camera', 'capture']),
  preserve: z.boolean().optional(),
  externalPid: z.number().int().positive().max(0xffffffff).optional(),
  externalCreated: z
    .string()
    .regex(/^\d{1,20}$/)
    .optional(),
  obsOwned: z.boolean().optional(),
  gamePrepared: z.boolean().optional(),
  cameraUncertain: z.boolean().optional(),
});

type Preparation = z.infer<typeof intent>;
type Reply = Record<string, unknown>;
type Transport = (route: string, body?: Reply, timeout?: number) => Promise<Reply>;
type Owner = Pick<
  ReturnType<typeof createProduction>,
  'entered' | 'preparationValid' | 'isPreparationCancelled'
>;

function message(value: unknown, fallback: string) {
  return typeof value === 'string' ? value : fallback;
}
function object(value: unknown): Reply {
  return typeof value === 'object' && value !== null ? (value as Reply) : {};
}
function reason(value: unknown) {
  return value instanceof Error ? value.message : '自动准备未完成，请重试。';
}

function gameOwned(game: Reply, preparationId: string) {
  return game.busy !== true && game.running === true && game.preparationId === preparationId;
}
function gsiReady(view: Reply) {
  return (
    view.detected === true &&
    view.installed === true &&
    view.conflict === false &&
    view.readFailed === false
  );
}

function controlClient(control: DesktopControl, input: Preparation): Transport {
  return async (route, body, timeout = 5000) => {
    const response = await fetch(`http://${control.address}/preparation/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-mizar-native-control': control.token },
      body: JSON.stringify({ id: input.id, ...body }),
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    });
    const value: unknown = await response.json();
    if (!response.ok)
      throw new Error(message(object(value).message, '桌面动作未确认，请稍后核对。'));
    return object(value);
  };
}

async function prepareGame(input: Preparation, native: Transport, check: () => void) {
  const steps: Reply = {};
  const current = await native('game-status');
  if (input.gamePrepared && !gameOwned(current, input.id)) {
    if (
      input.cameraUncertain ||
      current.restartAllowed !== true ||
      current.pending !== false ||
      current.running !== false
    ) {
      throw new Error('原游戏事务、身份或上次运镜请求尚未确认；请结束制作并恢复后重试。');
    }
    steps.resetGame = true;
  }
  let game = await native('game');
  const resuming =
    game.preparationId === input.id &&
    (game.running === true || game.pending === true || game.mulnxLaunchResumable === true);
  if (!resuming) {
    check();
    const target = object((await native('replace-status')).target);
    if (
      !steps.resetGame &&
      input.externalPid !== undefined &&
      (target.pid !== input.externalPid || target.created !== input.externalCreated)
    ) {
      throw new Error('所选游戏实例已变化，请重试。');
    }
    // Never give a previously unconfirmed external game a new grant by observing its PID.
    if (
      target.pid !== undefined &&
      target.managed !== true &&
      (target.pid !== input.externalPid || target.created !== input.externalCreated)
    ) {
      throw new Error('发现未确认的外部游戏，请重新核对后选择。');
    }
    await native(
      'replace',
      {
        revision: input.revision,
        ...(typeof target.pid === 'number'
          ? { externalPid: target.pid, externalCreated: target.created }
          : {}),
      },
      40000,
    );
  }
  check();
  let gsi = await native('gsi-status');
  if (gsi.readFailed === true || gsi.detected !== true) {
    const issues: unknown[] = Array.isArray(gsi.issues) ? gsi.issues : [];
    throw new Error(message(object(issues[0]).message, '无法确认 CS2 安装或 GSI 配置。'));
  }
  game = await native('game');
  if (!gsiReady(gsi) && (game.running === true || game.pending === true))
    throw new Error('CS2 正在运行或启动，GSI 配置保持原样；请结束游戏后重试。');
  if (!gsiReady(gsi)) gsi = await native('gsi', {}, 45000);
  if (!gsiReady(gsi)) throw new Error('GSI 自动配置未完成。');
  steps.gsi = true;
  try {
    check();
    const resume = game.mulnxLaunchResumable === true;
    let launchError: unknown;
    if (resume || (game.running !== true && game.pending !== true)) {
      const mulnx = resume || game.preferMulnx === true;
      const submit = { preserve: input.preserve ?? false, ...(mulnx ? { resume } : {}) };
      try {
        const execution = await native('launch', submit, mulnx ? 180000 : 45000);
        if (execution.result === 'not-found')
          throw new Error('原启动请求无法确认，请退出后重新准备。');
      } catch (error) {
        // Only inspect the existing native session after lost response. No repeat launch.
        launchError = error;
      }
    }
    const deadline = performance.now() + 60_000;
    do {
      check();
      game = await native('game-status');
      if (gameOwned(game, input.id)) return { ...steps, game: true };
      if (launchError && game.pending !== true && game.preparationId !== input.id)
        throw launchError;
      await delay(1000);
    } while (performance.now() < deadline);
    throw new Error('CS2 启动尚未确认，请检查游戏状态后重试。');
  } catch (error) {
    return { ...steps, game: false, message: reason(error) };
  }
}

async function prepareCamera(input: Preparation, native: Transport, check: () => void) {
  const game = await native('game-status');
  if (gameOwned(game, input.id) && game.cameraLeaseReady === true)
    return { camera: true, cameraUncertain: false };
  if (!gameOwned(game, input.id) || game.cameraLeaseReady !== false || input.cameraUncertain)
    return {
      camera: false,
      cameraUncertain: input.cameraUncertain ?? false,
      message: '游戏或上次运镜准备结果没有确认，请完成恢复后重试。',
    };
  check();
  try {
    const outcome = await native('camera', { revision: input.revision }, 60_000);
    if (outcome.state === 'ready') return { camera: true, cameraUncertain: false };
    return {
      camera: false,
      cameraUncertain: outcome.state !== 'not_started',
      message: message(outcome.message, '运镜未准备完成。'),
    };
  } catch (error) {
    // An unknown submission must not be sent again. A later observation of
    // the native lease is the only way to confirm it without operator recovery.
    return { camera: false, cameraUncertain: true, message: reason(error) };
  }
}

function obsCurrent(view: Reply) {
  return (
    view.connection === 'connected' &&
    view.sceneAligned === true &&
    object(view.readiness).ready === true
  );
}
function outputBusy(outputs: Reply) {
  return ['stream', 'record'].some((kind) => {
    const output = object(outputs[kind]);
    return (
      output.active === true ||
      ['starting', 'stopping', 'reconnecting', 'paused'].includes(String(output.phase))
    );
  });
}

async function prepareObs(
  input: Preparation,
  native: Transport,
  local: Transport,
  check: () => void,
) {
  let view = await local('/local/v1/obs');
  if (input.obsOwned && obsCurrent(view)) return { obs: true, obsOwned: true };
  const context = { expectedRevision: input.revision };
  if (view.connection !== 'connected') {
    await local('/operator/obs/use-local-connection', context).catch(() => undefined);
    check();
    view = await local('/local/v1/obs');
  }
  if (view.connection !== 'connected') {
    if (view.connection === 'password_required' || view.connection === 'invalid_password')
      throw new Error('OBS WebSocket 密码未配置或不正确。');
    const target = await local('/operator/obs/launch-target', {});
    if (typeof target.executablePath !== 'string') throw new Error('未找到 OBS 可执行文件。');
    await native('obs-launch', { executable: target.executablePath }, 15_000);
  }
  for (
    let attempt = 0;
    attempt < 30 &&
    (view.connection !== 'connected' ||
      typeof view.streaming !== 'boolean' ||
      typeof view.recording !== 'boolean');
    attempt++
  ) {
    check();
    await delay(1000);
    if ([3, 11].includes(attempt) && view.connection !== 'connected') {
      await local('/operator/obs/use-local-connection', context).catch(() => undefined);
      check();
    }
    view = await local('/local/v1/obs');
  }
  if (view.connection !== 'connected') throw new Error('OBS 未能连接，请检查后重试。');
  const findings: unknown[] = Array.isArray(view.findings) ? view.findings : [];
  if (
    input.obsOwned &&
    (view.sceneAligned !== true ||
      findings.some((item) => object(item).code === 'collection_inactive'))
  )
    throw new Error('OBS 场景已由操作者接管，未自动切换。');
  const observing = outputBusy(await local('/local/v1/obs/outputs'));
  let videoTransaction: string | undefined;
  if (!observing) {
    await local('/operator/obs/video-preflight', context);
    check();
    const prepared = await local('/operator/obs/video-prepare', context);
    if (typeof prepared.transactionId === 'string') videoTransaction = prepared.transactionId;
  }
  try {
    check();
    const prepared = await local(
      '/operator/obs/ensure',
      { ...context, preparationId: input.id },
      240000,
    );
    const blockers: unknown[] = Array.isArray(prepared.blockingFindings)
      ? prepared.blockingFindings
      : [];
    if (blockers.length > 0)
      throw new Error(
        message(object(blockers[0]).message, 'OBS 当前配置尚未确认，请在 OBS 核对。'),
      );
    if (!observing) {
      view = await local('/local/v1/obs');
      if (view.connection !== 'connected' || object(view.readiness).ready !== true)
        throw new Error(message(object(view.readiness).reason, 'OBS 准备状态未确认。'));
    }
    check();
    return { obs: true, obsOwned: true, videoTransaction };
  } catch (error) {
    return { obs: false, videoTransaction, message: reason(error) };
  }
}

function captureError(value: Reply) {
  switch (value.reason) {
    case 'target_unavailable':
      return 'OBS 游戏采集目标不可用，请确认 CS2 窗口已打开，再重试准备。';
    case 'target_ambiguous':
      return 'OBS 检测到多个 CS2 窗口，请关闭多余游戏窗口，再重试准备。';
    case 'source_inactive':
      return 'OBS 游戏采集当前未处于激活场景，请切换到包含游戏采集的场景。';
    case 'zero_size':
    case 'hook_pending':
      return 'OBS 尚未获取到 CS2 游戏画面，请保持游戏窗口开启后重试。';
    case 'hook_failed':
      return 'OBS 游戏捕获钩子异常，请检查 OBS 采集权限后重试。';
    default:
      return 'OBS 游戏捕获未确认，请检查后重试。';
  }
}

async function prepareCapture(input: Preparation, local: Transport, check: () => void) {
  const context = { expectedRevision: input.revision };
  const capture = (since: unknown, transactionId: string | null) =>
    local('/operator/obs/capture-initialization', { ...context, since, transactionId });
  const current = await capture(Date.now(), null);
  if (current.state === 'initialized') return { capture: true };
  if (!(
    current.state === 'waiting' ||
    (current.state === 'unknown' && current.reason === 'target_unavailable')
  ))
    throw new Error(captureError(current));
  let warmup: Reply;
  const warmupDeadline = performance.now() + 60_000;
  do {
    check();
    warmup = await local('/operator/obs/capture-warmup', { ...context, preparationId: input.id });
    if (warmup.state !== 'waiting') break;
    await delay(1000);
  } while (performance.now() < warmupDeadline);
  if (warmup.state === 'waiting')
    throw new Error(
      message(warmup.message, 'OBS 尚未发现可用的 CS2 窗口，请确认游戏已启动，再重试准备。'),
    );
  const transaction = warmup.transactionId;
  if (transaction !== null && typeof transaction !== 'string')
    throw new Error('游戏捕获准备未确认。');
  try {
    const captureDeadline = performance.now() + 60_000;
    let result: Reply = {};
    do {
      check();
      result = await capture(warmup.startedAt, transaction);
      if (result.state === 'initialized') return { capture: true };
      if (result.state === 'failed') break;
      await delay(1000);
    } while (performance.now() < captureDeadline);
    throw new Error(captureError(result));
  } finally {
    if (transaction !== null)
      await local('/operator/obs/capture-warmup-release', { transactionId: transaction });
  }
}

export function registerDesktopPreparationRoutes(
  app: FastifyInstance,
  options: {
    readonly runtimeToken: string;
    readonly desktop: DesktopControl;
    readonly production: Owner;
  },
) {
  app.post(
    '/runtime/desktop-preparation',
    { bodyLimit: 2048, config: { rawBody: false } },
    async (request, reply) => {
      const supplied = request.headers['x-runtime-token'];
      if (
        request.ip !== '127.0.0.1' ||
        request.headers.origin !== undefined ||
        typeof supplied !== 'string' ||
        !/^[a-f0-9]{64}$/.test(supplied) ||
        !/^[a-f0-9]{64}$/.test(options.runtimeToken) ||
        !timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(options.runtimeToken, 'hex'))
      )
        return reply.code(403).send({ error: 'runtime-control-denied' });
      const parsed = intent.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_preparation' });
      const input = parsed.data;
      const validRevision = options.production.preparationValid(input.revision);
      const check = () => {
        if (
          !validRevision() ||
          !options.production.entered(input.id) ||
          options.production.isPreparationCancelled(input.id)
        )
          throw new Error('制作状态已变化或本次准备已取消。');
      };
      const local: Transport = async (url, payload) => {
        for (let attempt = 0; ; attempt++) {
          const response = await app.inject({
            method: payload === undefined ? 'GET' : 'POST',
            url,
            ...(payload === undefined ? {} : { payload }),
            headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' },
            remoteAddress: '127.0.0.1',
          });
          const value = object(response.json());
          if (response.statusCode < 300) return value;
          if (
            url === '/local/v1/obs' &&
            payload === undefined &&
            value.error === 'obs_observation_changed' &&
            attempt < 3
          ) {
            await delay(150);
            continue;
          }
          throw new Error(message(value.message, '制作状态未确认，请重试。'));
        }
      };
      try {
        check();
        const native = controlClient(options.desktop, input);
        switch (input.stage) {
          case 'obs':
            return await prepareObs(input, native, local, check);
          case 'game':
            return await prepareGame(input, native, check);
          case 'camera':
            return await prepareCamera(input, native, check);
          case 'capture':
            return await prepareCapture(input, local, check);
        }
      } catch (error) {
        return { message: reason(error) };
      }
    },
  );
}
