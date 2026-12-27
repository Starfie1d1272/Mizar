import { isDesktopHost } from '../../api/desktop-transport';
import type { ProductionGuidance } from '@mizar/protocol/program-scenes';
import { useLocalRead, type Production } from '../../api/production-client';
import type { DemoTestView } from '../demo/demo-test';
import { desktopInvoke } from '../../api/desktop-client';
import { useObsStatus, type ObsStatus } from '../../api/obs-client';
import { useState } from 'react';
import './workspace.css';

export function resolveProductionStreamNotice({
  broadcastAssigned,
  isLiveProduction,
  connected,
  streamPhase,
  recording,
}: {
  broadcastAssigned: boolean;
  isLiveProduction: boolean;
  connected: boolean;
  streamPhase?: ObsStatus['streamPhase'];
  recording: boolean;
}): { text: string | null; isReminder: boolean } {
  if (!isLiveProduction || !connected || streamPhase !== 'idle') {
    return { text: null, isReminder: false };
  }
  if (broadcastAssigned) {
    return {
      text: recording
        ? '本地录像中 · OBS 未推流，请核对是否需要开播'
        : '比赛进行中，OBS 未推流，请检查 OBS。',
      isReminder: true,
    };
  }
  if (recording) {
    return { text: '本地录像中', isReminder: false };
  }
  return { text: null, isReminder: false };
}

export function ProductionStatus({
  matchId,
  compact = false,
  observedGuidance,
  observedProduction,
}: {
  matchId?: string | null;
  compact?: boolean;
  observedGuidance?: ProductionGuidance | null;
  observedProduction?: Production | null;
}) {
  const fallbackGuidance = useLocalRead<ProductionGuidance>(
    observedGuidance === undefined ? '/local/v1/production-guidance' : null,
    5000,
  );
  const fallbackProduction = useLocalRead<Production>(
    observedProduction === undefined ? '/local/v1/production' : null,
  );
  const response = observedGuidance === undefined ? fallbackGuidance : observedGuidance;
  const production = observedProduction === undefined ? fallbackProduction : observedProduction;
  const trial = useLocalRead<DemoTestView>('/local/v1/demo-test');
  const obs = useObsStatus();
  const [error, setError] = useState('');
  const guidance = matchId !== undefined && response?.matchId !== matchId ? null : response;
  const connected = obs?.connection === 'connected';
  const platformText = !guidance
    ? '无法确认'
    : ({ live: '已开播', offline: '未开播', unknown: '无法确认', unconfigured: '未设置' } as const)[
        guidance.bilibili
      ];
  const isLiveProduction =
    (production?.mode === 'live' || production?.mode === 'hidden') && guidance?.phase === 'live';
  const recording = Boolean(connected && obs?.recording);
  const { text: streamReminderText, isReminder: reminder } = resolveProductionStreamNotice({
    broadcastAssigned: Boolean(guidance?.broadcastAssigned),
    isLiveProduction,
    connected,
    streamPhase: obs?.streamPhase,
    recording,
  });
  const recordingOnly = Boolean(streamReminderText && !reminder);
  return (
    <section
      className={`production-status${compact ? ' production-status--compact' : ''}`}
      aria-label="当前任务与直播状态"
    >
      <div className="production-status__signals" aria-label="平台状态">
        <span data-tone={platformText === '已开播' ? 'success' : 'muted'}>
          Bilibili {platformText}
        </span>
      </div>
      {trial?.active ||
      !compact ||
      reminder ||
      recordingOnly ||
      guidance?.interMapReminder ||
      (guidance?.phase !== 'live' && guidance?.task !== '比赛进行中') ? (
        <strong role={compact && (reminder || guidance?.interMapReminder) ? 'status' : undefined}>
          {trial?.active
            ? trial.phase === 'playing'
              ? trial.dataReady
                ? 'Demo 试播 · 游戏数据已就绪'
                : 'Demo 试播 · 等待有效观战数据'
              : 'Demo 试播 · 等待游戏启动或配置恢复'
            : compact && streamReminderText
              ? streamReminderText
              : compact && guidance?.interMapReminder
                ? '图间已超过 10 分钟，请确认下一图准备情况。'
                : (guidance?.task ?? '正在读取制作状态')}
        </strong>
      ) : null}
      {guidance && !compact && !trial?.active ? (
        <>
          {guidance.result && ['map_end', 'match_end'].includes(guidance.phase) ? (
            <p>{guidance.result}</p>
          ) : null}
          {guidance.nextMap && guidance.phase !== 'live' ? (
            <p>下一图 · {guidance.nextMap.replace(/^de_/, '')}</p>
          ) : null}
          {guidance.nextStep ? <p>{guidance.nextStep}</p> : null}
          {guidance.interMapReminder ? (
            <p role="status">图间已超过 10 分钟，请确认下一图准备情况。</p>
          ) : null}
          {streamReminderText ? (
            <p role={reminder ? 'status' : undefined}>{streamReminderText}</p>
          ) : null}
          {guidance.rivalhubUrl && ['map_end', 'match_end'].includes(guidance.phase) ? (
            <a
              href={guidance.rivalhubUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => {
                if (!isDesktopHost()) return;
                event.preventDefault();
                void desktopInvoke('open_rivalhub_workbench', {
                  url: event.currentTarget.href,
                }).catch(() => setError('打开失败，请在浏览器中访问 RivalHub。'));
              }}
            >
              {guidance.phase === 'match_end'
                ? '打开 RivalHub 完成赛后任务'
                : '打开 RivalHub 本场工作台'}
            </a>
          ) : null}
        </>
      ) : null}
      {compact ? (
        <a
          href="/"
          onClick={(event) => {
            if (!isDesktopHost()) return;
            event.preventDefault();
            void desktopInvoke('open_main', { path: '/' }).catch(() =>
              setError('打开制作中心失败，请重试。'),
            );
          }}
        >
          制作任务与详情 →
        </a>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
