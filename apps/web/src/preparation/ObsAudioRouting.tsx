import { useEffect, useRef, useState } from 'react';
import type { ObsAudioRoutingStatus } from '@mizar/protocol/obs';
import { Button, Select } from '../ui';
import { Mixer } from '../audio/Mixer';

import { ObsAudioMeter } from './ObsAudioMeter';
import { ObsAudioDevices } from './ObsAudioDevices';

export function ObsAudioRouting({ outputActive }: { outputActive: boolean }) {
  const [commentary, setCommentary] = useState<{
    revision: string;
    preference: {
      mode: 'autoTeamspeak' | 'application' | 'existingInput' | 'disabled';
      window?: string;
    };
  } | null>(null);
  const [status, setStatus] = useState<ObsAudioRoutingStatus | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [applications, setApplications] = useState<{
    revision: string;
    candidates: { id: string; label: string }[];
  } | null>(null);
  const [application, setApplication] = useState('');
  const [existingInput, setExistingInput] = useState('');
  // This is only a suggested target; no OBS configuration changes until confirmed.
  const [targetMode, setTargetMode] = useState<'desktop' | 'independent'>('desktop');
  const targetInitialized = useRef(false);
  async function refreshCommentary() {
    const response = await fetch('/local/v1/obs/remote-commentary', { cache: 'no-store' });
    if (!response.ok) throw new Error('无法读取远端解说设置。');
    setCommentary((await response.json()) as typeof commentary);
  }
  useEffect(() => {
    void refresh().catch(() => setMessage('无法读取 OBS 音频来源，请检查连接。'));
    void Promise.resolve()
      .then(() => fetch('/local/v1/obs/remote-commentary', { cache: 'no-store' }))
      .then((response) => {
        if (!response.ok) throw new Error('unavailable');
        return response.json();
      })
      .then((value: typeof commentary) => setCommentary(value))
      .catch(() => setMessage('无法读取远端解说设置。'));
  }, []);
  async function setMode(mode: 'autoTeamspeak' | 'disabled') {
    if (!commentary) return;
    const response = await fetch('/operator/obs/remote-commentary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, revision: commentary.revision }),
    });
    if (!response.ok) {
      await refreshCommentary().catch(() => undefined);
      const result = (await response.json()) as { message?: string };
      throw new Error(result.message ?? '设置未确认，请核对后重试。');
    }
    await refreshCommentary().catch(() => {
      throw new Error('选择已保存，但解说设置刷新失败；请重新读取后核对。');
    });
    setApplications(null);
    setApplication('');
    const current = await refresh();
    if (current.mode === 'independent') await prepareCommentary();
    else setMessage('已保存独立分路的解说设置。');
  }
  async function listApplications() {
    const response = await fetch('/operator/obs/remote-commentary/applications', {
      method: 'POST',
    });
    if (!response.ok)
      throw new Error(
        '无法读取应用窗口；请确认 OBS 已连接、场景已准备。首次读取可能需要停止输出。',
      );
    setApplications((await response.json()) as NonNullable<typeof applications>);
    setApplication('');
  }
  async function selectApplication() {
    if (!applications || !application) return;
    const response = await fetch('/operator/obs/remote-commentary/application', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: applications.revision, selectionId: application }),
    });
    if (!response.ok) {
      const result = (await response.json()) as { message?: string };
      throw new Error(result.message ?? '应用列表已变化，请重新读取并选择。');
    }
    setApplications(null);
    setApplication('');
    await refreshCommentary().catch(() => {
      throw new Error('应用已保存，但解说设置刷新失败；请重新读取后核对。');
    });
    const current = await refresh();
    if (current.mode === 'independent') await prepareCommentary();
    else setMessage('已保存独立分路的解说应用。');
  }
  async function bindExistingInput() {
    if (!status || !existingInput) return;
    const response = await fetch('/operator/obs/audio-routing', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        revision: status.revision,
        role: 'remoteCommentary',
        selectionId: existingInput,
      }),
    });
    if (!response.ok) throw new Error('来源绑定未确认，请刷新后重试。');
    const [current] = await Promise.all([refresh(), refreshCommentary()]);
    if (current.mode === 'independent') await prepareCommentary();
    else setMessage('已保存独立分路的 OBS 解说来源。');
  }
  async function prepareCommentary() {
    const configured = await fetch('/operator/obs/commentary-prepare', { method: 'POST' });
    if (!configured.ok) {
      const result = (await configured.json()) as { message?: string };
      throw new Error(result.message ?? '解说音频尚未准备，请检查 OBS。');
    }
    const result = (await configured.json()) as { findings: { code: string; message: string }[] };
    await Promise.all([refresh(), refreshCommentary()]);
    const pending =
      result.findings.find((finding) => finding.code === 'commentary_pending') ??
      result.findings[0];
    setMessage(pending?.message ?? '解说音频配置已准备，请让解说说话并录制试听。');
  }
  async function refresh() {
    const response = await fetch('/local/v1/obs/audio-routing', { cache: 'no-store' });
    if (!response.ok) throw new Error('无法读取 OBS 音频来源，请检查连接。');
    const current = (await response.json()) as ObsAudioRoutingStatus;
    if (!targetInitialized.current) {
      targetInitialized.current = true;
      setTargetMode(current.mode === 'desktop' ? 'independent' : 'desktop');
    }
    setStatus(current);
    setExistingInput('');
    return current;
  }
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setMessage('');
    try {
      await action();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '操作未完成。');
    } finally {
      setBusy(false);
    }
  }
  async function switchMode(mode: 'desktop' | 'independent') {
    if (!status) return;
    const response = await fetch('/operator/obs/audio-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: status.revision, mode }),
    });
    const result = (await response.json()) as {
      message?: string;
      findings?: { message: string }[];
    };
    await Promise.all([refresh(), refreshCommentary()]).catch(() => undefined);
    if (!response.ok)
      throw new Error(result.message ?? '切换未确认，请在 OBS 核对音源与直播电平，再重试。');
    setMessage(
      result.findings?.[0]?.message ??
        (mode === 'desktop' ? '已应用桌面混音，请录制试听。' : '已应用独立分路，请录制试听。'),
    );
  }
  const currentMode = status?.mode ?? 'unknown';
  return (
    <div className="sound-sources__routing">
      <div className="sound-sources__mode">
        <strong>
          {currentMode === 'desktop'
            ? '桌面混音'
            : currentMode === 'independent'
              ? '独立分路'
              : '音频模式待确认'}
        </strong>
        {currentMode === 'desktop' && <span>游戏和语音随桌面声音一起收录，麦克风可单独调整。</span>}
        {currentMode === 'independent' && <span>游戏、其他解说和麦克风可分别调整。</span>}
      </div>
      <Mixer embedded />
      {!busy && currentMode !== 'unknown' && (
        <ObsAudioMeter
          key={`meter:${status?.revision ?? 'unavailable'}`}
          mode={currentMode}
          sourceNames={{
            桌面声音: status?.candidates.find(
              (candidate) => candidate.uuid === status.desktop?.inputUuid,
            )?.name,
            游戏声音: status?.bindings.game?.valid
              ? (status.bindings.game.name ?? undefined)
              : undefined,
            其他解说: status?.bindings.remoteCommentary?.valid
              ? (status.bindings.remoteCommentary.name ?? undefined)
              : undefined,
            麦克风:
              status?.mode === 'desktop'
                ? status.desktopMicrophone?.valid
                  ? (status.desktopMicrophone.name ?? undefined)
                  : undefined
                : status?.bindings.microphone?.valid
                  ? (status.bindings.microphone.name ?? undefined)
                  : undefined,
          }}
        />
      )}
      <ObsAudioDevices
        key={`devices:${status?.revision ?? 'unavailable'}`}
        disabled={outputActive || busy || !status}
      />
      {message && <p role="status">{message}</p>}
      <details className="sound-sources__advanced">
        <summary>高级音频设置</summary>
        <h3>切换音频模式</h3>
        <p>
          桌面混音采集所选播放设备上的声音，无法分别调节游戏与解说；麦克风仍单独控制。OBS 32+
          会自动对同设备监听进行去重，实际听感请在 OBS 核对并录制试听。
        </p>
        <details>
          <summary>核对播放设备（包括 Sonar Chat / Gaming）</summary>
          <ol>
            <li>
              停止直播与录像后，在 TeamSpeak 的播放设置和 Windows 音量混合器中核对实际输出设备。
              Sonar Chat 与 Gaming 是不同设备；只采集其中一路不会自动包含另一路。
            </li>
            <li>
              在下方读取设备，核对「桌面声音」所选设备，不要仅凭“默认”判断。
              若游戏与解说输出到不同设备，请保留独立分路，或先在播放端明确混合到同一设备。
            </li>
            <li>
              使用下方「采集设备」设置固定的桌面声音和麦克风，不要另建或绑定任意 OBS 来源。 Mizar
              会维护专用集合中的来源；请勿额外启用全局桌面音频。
            </li>
            <li>
              切换后让远端解说说话，并分别播放游戏和音乐，录制试听确认三者齐全且没有重复声音。
              核对失败时保留原有可用配置，不要在直播中试切模式。
            </li>
          </ol>
        </details>
        <Button disabled={busy} onClick={() => void run(refresh)}>
          读取 OBS 音频来源
        </Button>
        {status && (
          <>
            {status.desktop && (
              <p>
                当前 OBS 桌面来源：
                {status.candidates.find((candidate) => candidate.uuid === status.desktop?.inputUuid)
                  ?.name ?? '未找到，请检查 OBS'}
                。停止输出后，可在下方更换采集设备。
              </p>
            )}
            <Select
              label="切换目标"
              value={targetMode}
              disabled={busy}
              onChange={(event) => {
                setTargetMode(event.target.value as 'desktop' | 'independent');
              }}
            >
              <option value="desktop">桌面混音（新设置推荐）</option>
              <option value="independent">独立分路</option>
            </Select>
            <Button disabled={busy} onClick={() => void run(() => switchMode(targetMode))}>
              {targetMode === status.mode
                ? '重新应用当前模式'
                : targetMode === 'desktop'
                  ? '切换桌面混音'
                  : '切换独立分路'}
            </Button>
          </>
        )}
        <h3>远端解说音频</h3>
        <p className="obs-audio-commentary-current">
          分离采集选择：
          {commentary
            ? (
                {
                  autoTeamspeak: '自动识别 TeamSpeak',
                  application: commentary.preference.window
                    ? `已选择应用：${commentary.preference.window.split(':')[0]!.replaceAll('#3A', ':').replaceAll('#22', '#')}`
                    : '已选择应用',
                  existingInput: '已选择 OBS 来源',
                  disabled: '已停用',
                } as const
              )[commentary.preference.mode]
            : '读取中'}
        </p>
        <Button
          disabled={busy || !commentary}
          onClick={() => void run(() => setMode('autoTeamspeak'))}
        >
          自动识别 TeamSpeak
        </Button>{' '}
        <Button
          disabled={busy || !commentary || commentary.preference.mode === 'disabled'}
          onClick={() => void run(() => setMode('disabled'))}
        >
          停用独立解说
        </Button>{' '}
        <Button disabled={busy} onClick={() => void run(listApplications)}>
          选择其他应用
        </Button>
        {applications && (
          <div className="obs-audio-application-choice">
            <Select
              label="应用窗口"
              value={application}
              disabled={busy}
              onChange={(event) => setApplication(event.target.value)}
            >
              <option value="">请选择应用</option>
              {applications.candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </option>
              ))}
            </Select>{' '}
            <Button disabled={busy || !application} onClick={() => void run(selectApplication)}>
              保存应用
            </Button>{' '}
            <Button
              disabled={busy}
              onClick={() => {
                setApplications(null);
                setApplication('');
              }}
            >
              取消
            </Button>
            {applications.candidates.length === 0 && (
              <p>未检测到应用窗口，请启动应用后重新读取。</p>
            )}
          </div>
        )}
        {status?.collection === 'Mizar 制播' && (
          <details>
            <summary>选择已有 OBS 来源</summary>
            <Select
              label="OBS 解说来源"
              value={existingInput}
              disabled={busy}
              onChange={(event) => setExistingInput(event.target.value)}
            >
              <option value="">请选择来源</option>
              {status.candidates
                .filter(({ name }) => !['桌面声音', '游戏声音', '麦克风'].includes(name))
                .map(({ selectionId, name }) => (
                  <option key={selectionId} value={selectionId}>
                    {name}
                  </option>
                ))}
            </Select>
            <Button disabled={busy || !existingInput} onClick={() => void run(bindExistingInput)}>
              绑定来源
            </Button>
          </details>
        )}
        {status?.mode === 'independent' && (
          <>
            <p>
              解说来源：
              {commentary?.preference.mode === 'disabled'
                ? '已停用'
                : status.bindings.remoteCommentary?.valid
                  ? status.bindings.remoteCommentary.name
                  : '未绑定'}
            </p>
            <Button disabled={busy} onClick={() => void run(prepareCommentary)}>
              重新准备解说音频
            </Button>
          </>
        )}
        <p>
          完成切换后请让其他解说说话并录制试听，同时在 OBS 核对直播音轨和实际播放设备。
          停用独立解说后，桌面混音仍会采集语音应用的声音。
        </p>
        <details className="obs-audio-advanced">
          <summary>来源详情</summary>
          <p>
            游戏声音、其他解说和麦克风使用专用集合内的固定来源。解说应用在上方选择，游戏目标沿用
            Mizar 的游戏准备。
          </p>
          {status && (
            <>
              <p>
                当前 OBS：{status.endpoint}；场景集合：{status.collection}
              </p>
              <ul>
                {status.findings.map((finding) => (
                  <li key={finding}>{finding}</li>
                ))}
              </ul>
            </>
          )}
        </details>
      </details>
    </div>
  );
}
