import { isDesktopHost } from './desktop-transport';
import type { DesktopResult } from '@mizar/protocol/desktop-ipc';
import { useEffect, useRef, useState } from 'react';
import type {
  ObsOutputCommand,
  ObsOutputPhase,
  ObsOutputsStatus,
  ObsCaptureDiagnostic,
  ObsConnectionFacts,
} from '@mizar/protocol/obs';
import { desktopInvoke } from './client';

export interface CollectionAdoptionPreview {
  readonly collectionName: string;
  readonly canInspectWithoutSwitch: boolean;
  readonly canRegisterOnly: boolean;
  readonly matchedRoles: readonly string[];
  readonly missingRoles: readonly string[];
  readonly conflicts: readonly string[];
  readonly scenesToRemove: readonly string[];
  readonly inputsToRemove: readonly string[];
}

export class ObsAdoptionRequiredError extends Error {
  constructor(
    message: string,
    readonly adoption: CollectionAdoptionPreview,
  ) {
    super(message);
    this.name = 'ObsAdoptionRequiredError';
  }
}

export interface ObsPreparationResponse {
  readonly ok?: boolean;
  readonly findings?: ObsStatus['findings'];
  readonly blockingFindings?: readonly { readonly code: string; readonly message: string }[];
  readonly warnings?: readonly { readonly code: string; readonly message: string }[];
  readonly captureDiagnostic?: ObsCaptureDiagnostic;
  readonly outputs?: ObsOutputsStatus;
}

export interface ObsStatus {
  readonly facts?: ObsConnectionFacts;
  readonly readiness?: {
    readonly ready: boolean;
    readonly reason: string;
    readonly blockingFindings?: readonly { readonly code: string; readonly message: string }[];
    readonly warnings?: readonly { readonly code: string; readonly message: string }[];
  };
  readonly captureDiagnostic?: ObsCaptureDiagnostic | null;
  readonly connectionFailure?: 'authentication' | 'refused' | 'timeout' | 'unknown';
  readonly connection: 'connected' | 'unavailable' | 'password_required' | 'invalid_password';
  readonly currentScene: string | null;
  readonly expectedScene?: string;
  readonly programEvidence?: null | {
    state: 'measured' | 'changed' | 'failed';
    collection: 'mizar' | 'other';
    sceneId: string | null;
    composition: 'gameplay_overlay' | 'full_screen_graphic' | null;
    sources: readonly { role: 'capture' | 'browser'; present: boolean; enabled: boolean | null }[];
    capture: null | {
      kind: 'game_capture' | 'other' | 'missing';
      mode: 'window' | 'other' | null;
      target: 'cs2.exe' | 'other' | null;
      targetAvailable: boolean | null;
      cs2WindowCount: number;
      videoActive: boolean | null;
      videoShowing: boolean | null;
      width: number | null;
      height: number | null;
    };
  };
  readonly port: number;
  readonly sceneAligned: boolean | null;
  readonly streaming: boolean | null;
  readonly streamPhase?: ObsOutputPhase;
  readonly recording: boolean | null;
  readonly passwordConfigured: boolean;
  readonly video: null | { canvas: string; output: string; fps: number };
  readonly findings: readonly { code: string; message: string }[];
}

export function obsStreamLabel(status: ObsStatus | null): string {
  if (status?.connection !== 'connected') return '待确认';
  return (
    {
      idle: '未开始',
      starting: '连接中',
      active: '直播中',
      stopping: '停止中',
      reconnecting: '重连中',
      unknown: '待确认',
      paused: '待确认',
    } as const
  )[status.streamPhase ?? 'unknown'];
}

