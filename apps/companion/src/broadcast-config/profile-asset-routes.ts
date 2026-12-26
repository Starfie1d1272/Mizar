import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assetRefSchema } from '@mizar/broadcast-config';
import {
  checkLocalWebOrigin,
  isLoopbackHostHeader,
  type LocalWebOriginPolicy,
} from '../local-web/origin-policy.js';
import type { MusicStore } from '../music/store.js';
import type { MusicPackResources } from './music-pack-resources.js';
import { exportProfiles, importProfiles, PROFILE_ARCHIVE_LIMIT } from './profile-archive.js';
import { profileFailure, type ProfileRuntime } from './profile-routes.js';

export function registerProfileAssetRoutes(
  app: FastifyInstance,
  runtime: ProfileRuntime,
  music: MusicStore,
  resources: MusicPackResources,
  policy: LocalWebOriginPolicy,
) {
  const allowed = (origin: string | undefined) =>
    policy.mode === 'loopback' && checkLocalWebOrigin(policy, origin).allowed;
  for (const isPublic of [true, false])
    app.get(
      isPublic ? '/local/v1/broadcast-assets' : '/operator/broadcast-profiles/asset',
      async (request, reply) => {
        if (
          !isPublic &&
          (policy.mode !== 'loopback' ||
            !isLoopbackHostHeader(request.headers.host) ||
            (request.headers.origin !== undefined && !allowed(request.headers.origin)) ||
            request.headers['sec-fetch-site'] === 'cross-site')
        )
          return reply.code(403).send({ error: 'operator_forbidden' });
        const query = z
          .strictObject({
            resourceId: z.string(),
            version: z.string(),
            digest: z.string(),
            fileId: z.string(),
          })
          .safeParse(request.query);
        if (!query.success) return reply.code(400).send({ error: 'invalid_request' });
        const { resourceId, version, digest, fileId } = query.data;
        const parsed = assetRefSchema.safeParse({
          resource: { id: resourceId, version, digest },
          fileId,
        });
        if (!parsed.success) return reply.code(400).send({ error: 'invalid_request' });
        // Public Program can read only approved image refs. Private music is never served here.
        if (
          !runtime.ready ||
          (isPublic &&
            !Object.values(runtime.display().resolved.program.assets).some(
              (value) =>
                value.fileId === fileId &&
                value.resource.id === resourceId &&
                value.resource.version === version &&
                value.resource.digest === digest,
            ))
        )
          return reply.code(404).send({ error: 'resource_missing' });
        try {
          const asset = await resources.readAsset(parsed.data);
          if (!asset.mediaType.startsWith('image/'))
            return reply.code(415).send({ error: 'resource_unsupported' });
          return reply
            .type(asset.mediaType)
            .header('x-content-type-options', 'nosniff')
            .header('cache-control', isPublic ? 'public, max-age=31536000, immutable' : 'no-store')
            .send(asset.bytes);
        } catch {
          return reply.code(404).send({ error: 'resource_missing' });
        }
      },
    );
  app.addContentTypeParser(
    'application/x-mizar-profile-image',
    { parseAs: 'buffer', bodyLimit: 10 * 1024 * 1024 },
    (_request, body, done) => done(null, body),
  );
  app.post(
    '/operator/broadcast-profiles/image',
    { bodyLimit: 10 * 1024 * 1024 },
    async (request, reply) => {
      if (!allowed(request.headers.origin))
        return reply.code(403).send({ error: 'operator_forbidden' });
      if (!runtime.ready || !runtime.store.view.writable)
        return profileFailure(new Error('broadcast_migration_startup_pending'), reply);
      const result = z
        .strictObject({
          name: z
            .string()
            .max(240)
            .regex(/^[^\\/:]+\.(png|jpe?g|webp)$/i),
        })
        .safeParse(request.query);
      if (!result.success || !Buffer.isBuffer(request.body))
        return reply.code(400).send({ error: 'invalid_request' });
      const ext = result.data.name.split('.').at(-1)!.toLowerCase();
      try {
        return await resources.installAsset(
          result.data.name,
          request.body,
          `image/${ext === 'jpg' ? 'jpeg' : ext}`,
        );
      } catch {
        return reply.code(400).send({
          error: 'resource_unsupported',
          message: '背景未添加，请检查 PNG、JPEG 或 WebP 图片。',
        });
      }
    },
  );
  app.addContentTypeParser(
    'application/x-mizar-profile-zip',
    { parseAs: 'buffer', bodyLimit: PROFILE_ARCHIVE_LIMIT },
    (_request, body, done) => done(null, body),
  );
  app.post(
    '/operator/broadcast-profiles/import',
    { bodyLimit: PROFILE_ARCHIVE_LIMIT },
    async (request, reply) => {
      if (!allowed(request.headers.origin))
        return reply.code(403).send({ error: 'operator_forbidden' });
      const { store } = runtime;
      if (!runtime.ready) return reply.code(503).send({ error: 'broadcast_config_unavailable' });
      if (!store.view.writable)
        return profileFailure(new Error('broadcast_migration_startup_pending'), reply);
      let profiles;
      try {
        if (!Buffer.isBuffer(request.body)) throw new Error('package_invalid');
        profiles = await importProfiles(request.body, music, resources, runtime.newProfile);
      } catch {
        return reply
          .code(400)
          .send({ error: 'package_invalid', message: '未导入。请检查 ZIP 备份、素材和格式。' });
      }
      try {
        return await store.addProfiles(profiles);
      } catch (error) {
        return profileFailure(error, reply);
      }
    },
  );
  app.post('/operator/broadcast-profiles/export', async (request, reply) => {
    if (!allowed(request.headers.origin))
      return reply.code(403).send({ error: 'operator_forbidden' });
    if (!runtime.ready) return reply.code(503).send({ error: 'broadcast_config_unavailable' });
    const selection = z
      .strictObject({
        id: z.uuid(),
        revision: z.string().min(1).max(200),
      })
      .safeParse(request.body);
    if (!selection.success) return reply.code(400).send({ error: 'invalid_request' });
    const { id, revision } = selection.data;
    try {
      const profile = [...runtime.store.view.profiles, ...runtime.templates()].find(
        (value) => value.id === id,
      );
      if (!profile) throw new Error('preset_missing');
      if (profile.revision !== revision) throw new Error('revision_conflict');
      const zip = await exportProfiles([profile], music, resources);
      return reply
        .type('application/zip')
        .header('content-disposition', 'attachment; filename="mizar-profile.zip"')
        .header('cache-control', 'no-store')
        .send(zip);
    } catch (error) {
      return profileFailure(error, reply);
    }
  });
}
