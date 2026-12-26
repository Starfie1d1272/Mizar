import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ObsAdapter } from '../obs/adapter.js';
import { ObsOutputError } from '../obs/outputs.js';
import type { createProduction } from './production.js';
import type { DesktopControl } from './desktop-preparation.js';

const output = z.strictObject({ stop: z.boolean(), revision: z.string().max(100).nullable() });
export const finishOutputIntentSchema = z.strictObject({
  expectedRevision: z.string().max(100),
  stream: output,
  record: output,
});
export type FinishOutputIntent = z.infer<typeof finishOutputIntentSchema>;
type Outputs = Pick<ObsAdapter, 'outputStatus' | 'outputCommand'>;

/** Stop only the exact outputs the operator confirmed, rechecking both revisions. */
export async function stopSelectedOutputs(
  adapter: Outputs | undefined,
  intent: FinishOutputIntent,
  valid: () => boolean,
): Promise<void> {
  if (!adapter) throw new Error('OBS 输出状态无法确认，请等待重新连接。');
  const kinds = ['stream', 'record'] as const;
  const expected = { stream: intent.stream.revision, record: intent.record.revision };
  const check = (outputs: Awaited<ReturnType<Outputs['outputStatus']>>) => {
    if (!valid()) throw new Error('制作状态已变化，请刷新后重试。');
    if (kinds.some((kind) => expected[kind] !== outputs[kind].revision))
      throw new Error('OBS 输出状态已变化，请核对后重新确认。');
    if (kinds.some((kind) => intent[kind].stop && outputs[kind].active === null))
      throw new Error('所选输出的状态待确认，请在 OBS 中核对。');
  };
  for (const kind of kinds) {
    const outputs = await adapter.outputStatus(false);
    check(outputs);
    if (!intent[kind].stop || outputs[kind].active === false) continue;
    let actual;
    try {
      actual = await adapter.outputCommand(
        { output: kind, action: 'stop', expectedRevision: outputs[kind].revision },
        valid,
      );
    } catch (error) {
      throw new Error(
        error instanceof ObsOutputError
          ? error.message
          : '停止 OBS 输出未完成，请在 OBS 中核对后重试。',
        { cause: error },
      );
    }
    if (actual[kind].active !== false)
      throw new Error(actual[kind].result?.message ?? '未能确认输出已停止，请在 OBS 中核对。');
    expected[kind] = actual[kind].revision;
    check(actual);
  }
  check(await adapter.outputStatus(false));
}

const nativeRequest = z.strictObject({
  expectedRevision: z.string().uuid(),
  ticket: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  confirmSteamCancelled: z.boolean(),
  outputIntent: finishOutputIntentSchema.optional(),
  diagnosticOperationId: z.string().uuid().nullable(),
  diagnosticTaskId: z.string().uuid().nullable(),
  diagnosticTrigger: z.string().max(32).nullable(),
});
const nativeResult = z.strictObject({
  finishProduction: z.boolean(),
  message: z.string().nullable(),
});
export type NativeExitResult = z.infer<typeof nativeResult>;

export function registerDesktopFinishRoutes(
  app: FastifyInstance,
  options: {
    readonly runtimeToken: string;
    readonly desktop: DesktopControl;
    readonly production: Pick<ReturnType<typeof createProduction>, 'finishWorkspace'>;
  },
) {
  app.post('/runtime/desktop-finish', { bodyLimit: 4096 }, async (request, reply) => {
    const supplied = request.headers['x-runtime-token'];
    if (
      request.ip !== '127.0.0.1' ||
      request.headers.origin !== undefined ||
      request.headers['sec-fetch-site'] !== undefined ||
      typeof supplied !== 'string' ||
      !/^[a-f0-9]{64}$/.test(supplied) ||
      !/^[a-f0-9]{64}$/.test(options.runtimeToken) ||
      !timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(options.runtimeToken, 'hex'))
    )
      return reply.code(403).send({ error: 'runtime-control-denied' });
    const parsed = nativeRequest.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: '退出请求参数无效。' });
    const { expectedRevision, outputIntent, ...body } = parsed.data;
    const result = await options.production.finishWorkspace(
      expectedRevision,
      outputIntent,
      async () => {
        const response = await fetch(`http://${options.desktop.address}/workspace/finish`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-mizar-native-control': options.desktop.token,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(240_000),
          redirect: 'error',
        });
        const value: unknown = await response.json();
        if (!response.ok) {
          const failure = z.object({ message: z.string() }).safeParse(value);
          throw new Error(failure.success ? failure.data.message : '本机退出动作未确认，请重试。');
        }
        return nativeResult.parse(value);
      },
    );
    return reply.code(result.ok ? 200 : 409).send(result);
  });
}
