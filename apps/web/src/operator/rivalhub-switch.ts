import { productionAction, type Production } from '../preparation/client';

export async function readCurrentProductionStrict(
  fetchImpl: typeof fetch = fetch,
): Promise<Production> {
  let response: Response;
  try {
    response = await fetchImpl('/local/v1/production', {
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error('无法确认当前制作状态，请重试。');
  }
  if (!response.ok) {
    throw new Error('无法确认当前制作状态，请重试。');
  }
  const data = (await response.json().catch(() => null)) as Production | null;
  if (!data || !['preparation', 'live', 'hidden'].includes(data.mode) || !data.revision) {
    throw new Error('无法确认当前制作状态，请重试。');
  }
  return data;
}

export async function finishOldProductionBeforeSwitch(
  oldProduction: Production,
  options: {
    finish?: (production: Production) => ReturnType<typeof productionAction>;
    readProduction?: () => Promise<Production>;
  } = {},
): Promise<void> {
  const finish =
    options.finish ?? ((production) => productionAction('finish', production, { navigate: false }));
  const readProduction = options.readProduction ?? (() => readCurrentProductionStrict());
  const result = await finish(oldProduction);
  if (result !== 'confirmed') {
    throw new Error('旧制作尚未确认完全退出，已保留原场次。请先完成收尾后再载入新场次。');
  }
  const nextProduction = await readProduction();
  if (nextProduction.mode !== 'preparation') {
    throw new Error('旧制作仍在进行中，已保留原场次。请先完成收尾后再载入新场次。');
  }
}
