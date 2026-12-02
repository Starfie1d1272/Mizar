import { useSyncExternalStore } from 'react';
import type { ObsPreparationTaskStatus } from '@mizar/protocol/obs';
import {
  obsCommand,
  refreshObsStatus,
  type ObsPreparationResponse,
  type ObsStatus,
} from './obs-client';

export type ObsPreparationOutcome = ObsPreparationResponse & { readonly obs?: ObsStatus | null };

type Preparation = { phase: 'idle' | 'running' | 'completed' | 'failed'; message: string };
type ObsPreparationAction = 'ensure' | 'repair' | 'reset';

let state: Preparation = { phase: 'idle', message: '' };
let pending: Promise<ObsPreparationOutcome> | null = null;
const listeners = new Set<() => void>();
function publish(next: Preparation) {
  state = next;
  for (const listener of listeners) listener();
}

function runningMessage(action: ObsPreparationAction): string {
  return action === 'reset' ? '正在重置 Mizar 默认场景…' : '正在准备 Mizar 场景与音频…';
}

function fromBackendTask(task?: ObsPreparationTaskStatus | null): Preparation | null {
  if (!task) return null;
  if (task.running) return { phase: 'running', message: runningMessage(task.action) };
  if (!task.result) return null;
  if (!task.result.ok) return { phase: 'failed', message: task.result.message };
  if (!task.result.ready) {
    return {
      phase: 'failed',
      message: task.result.findings[0]?.message ?? 'OBS 场景尚未就绪，请重试。',
    };
  }
  return { phase: 'completed', message: '' };
}

export function useObsPreparation(task?: ObsPreparationTaskStatus | null): Preparation {
  const local = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => state,
    () => state,
  );
  if (local.phase === 'running') return local;
  if (task?.running) return { phase: 'running', message: runningMessage(task.action) };
  if (local.phase !== 'idle') return local;
  return fromBackendTask(task) ?? local;
}

/** Request progress only; OBS findings remain the authority for readiness. */
export function prepareObs(
  expectedRevision?: string,
  signal?: AbortSignal,
  preparationId?: string,
  options?: { action?: ObsPreparationAction },
): Promise<ObsPreparationOutcome> {
  if (pending) return pending;
  const action = options?.action ?? 'ensure';
  publish({ phase: 'running', message: runningMessage(action) });
  pending = (async () => {
    const revision =
      expectedRevision ??
      (await fetch('/local/v1/production', {
        cache: 'no-store',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
          : AbortSignal.timeout(5000),
      }).then(async (response) => {
        if (!response.ok) throw new Error('制作状态未确认，请重试。');
        return ((await response.json()) as { revision: string }).revision;
      }));
    const result = (await obsCommand(
      action,
      {
        expectedRevision: revision,
        ...(preparationId ? { preparationId } : {}),
      },
      signal,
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
        message:
          error instanceof Error
            ? error.message
            : action === 'reset'
              ? 'OBS 默认场景重置未完成，请重试。'
              : 'OBS 自动配置未完成，请重试。',
      });
      throw error;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

export function repairObs(): Promise<ObsPreparationOutcome> {
  return prepareObs(undefined, undefined, undefined, { action: 'repair' });
}

export function resetObs(): Promise<ObsPreparationOutcome> {
  return prepareObs(undefined, undefined, undefined, { action: 'reset' });
}
