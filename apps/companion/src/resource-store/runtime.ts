import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PACK_ID, type OfficialResourceManifest } from '@mizar/resource-pack-contract';
import type { FastifyInstance } from 'fastify';
import type { LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import { registerStaticHost } from '../local-web/static-host.js';
import type { ProductRuntime } from '../runtime/product-runtime.js';
import { diagnosticValue } from '../infrastructure/logging/session-journal.js';
import { isOfficialWebResource, prepareCurrentResource } from './recovery.js';
import { registerResourceRoutes } from './routes.js';
import { ResourceStore } from './store.js';

type StoreOptions = Parameters<typeof ResourceStore.open>[0];

export function registerResourceRuntime(
  app: FastifyInstance,
  options: {
    config: {
      root: string;
      required?: boolean;
      manifest?: OfficialResourceManifest;
    };
    product: ProductRuntime | undefined;
    originPolicy: () => LocalWebOriginPolicy;
    activateWhenSafe: NonNullable<StoreOptions['activateWhenSafe']>;
  },
): () => ResourceStore | undefined {
  let resources: ResourceStore | undefined;
  app.decorate('getResourceStore', () => resources);
  registerResourceRoutes(
    app,
    () => resources,
    options.config.manifest
      ? {
          manifest: options.config.manifest,
          originPolicy: options.originPolicy,
        }
      : undefined,
  );
  app.addHook('onReady', async () => {
    try {
      resources = await ResourceStore.open({
        root: options.config.root,
        diagnostic: (packId, error) =>
          app.log.warn(
            {
              event: 'resource',
              stage: 'resource_cache_verify',
              result: 'failure',
              packId,
              diagnostic: { error: diagnosticValue(error) },
            },
            '官方素材缓存验证失败。',
          ),
        activateWhenSafe: (commit) => options.activateWhenSafe(commit),
      });
      const currentStatus = resources.getStatus(PACK_ID);
      if (
        options.config.manifest &&
        (currentStatus.activeVersion !== options.config.manifest.version ||
          currentStatus.activeSha256 !== options.config.manifest.sha256)
      ) {
        const bundleRoot = process.env.MIZAR_BUNDLE_ROOT;
        let isCore = options.config.required === true;
        if (!isCore && bundleRoot) {
          try {
            const mode = JSON.parse(
              readFileSync(join(bundleRoot, 'resources/web/dist/web-resource-mode.json'), 'utf8'),
            ) as { resourceMode?: unknown };
            isCore = mode.resourceMode === 'core';
          } catch {
            // ignore missing or unreadable mode file
          }
        }
        if (isCore) {
          void resources
            .repair(PACK_ID, prepareCurrentResource(options.config.manifest))
            .catch((error: unknown) => {
              app.log.warn(
                {
                  event: 'resource',
                  stage: 'resource_auto_prepare',
                  result: 'failure',
                  diagnostic: { error: diagnosticValue(error) },
                },
                '官方素材自动准备失败，可稍后在素材库重试。',
              );
            });
        }
      }
    } catch (error) {
      app.log.warn(
        {
          event: 'resource',
          stage: 'resource_store_open',
          result: 'failure',
          diagnostic: { error: diagnosticValue(error) },
        },
        '官方素材缓存不可用；保留原 Full 资源路径。',
      );
      if (options.config.required) {
        app.log.error('缺少必需的官方资源库，Core 无法提供 EPL 默认素材。');
      }
    }
  });
  app.addHook('onClose', async () => {
    await resources?.close();
    resources = undefined;
  });
  return () => resources;
}

export function registerCompanionStaticWeb(
  app: FastifyInstance,
  webRoot: string | undefined,
  readResources: () => ResourceStore | undefined,
): boolean {
  return registerStaticHost(app, {
    ...(webRoot === undefined ? {} : { webRoot }),
    readResource: async (path, range, signal) => {
      const store = readResources();
      if (!store || !isOfficialWebResource(path) || !store.getStatus(PACK_ID).activeVersion)
        return undefined;
      return store.read(PACK_ID, path, range, signal);
    },
  });
}
