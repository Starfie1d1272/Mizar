import { diagnosticValue } from '../infrastructure/logging/diagnostic-value.js';
import type { ObsFinding, ObsRpc } from './reconcile.js';

export function guardedObs(obs: ObsRpc, valid: () => boolean): ObsRpc {
  const assertCurrent = () => {
    if (!valid()) throw new Error('OBS 准备请求已失效，请重试。');
  };
  const guarded = obs.withMutationGuard?.(assertCurrent) ?? obs;
  return {
    ...guarded,
    call: (type, data, onDispatch) => {
      assertCurrent();
      return guarded.call(type, data, onDispatch);
    },
  };
}

export function obsFailureKind(
  error: unknown,
): 'authentication' | 'refused' | 'timeout' | 'unknown' {
  const value = error as { code?: unknown; message?: unknown } | null;
  const message = typeof value?.message === 'string' ? value.message.toLowerCase() : '';
  if (value?.code === 4009 || /authentication|invalid password|password required/.test(message))
    return 'authentication';
  if (value?.code === 'ECONNREFUSED' || message.includes('econnrefused')) return 'refused';
  if (/timeout|timed out|超时/.test(message)) return 'timeout';
  return 'unknown';
}

export function obsErrorEvidence(error: unknown, password = ''): unknown {
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string')
      return password ? value.replaceAll(password, '[redacted]') : value;
    if (Array.isArray(value)) return value.map(redact);
    if (typeof value === 'object' && value !== null)
      return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, redact(field)]));
    return value;
  };
  return redact(diagnosticValue(error, '', new Set(), password ? [password] : []));
}

export function obsAudioModeFailureEvidence(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  const reasons = [
    'audio_selection_changed',
    'audio_revision_changed',
    'audio_commentary_unavailable',
    'audio_collection_changed',
    'audio_binding_changed',
    'audio_nested_shared_path',
    'audio_global_path_unresolved',
    'audio_old_path_unconfirmed',
    'audio_capture_path_unconfirmed',
  ];
  return {
    code: reasons.includes(message) ? message : 'hidden',
    failureKind: obsFailureKind(error),
    detailStatus: 'classification_only',
    message: '此摘要仅含安全分类，不包含原始错误详情。',
  };
}

/** Keep explicit operator audio choices visible without treating them as configuration failures. */
export function obsFindingReadiness(findings: readonly ObsFinding[]) {
  const warnings: ObsFinding[] = [];
  const blockingFindings: ObsFinding[] = [];
  for (const finding of findings) {
    const code = finding.code.split(':', 1)[0] ?? '';
    const audioWarning =
      code.startsWith('audio_') || code === 'game_audio_missing' || code === 'commentary_pending';
    (audioWarning ? warnings : blockingFindings).push(finding);
  }
  return { blockingFindings, warnings };
}
