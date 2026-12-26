import type { FastifyInstance, FastifyReply } from 'fastify';
import { z, ZodError } from 'zod';
import { broadcastProfileSchema, fallbackHudPauseVisual } from '@mizar/broadcast-config';
import {
  checkLocalWebOrigin,
  isLoopbackHostHeader,
  type LocalWebOriginPolicy,
} from '../local-web/origin-policy.js';
import type { createProfileRuntime } from './profile-runtime.js';

const selection = z.strictObject({
  id: z.uuid(),
  revision: z.string().min(1).max(200),
});
const apply = selection.extend({ activeRevision: z.string().min(1).max(200) });
const save = z.strictObject({
  profile: broadcastProfileSchema,
  expectedRevision: z.string().min(1).max(200).nullable(),
});
export type ProfileRuntime = ReturnType<typeof createProfileRuntime>;

export function profileFailure(error: unknown, reply: FastifyReply) {
  if (error instanceof ZodError) return reply.code(400).send({ error: 'invalid_request' });
  const code = error instanceof Error ? error.message : '';
  if (code === 'revision_conflict')
    return reply.code(409).send({ error: code, message: '方案已更新，请刷新后重试。' });
  if (code === 'camera_identity_unavailable')
    return reply
      .code(503)
      .send({ error: code, message: '旧运镜配置仍保留。请准备运镜工具后重新打开 Mizar。' });
  if (code === 'dependency_unavailable')
    return reply
      .code(503)
      .send({ error: code, message: '旧素材仍保留。请检查素材是否完整后重新打开 Mizar。' });
  if (code === 'broadcast_activation_not_saved')
    return reply.code(503).send({
      error: code,
      message: '本次应用已影响当前播出，但未能保存为启动快照。请核对本机存储。',
    });
  if (code === 'preset_missing')
    return reply.code(404).send({ error: code, message: '找不到这份方案。' });
  if (code === 'broadcast_migration_startup_pending')
    return reply
      .code(503)
      .send({ error: code, message: '正在确认新版启动。若等待后仍无法保存，请重新打开 Mizar。' });
  if (['production_busy', 'broadcast_apply_superseded', 'resource_deleting'].includes(code))
    return reply
      .code(409)
      .send({ error: code, message: '制作状态或素材已变化，请确认当前状态后重试。' });
  return reply
    .code(503)
    .send({ error: 'broadcast_config_unavailable', message: '方案暂未保存，请检查本机制播服务。' });
}

export function registerProfileRoutes(
  app: FastifyInstance,
  runtime: ProfileRuntime,
  policy: LocalWebOriginPolicy,
) {
  const { store } = runtime;
  const allowed = (origin: string | undefined) =>
    policy.mode === 'loopback' && checkLocalWebOrigin(policy, origin).allowed;
  app.get('/local/v1/broadcast-display-config', (_request, reply) => {
    if (!runtime.ready) return reply.code(503).send({ error: 'broadcast_config_unavailable' });
    const { resolved, revision } = runtime.display();
    const fallback = fallbackHudPauseVisual(resolved.hud);
    if (!runtime.displayAvailable) reply.header('x-mizar-program-status', 'dependency_missing');
    if (fallback.reason) reply.header('x-mizar-hud-fallback', fallback.reason);
    return reply.header('cache-control', 'no-store').send({
      activeRevision: revision,
      hud: fallback.hud,
      program: resolved.program,
    });
  });
  app.get('/local/v1/broadcast-profiles', (request, reply) => {
    if (
      policy.mode !== 'loopback' ||
      !isLoopbackHostHeader(request.headers.host) ||
      (request.headers.origin !== undefined && !allowed(request.headers.origin)) ||
      request.headers['sec-fetch-site'] === 'cross-site'
    )
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    if (!runtime.ready) return reply.code(503).send({ error: 'broadcast_config_unavailable' });
    return reply
      .header('cache-control', 'no-store')
      .send({ ...store.view, templates: runtime.templates() });
  });
  app.post(
    '/operator/broadcast-profiles/save',
    { bodyLimit: 4 * 1024 * 1024 },
    async (request, reply) => {
      if (!allowed(request.headers.origin))
        return reply.code(403).send({ error: 'operator_forbidden' });
      try {
        const { profile, expectedRevision } = save.parse(request.body);
        if (runtime.templates().some((template) => template.id === profile.id))
          return reply.code(400).send({ error: 'invalid_request', message: '请先复制内置方案。' });
        return await store.save(profile, expectedRevision);
      } catch (error) {
        return profileFailure(error, reply);
      }
    },
  );
  app.post('/operator/broadcast-profiles/delete', async (request, reply) => {
    if (!allowed(request.headers.origin))
      return reply.code(403).send({ error: 'operator_forbidden' });
    try {
      const { id, revision } = selection.parse(request.body);
      await store.delete(id, revision);
      return { ok: true };
    } catch (error) {
      return profileFailure(error, reply);
    }
  });
  app.post('/operator/broadcast-profiles/apply', async (request, reply) => {
    if (!allowed(request.headers.origin))
      return reply.code(403).send({ error: 'operator_forbidden' });
    try {
      const { id, revision, activeRevision } = apply.parse(request.body);
      const result = await store.apply(id, revision, activeRevision);
      return { applied: result.applied, failures: result.view.failures };
    } catch (error) {
      return profileFailure(error, reply);
    }
  });
}
