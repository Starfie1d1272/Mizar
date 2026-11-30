import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';
import { createSupportBundle, type SupportBundleOptions } from './support-bundle.js';
import { submitFeedback } from './feedback.js';

const LOCAL_EXPORT_BYTES = 32 * 1024 * 1024;

export function registerSupportRoutes(
  app: FastifyInstance,
  options: {
    originPolicy: LocalWebOriginPolicy;
    logsDirectory: string | undefined;
    endpoint: string | undefined;
    fetch: typeof fetch | undefined;
    appVersion: string;
    snapshot: () => unknown | Promise<unknown>;
    flush: () => Promise<void>;
    journalHealth?: () => unknown;
  },
): void {
  const allowed = (origin: string | undefined) =>
    checkLocalWebOrigin(options.originPolicy, origin).allowed;
  // Browser navigations to a same-origin download carry no Origin header.
  const downloadAllowed = (headers: FastifyRequest['headers']) =>
    allowed(headers.origin) ||
    (headers.origin === undefined &&
      options.originPolicy.mode === 'loopback' &&
      headers['sec-fetch-site'] === 'same-origin');
  const bundle = (desktop?: unknown): SupportBundleOptions => {
    if (!options.logsDirectory) throw new Error('support_logs_unavailable');
    return {
      logsDirectory: options.logsDirectory,
      snapshot: async () => ({ runtime: await options.snapshot(), desktop }),
      flush: options.flush,
      appVersion: options.appVersion,
      ...(options.journalHealth ? { journalHealth: options.journalHealth } : {}),
    };
  };
  app.post('/operator/support-bundle', { bodyLimit: 32768 }, async (request, reply) => {
    if (!allowed(request.headers.origin))
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    try {
      const result = await createSupportBundle({
        ...bundle((request.body as { desktop?: unknown } | null)?.desktop),
        maxZipBytes: LOCAL_EXPORT_BYTES,
      });
      return { exportId: result.exportId };
    } catch (error) {
      request.log.error({ err: error }, 'support bundle failed');
      return reply.code(500).send({ error: 'support_bundle_failed' });
    }
  });
  app.get<{ Params: { id: string } }>(
    '/operator/support-bundle/:id/download',
    async (request, reply) => {
      if (!downloadAllowed(request.headers))
        return reply.code(403).send({ error: 'operator_origin_forbidden' });
      if (
        !options.logsDirectory ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
          request.params.id,
        )
      )
        return reply.code(404).send({ error: 'not_found' });
      const path = join(
        dirname(options.logsDirectory),
        'support-export',
        `${request.params.id}.zip`,
      );
      const info = await stat(path).catch(() => null);
      if (!info?.isFile() || info.size > LOCAL_EXPORT_BYTES)
        return reply.code(404).send({ error: 'not_found' });
      return reply
        .header('Content-Disposition', 'attachment; filename="mizar-support.zip"')
        .type('application/zip')
        .send(createReadStream(path));
    },
  );
  app.post('/operator/feedback', { bodyLimit: 32768 }, async (request, reply) => {
    if (!allowed(request.headers.origin))
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    const body = request.body as Record<string, unknown> | null;
    if (
      !body ||
      typeof body.description !== 'string' ||
      typeof body.contact !== 'string' ||
      typeof body.hasBundle !== 'boolean' ||
      body.description.trim().length > 2000 ||
      body.contact.trim().length > 200 ||
      (!body.description.trim() && !body.hasBundle)
    )
      return reply.code(400).send({ error: 'invalid_feedback' });
    if (!options.endpoint) return reply.code(503).send({ error: 'feedback_unavailable' });
    try {
      return await submitFeedback({
        description: body.description,
        contact: body.contact,
        hasBundle: body.hasBundle,
        endpoint: options.endpoint,
        appVersion: options.appVersion,
        ...(body.hasBundle ? { bundle: bundle(body.desktop) } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
      });
    } catch (error) {
      request.log.error({ err: error }, 'feedback submission failed');
      return reply.code(502).send({ error: 'feedback_failed' });
    }
  });
}