export function useObsStatus(): ObsStatus | null {
  const [value, setValue] = useState<ObsStatus | null>(null);
  useEffect(() => {
    let active = true;
    let revision = 0;
    const checked = (event: Event) => {
      const diagnostic = (event as CustomEvent<ObsCaptureDiagnostic>).detail;
      revision++;
      setValue((current) => (current ? { ...current, captureDiagnostic: diagnostic } : current));
    };
    window.addEventListener('mizar:obs-capture-checked', checked);
    const configured = (event: Event) => {
      const detail = (
        event as CustomEvent<
          | ObsStatus['findings']
          | {
              findings: ObsStatus['findings'];
              blockingFindings?: readonly { readonly code: string; readonly message: string }[];
              warnings?: readonly { readonly code: string; readonly message: string }[];
            }
        >
      ).detail;
      const payload = 'findings' in detail ? detail : { findings: detail };
      const { findings, blockingFindings, warnings } = payload;
      revision++;
      setValue((current) => {
        if (!current) return current;
        const nextReadiness =
          blockingFindings !== undefined
            ? {
                ready: blockingFindings.length === 0,
                reason: blockingFindings[0]?.message ?? warnings?.[0]?.message ?? '',
                blockingFindings,
                warnings: warnings ?? [],
              }
            : findings.length === 0 && current.readiness
              ? { ...current.readiness, ready: true, blockingFindings: [] }
              : current.readiness;
        return {
          ...current,
          findings,
          ...(nextReadiness ? { readiness: nextReadiness } : {}),
        };
      });
    };
    window.addEventListener('mizar:obs-configured', configured);
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const requestRevision = revision;
      try {
        const response = await fetch('/local/v1/obs', {
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error('OBS unavailable');
        const status = (await response.json()) as ObsStatus;
        if (active && requestRevision === revision) setValue(status);
      } catch {
        if (active && requestRevision === revision) setValue(null);
      } finally {
        if (active) timer = setTimeout(() => void poll(), 3000);
      }
    }
    void poll();
    return () => {
      active = false;
      window.removeEventListener('mizar:obs-capture-checked', checked);
      window.removeEventListener('mizar:obs-configured', configured);
      clearTimeout(timer);
    };
  }, []);
  return value;
}

type ObsAction =
  'open' | 'check' | 'capture-recover' | 'ensure' | 'repair' | 'configure' | 'use-local-connection';
let opening: Promise<unknown> | null = null;
export function obsCommand(
  action: ObsAction,
  body: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<unknown> {
  if (action !== 'open') return performObsCommand(action, body, signal);
  opening ??= performObsCommand(action, body).finally(() => {
    opening = null;
  });
  return opening;
}

async function performObsCommand(
  action: ObsAction,
  body: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<unknown> {
  const nativeOpen = action === 'open' && isDesktopHost();
  const response = await fetch(`/operator/obs/${nativeOpen ? 'launch-target' : action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([
      ...(signal ? [signal] : []),
      AbortSignal.timeout(
        action === 'ensure' || action === 'capture-recover'
          ? 40_000
          : action === 'use-local-connection'
            ? 20_000
            : ['repair', 'check'].includes(action)
              ? 15_000
              : 6000,
      ),
    ]),
  });
  const value = (await response.json().catch(() => null)) as
    | (ObsPreparationResponse & {
        error?: string;
        message?: string;
        executablePath?: string;
        adoption?: CollectionAdoptionPreview;
      })
    | null;
  if (!response.ok) {
    if (value?.error === 'collection_ownership_unconfirmed' && value.adoption)
      throw new ObsAdoptionRequiredError(
        value.message ?? 'OBS 中已存在同名「Mizar 制播」场景集合，请先确认接管范围。',
        value.adoption,
      );
    throw new Error(value?.message ?? 'OBS 操作未完成，请检查连接与配置。');
  }
  if (value?.findings)
    window.dispatchEvent(
      new CustomEvent('mizar:obs-configured', {
        detail: {
          findings: value.findings,
          blockingFindings: value.blockingFindings,
          warnings: value.warnings,
        },
      }),
    );
  if (value?.captureDiagnostic)
    window.dispatchEvent(
      new CustomEvent('mizar:obs-capture-checked', { detail: value.captureDiagnostic }),
    );
  if (nativeOpen) {
    if (!value?.executablePath) throw new Error('未找到 OBS，请在设置中选择 obs64.exe。');
    const alreadyRunning = await desktopInvoke('launch_obs', {
      executablePath: value.executablePath,
    });
    return { ...value, alreadyRunning };
  }
  return value;
}

export type ObsConfigurationResult = DesktopResult<'finish_obs_configuration'>;

let configurationTarget: Promise<string> | null = null;
function obsConfigurationTarget() {
  configurationTarget ??= (async () => {
    const response = await fetch('/operator/obs/launch-target', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(6000),
    });
    const value = (await response.json()) as { executablePath?: string; message?: string };
    if (!response.ok || !value.executablePath)
      throw new Error(value.message ?? '未找到 OBS，请在设置中选择 obs64.exe。');
    return value.executablePath;
  })().finally(() => {
    configurationTarget = null;
  });
  return configurationTarget;
}

export async function readObsConfigurationContext() {
  const value = await desktopInvoke('read_obs_configuration_context');
  return value;
}

/** Host owns instance identity. A late begin must finish its own session after unmount. */
export function beginObsConfiguration() {
  const sessionId = crypto.randomUUID();
  const ready = (async () => {
    const { documentGeneration } = await readObsConfigurationContext();
    const executablePath = await obsConfigurationTarget();
    const result = await desktopInvoke('begin_obs_configuration', {
      executablePath,
      sessionId,
      documentGeneration,
    });
    window.dispatchEvent(new Event('mizar:obs-configuration-changed'));
    return result;
  })();
  let finished: Promise<ObsConfigurationResult> | null = null;
  return {
    ready,
    finish: () => {
      finished ??= ready.then(() => desktopInvoke('finish_obs_configuration', { sessionId }));
      return finished;
    },
  };
}

export class ObsOutputCommandError extends Error {
  constructor(
    message: string,
    readonly observed: boolean,
  ) {
    super(message);
  }
}

export function useObsOutputs() {
  const [outputs, setOutputs] = useState<ObsOutputsStatus | null>(null);
  const [pending, setPending] = useState<
    Partial<Record<ObsOutputCommand['output'], ObsOutputCommand>>
  >({});
  const [recovering, setRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState('');
  const revision = useRef(0);
  const inFlight = useRef(new Set<ObsOutputCommand['output']>());
  const captureInFlight = useRef(false);
  const streamStart = useRef<AbortController | null>(null);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const requestRevision = revision.current;
      try {
        const response = await fetch('/local/v1/obs/outputs', {
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) throw new Error('OBS unavailable');
        const value = (await response.json()) as ObsOutputsStatus;
        if (active && requestRevision === revision.current) {
          setOutputs(value);
          if (value.preparation !== 'cleanup_pending') setRecoveryError('');
        }
      } catch {
        if (active && requestRevision === revision.current) setOutputs(null);
      } finally {
        if (active) timer = setTimeout(() => void poll(), 1000);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
      streamStart.current?.abort();
    };
  }, []);
  async function execute(command: ObsOutputCommand) {
    if (inFlight.current.has(command.output)) return;
    inFlight.current.add(command.output);
    revision.current++;
    setPending((current) => ({ ...current, [command.output]: command }));
    const starting = command.output === 'stream' && command.action === 'start';
    const controller = starting ? new AbortController() : null;
    if (controller) streamStart.current = controller;
    try {
      const response = await fetch('/operator/obs/output', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
        signal: controller
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(40_000)])
          : AbortSignal.timeout(25_000),
      });
      const result = (await response.json()) as { outputs?: ObsOutputsStatus; message?: string };
      const observed = result.outputs;
      if (observed) {
        revision.current++;
        setOutputs((current) =>
          current
            ? {
                ...current,
                preparation: observed.preparation ?? null,
                [command.output]: observed[command.output],
              }
            : observed,
        );
      }
      if (!response.ok || !result.outputs)
        throw new ObsOutputCommandError(
          result.message ?? 'OBS 操作未完成，请核对当前状态。',
          result.outputs?.[command.output].result?.message === result.message &&
            result.outputs?.[command.output].phase !== 'active',
        );
    } catch (error) {
      revision.current++;
      if (controller?.signal.aborted) return;
      if (error instanceof ObsOutputCommandError) throw error;
      throw new Error(
        error instanceof Error && error.name !== 'TimeoutError'
          ? error.message
          : '操作结果尚未确认，请等待 OBS 状态更新。',
        { cause: error },
      );
    } finally {
      if (controller) streamStart.current = null;
      inFlight.current.delete(command.output);
      setPending((current) => ({ ...current, [command.output]: undefined }));
    }
  }
  async function recoverCapture() {
    if (captureInFlight.current || inFlight.current.size) return;
    captureInFlight.current = true;
    revision.current++;
    setRecovering(true);
    setRecoveryError('');
    try {
      const response = await fetch('/local/v1/production', {
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      const production = (await response.json().catch(() => null)) as {
        revision?: unknown;
      } | null;
      if (!response.ok || typeof production?.revision !== 'string')
        throw new Error('制作状态未确认，请重新检查。');
      const result = (await obsCommand('capture-recover', {
        expectedRevision: production.revision,
      })) as { outputs?: ObsOutputsStatus } | null;
      if (!result?.outputs) throw new Error('画面检查结果尚未确认，请等待 OBS 状态更新。');
      revision.current++;
      setOutputs(result.outputs);
    } catch (error) {
      revision.current++;
      setOutputs(null);
      setRecoveryError(
        error instanceof Error && error.name === 'Error'
          ? error.message
          : '画面检查结果尚未确认，请等待 OBS 状态更新。',
      );
    } finally {
      captureInFlight.current = false;
      setRecovering(false);
    }
  }
  return {
    outputs,
    pending,
    recovering,
    recoveryError,
    execute,
    recoverCapture,
    cancelStreamStart: () => streamStart.current?.abort(),
  };
}
