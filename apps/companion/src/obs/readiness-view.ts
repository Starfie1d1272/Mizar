import type { ObsStatus } from './adapter.js';
import { obsSceneName } from './desired-state.js';
import { obsFindingReadiness } from './prepare-readiness.js';

export function obsReadiness(
  status: ObsStatus | undefined,
  active: Parameters<typeof obsSceneName>[0],
  refreshing = false,
) {
  const { blockingFindings, warnings } = obsFindingReadiness(status?.findings ?? []);
  const suspended =
    status?.collectionState === 'external' || status?.collectionState === 'switching';
  const ready =
    !suspended &&
    status?.connection === 'connected' &&
    status.currentScene === obsSceneName(active) &&
    blockingFindings.length === 0;
  const reason =
    status?.collectionState === 'external'
      ? '已切到个人集合，受管场景与音频暂停。'
      : status?.collectionState === 'switching'
        ? '等待 OBS 完成集合切换'
        : status?.connection === 'connected'
          ? (blockingFindings[0]?.message ??
            (status.currentScene === obsSceneName(active) ? '已就绪' : '当前场景与播出场景不一致'))
          : refreshing
            ? '正在刷新 OBS 状态'
            : status?.connection === 'password_required'
              ? '需要密码'
              : status?.connection === 'invalid_password'
                ? '密码无效'
                : '等待连接';
  return {
    id: 'obs',
    attention: Boolean(
      !ready &&
      !suspended &&
      status &&
      (status.connection === 'connected' ||
        status.connection === 'password_required' ||
        status.connection === 'invalid_password' ||
        status.facts?.executable === 'not_found' ||
        (status.facts?.listener === 'refused' && status.facts.process === 'running')),
    ),
    label: 'OBS',
    ready,
    reason,
    href: '/settings?tab=obs',
    action: ready || refreshing || suspended ? null : '检查 OBS 连接与配置',
    blockingFindings,
    warnings,
  };
}
