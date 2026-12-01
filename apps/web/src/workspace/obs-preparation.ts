import { useSyncExternalStore } from 'react';
import {
  obsCommand,
  refreshObsStatus,
  type ObsPreparationResponse,
  type ObsStatus,
} from './obs-client';

export type ObsPreparationOutcome = ObsPreparationResponse & { readonly obs?: ObsStatus | null };

type Preparation = { phase: 'idle' | 'running' | 'completed' | 'failed'; message: string };
let state: Preparation = { phase: 'idle', message: '' };
let pending: Promise<ObsPreparationOutcome> | null = null;
const listeners = new Set<() => void>();
function publish(next: Preparation) {
  state = next;
  for (const listener of listeners) listener();
}
export function useObsPreparation() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => state,
    () => state,
  );
}
/** Request progress only; OBS findings remain the authority for readiness. */
export function prepareObs(
  expectedRevision?: string,
  signal?: AbortSignal,
  preparationId?: string,
  options?: { action?: 'ensure' | 'repair'; adopt?: 'register' },
): Promise<ObsPreparationOutcome> {
  if (pending) return pending;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  window.addEventListener('pagehide', cancel);
  window.addEventListener('popstate', cancel);
  const current = AbortSignal.any([abort.signal, ...(signal ? [signal] : [])]);
  publish({ phase: 'running', message: '正在准备 Mizar 场景与音频…' });
  pending = (async () => {
    const revision =
      expectedRevision ??
      (await fetch('/local/v1/production', {
        cache: 'no-store',
        signal: AbortSignal.any([current, AbortSignal.timeout(5000)]),
      }).then(async (response) => {
        if (!response.ok) throw new Error('制作状态未确认，请重试。');
        return ((await response.json()) as { revision: string }).revision;
      }));
    const result = (await obsCommand(
      options?.action ?? 'ensure',
      {
        expectedRevision: revision,
        ...(preparationId ? { preparationId } : {}),
        ...(options?.adopt ? { adopt: options.adopt } : {}),
      },
      current,
    )) as ObsPreparationResponse;
    const obs = await refreshObsStatus();
    return { ...result, obs };
  })()
    .then((result) => {
      const blocking = result?.blockingFindings ?? [];
      if (blocking.length > 0) {
        publish({ phase: 'failed', message: blocking[0]!.message });
      } else {
        publish({ phase: 'completed', message: '' });
      }
      return result;
    })
    .catch((error: unknown) => {
      publish({
        phase: 'failed',
        message: error instanceof Error ? error.message : 'OBS 自动配置未完成，请重试。',
      });
      throw error;
    })
    .finally(() => {
      window.removeEventListener('pagehide', cancel);
      window.removeEventListener('popstate', cancel);
      pending = null;
    });
  return pending;
}

export function repairObs(options?: { adopt?: 'register' }): Promise<ObsPreparationOutcome> {
  return prepareObs(undefined, undefined, undefined, { action: 'repair', ...options });
}
