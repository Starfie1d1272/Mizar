import './mixer.css';
import { useRef, useState } from 'react';
import { useLocalRead } from '../preparation/client';
import { Button } from '../ui';

import type {
  MixerChannel as Channel,
  MixerStatus,
  MixerCommandResult,
} from '@mizar/protocol/mixer';

const labels: Record<Channel, string> = {
  game: '游戏',
  remoteCommentary: '其他解说',
  microphone: '麦克风',
  music: '音乐',
};
const compactLabels: Record<Channel, string> = {
  microphone: '麦克风',
  game: '游戏声音',
  remoteCommentary: '其他解说',
  music: 'BGM',
};
const channels: Channel[] = ['game', 'remoteCommentary', 'microphone', 'music'];
const compactChannels: Channel[] = ['microphone', 'game', 'remoteCommentary', 'music'];

export type MixerUpdateResult =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

export interface MixerState {
  readonly state: MixerStatus | null;
  readonly busy: boolean;
  readonly error: string;
  readonly update: (
    channel: Channel,
    change: { volume?: number; muted?: boolean },
  ) => Promise<MixerUpdateResult>;
}

export function useMixerState(enabled = true): MixerState {
  const [refresh, setRefresh] = useState(0);
  const state = useLocalRead<MixerStatus>(enabled ? '/local/v1/mixer' : null, 2000, refresh);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error, setError] = useState('');
  async function update(
    channel: Channel,
    change: { volume?: number; muted?: boolean },
  ): Promise<MixerUpdateResult> {
    if (!state) return { ok: false, message: '混音状态尚未就绪，请稍后重试。' };
    if (inFlight.current) return { ok: false, message: '已有音频操作正在进行，请稍候重试。' };
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/operator/mixer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: state.revision, channel, ...change }),
        signal: AbortSignal.timeout(15000),
      });
      const result = (await response.json()) as MixerCommandResult;
      if (!response.ok || result.status !== 'confirmed') {
        const message =
          result.message ??
          (result.status === 'unknown' ? '结果未确认，请核对 OBS。' : '操作未完成，请核对状态。');
        setError(message);
        return { ok: false, message };
      }
      return { ok: true };
    } catch {
      const message = '操作结果未确认，请核对 OBS。';
      setError(message);
      return { ok: false, message };
    } finally {
      setRefresh((value) => value + 1);
      inFlight.current = false;
      setBusy(false);
    }
  }
  return { state, busy, error, update };
}

function MuteIcon({ muted }: { muted: boolean }) {
  return muted ? (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        fill="currentColor"
        d="M8.5 2.5 4.8 5.5H2.5v5h2.3l3.7 3V2.5Zm4.7 3.2-1.1-1.1L10.5 6.2 8.9 4.6 7.8 5.7l1.6 1.6-1.6 1.6 1.1 1.1 1.6-1.6 1.6 1.6 1.1-1.1-1.6-1.6 1.6-1.6Z"
      />
    </svg>
  ) : (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        fill="currentColor"
        d="M8.5 2.5 4.8 5.5H2.5v5h2.3l3.7 3V2.5Zm2.4 2.4-.9.9a3 3 0 0 1 0 4.4l.9.9a4.3 4.3 0 0 0 0-6.2Zm1.9-1.9-.9.9a5.6 5.6 0 0 1 0 8.2l.9.9a6.9 6.9 0 0 0 0-10Z"
      />
    </svg>
  );
}

