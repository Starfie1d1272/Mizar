import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PACK_ID, REPLAY_IDS, type OfficialResourceManifest } from '@mizar/resource-pack-contract';
import type { FastifyInstance } from 'fastify';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import type { MulnxTool } from '../orchestration/tool.js';
import { diagnosticValue } from '../support/session-journal.js';
import { ResourceStoreError } from './contract.js';
import { prepareCurrentResource } from './recovery.js';
import type { ResourceStore } from './store.js';

/** Register on the existing local service. No listener and no renderer-controlled download/path API. */
export function registerResourceRoutes(
  app: FastifyInstance,
  source: ResourceStore | (() => ResourceStore | undefined),
  recovery?: {
    manifest: OfficialResourceManifest;
    originPolicy: () => LocalWebOriginPolicy;
  },
): void {
  const current = () => {
    const store = typeof source === 'function' ? source() : source;
    if (!store) throw new ResourceStoreError('resource_store_unavailable');
    return store;
  };
  if (recovery) {
    app.post<{ Params: { packId: string } }>(
      '/local/v1/resources/:packId/repair',
      async (request, reply) => {
        const policy = recovery.originPolicy();
        if (
          policy.mode !== 'loopback' ||
          !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(request.hostname) ||
          request.headers['sec-fetch-site'] === 'cross-site' ||
          (request.headers.origin && !checkLocalWebOrigin(policy, request.headers.origin).allowed)
        )
          return reply.code(403).send({ error: 'operator_origin_forbidden' });
        if (request.params.packId !== PACK_ID)
          return reply.code(404).send({ error: 'resource_pack_unknown' });
        try {
          const store = current();
          await store.repair(PACK_ID, prepareCurrentResource(recovery.manifest), { force: true });
          const status = store.getStatus(PACK_ID);
          app.log.info(
            {
              event: 'resource',
              stage: 'resource_cache_verify',
              packId: PACK_ID,
              action: 'repair',
              result: 'success',
              activeVersion: status.activeVersion,
            },
            '官方素材恢复完成。',
          );
          return reply.header('cache-control', 'no-store').send(status);
        } catch (error) {
          app.log.warn(
            {
              event: 'resource',
              stage: 'resource_cache_verify',
              packId: PACK_ID,
              action: 'repair',
              result: 'failure',
              diagnostic: { error: diagnosticValue(error) },
            },
            '官方素材恢复失败。',
          );
          return reply.code(409).send({
            error: error instanceof ResourceStoreError ? error.code : 'resource_io_failed',
            message: '素材恢复未完成；原资源保留，请查看当前原因后重试。',
          });
        }
      },
    );
  }
  app.get('/local/v1/resources', async (_request, reply) => {
    try {
      return reply.header('cache-control', 'no-store').send({ resources: current().list() });
    } catch (error) {
      app.log.warn(
        { stage: 'control_failure', error: diagnosticValue(error) },
        'Product control failed',
      );
      return reply.code(503).send({ error: 'resource_store_unavailable' });
    }
  });
  app.get<{ Params: { packId: string } }>('/local/v1/resources/:packId', async (request, reply) => {
    try {
      return reply
        .header('cache-control', 'no-store')
        .send(current().getStatus(request.params.packId));
    } catch (error) {
      app.log.warn(
        { stage: 'control_failure', error: diagnosticValue(error) },
        'Product control failed',
      );
      if (error instanceof ResourceStoreError && error.code === 'resource_store_unavailable')
        return reply.code(503).send({ error: error.code });
      return reply.code(404).send({ error: 'resource_pack_unknown' });
    }
  });
  app.get<{ Params: { packId: string; '*': string } }>(
    '/local/v1/resources/:packId/files/*',
    async (request, reply) => {
      try {
        const result = await current().read(
          request.params.packId,
          request.params['*'],
          request.method === 'GET' ? request.headers.range : undefined,
        );
        reply
          .header('content-type', result.contentType)
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', "default-src 'none'; sandbox")
          .header('cache-control', 'no-store')
          .header('accept-ranges', 'bytes')
          .header('content-length', result.bytes.length);
        if (result.partial)
          reply
            .code(206)
            .header('content-range', `bytes ${result.start}-${result.end}/${result.totalBytes}`);
        return reply.send(result.bytes);
      } catch (error) {
        app.log.warn(
          { stage: 'control_failure', error: diagnosticValue(error) },
          'Product control failed',
        );
        const code = error instanceof ResourceStoreError ? error.code : 'resource_io_failed';
        if (code === 'resource_range_invalid') {
          if (error instanceof ResourceStoreError && error.totalBytes !== undefined)
            reply.header('content-range', `bytes */${error.totalBytes}`);
          return reply.code(416).send({ error: code });
        }
        if (code === 'resource_operation_conflict' || code === 'resource_store_unavailable')
          return reply.code(503).send({ error: code });
        if (
          code === 'resource_file_unknown' ||
          code === 'resource_pack_unknown' ||
          code === 'resource_not_ready'
        )
          return reply.code(404).send({ error: code });
        return reply.code(409).send({ error: code });
      }
    },
  );
}

export function registerResourceLibrary(
  app: FastifyInstance,
  options: {
    originPolicy: () => LocalWebOriginPolicy;
    resources: () => ResourceStore | undefined;
    tool: () => ReturnType<MulnxTool['view']> | undefined;
    resourceRecoveryAvailable: () => boolean;
    webRoot: () => string;
  },
): void {
  app.get('/local/v1/resource-library', (request, reply) => {
    const policy = options.originPolicy();
    if (
      request.headers['sec-fetch-site'] === 'cross-site' ||
      (request.headers.origin && !checkLocalWebOrigin(policy, request.headers.origin).allowed)
    )
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    const tool = options.tool();
    return reply.header('cache-control', 'no-store').send({
      resources: options.resources()?.list() ?? null,
      resourceRecoveryAvailable: options.resourceRecoveryAvailable(),
      bundledEplAvailable: REPLAY_IDS.every((id) =>
        existsSync(join(options.webRoot(), 'fixtures', id, 'replay/manifest.json')),
      ),
      tool: tool
        ? {
            ...tool,
            packs: tool.packs.map((pack) => pack.sourceName),
          }
        : null,
    });
  });
}