export function Mixer({
  musicOnly = false,
  embedded = false,
  compact = false,
  mixer,
}: {
  musicOnly?: boolean;
  embedded?: boolean;
  compact?: boolean;
  mixer?: MixerState;
}) {
  const internalMixer = useMixerState(mixer === undefined);
  const { state, busy, error, update } = mixer ?? internalMixer;
  const [draft, setDraft] = useState<{ channel: Channel; volume: number } | null>(null);

  const visibleChannels = musicOnly
    ? (['music'] as Channel[])
    : state?.channels.game.name === '桌面混音'
      ? (compact ? compactChannels : channels).filter((channel) => channel !== 'remoteCommentary')
      : compact
        ? compactChannels
        : channels;

  async function commitUpdate(channel: Channel, change: { volume?: number; muted?: boolean }) {
    try {
      await update(channel, change);
    } finally {
      setDraft(null);
    }
  }

  return (
    <section
      className={`audio-mixer${musicOnly || embedded || compact ? ' audio-mixer--embedded' : ''}${compact ? ' audio-mixer--compact' : ''}`}
      aria-label={musicOnly ? '音乐总控' : '音频混音'}
    >
      {!musicOnly && !embedded && !compact && (
        <div className="audio-mixer__heading">
          <h2>音频混音</h2>
          <span>调整节目输出音量</span>
        </div>
      )}
      <div className="audio-mixer__channels">
        {visibleChannels.map((channel) => {
          const item = state?.channels[channel];
          const available =
            item?.control === 'available' && item.volume !== null && item.muted !== null;
          const value = draft?.channel === channel ? draft.volume : item?.volume;
          const label =
            channel === 'game' && item?.name === '桌面混音'
              ? '桌面混音'
              : compact
                ? compactLabels[channel]
                : labels[channel];
          const status =
            item?.control === 'held'
              ? '手动'
              : item?.control === 'unbound'
                ? '未绑定'
                : item?.control === 'available'
                  ? item.muted
                    ? '已静音'
                    : '已连接'
                  : '待确认';
          const micMutedAlert =
            channel === 'microphone' && item?.control === 'available' && item.muted === true;
          const commit = () => {
            if (draft?.channel === channel) void commitUpdate(channel, { volume: draft.volume });
          };
          if (compact) {
            return (
              <div className="audio-mixer__channel" key={channel}>
                <div className="audio-mixer__title">
                  <strong data-muted={micMutedAlert ? 'true' : undefined}>{label}</strong>
                  <div className="audio-mixer__meta">
                    <output data-unavailable={!available ? 'true' : undefined}>
                      {!available ? status : value == null ? '—' : `${Math.round(value * 100)}%`}
                    </output>
                    <button
                      type="button"
                      className="audio-mixer__mute-icon"
                      data-muted={micMutedAlert ? 'true' : undefined}
                      disabled={busy || !available}
                      aria-label={`${item?.muted ? '取消' : ''}静音${label}`}
                      aria-pressed={Boolean(item?.muted)}
                      title={item?.muted ? `取消静音${label}` : `静音${label}`}
                      onClick={() => void commitUpdate(channel, { muted: !item!.muted })}
                    >
                      <MuteIcon muted={Boolean(item?.muted)} />
                    </button>
                  </div>
                </div>
                <div className="audio-mixer__control">
                  <input
                    type="range"
                    aria-label={`${label}音量`}
                    min="0"
                    max="1"
                    step="0.01"
                    value={value ?? 0}
                    disabled={busy || !available}
                    onChange={(event) => setDraft({ channel, volume: Number(event.target.value) })}
                    onPointerUp={commit}
                    onKeyUp={commit}
                    onBlur={commit}
                  />
                </div>
              </div>
            );
          }
          return (
            <div className="audio-mixer__channel" key={channel}>
              <div className="audio-mixer__title">
                <strong>{label}</strong>
                <span>{status}</span>
              </div>
              <div className="audio-mixer__control">
                <input
                  type="range"
                  aria-label={`${label}音量`}
                  min="0"
                  max="1"
                  step="0.01"
                  value={value ?? 0}
                  disabled={busy || !available}
                  onChange={(event) => setDraft({ channel, volume: Number(event.target.value) })}
                  onPointerUp={commit}
                  onKeyUp={commit}
                  onBlur={commit}
                />
                <output>{value == null ? '—' : `${Math.round(value * 100)}%`}</output>
                <Button
                  disabled={busy || !available}
                  aria-label={`${item?.muted ? '取消' : ''}静音${label}`}
                  onClick={() => void commitUpdate(channel, { muted: !item!.muted })}
                >
                  {item?.muted ? '取消静音' : '静音'}
                </Button>
              </div>
              {item?.control === 'held' && (
                <small>
                  {channel === 'music'
                    ? '请在音乐页核对 OBS，并使用“恢复自动音乐”。'
                    : channel === 'game'
                      ? '请核对 OBS；中场自动控制暂停时可在场景策略恢复。'
                      : '请在 OBS 核对来源和音量。'}
                </small>
              )}
              {item?.message && <small>{item.message}</small>}
            </div>
          );
        })}
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
