import { isDesktopHost } from '../../api/desktop-transport';
import { useState } from 'react';
import { Button, Panel, Select, StatusBanner, StatusPill } from '../../ui';
import { desktopInvoke } from '../../api/desktop-client';

import { CS2_FRAME_RATE_OPTIONS, type Cs2FrameRateLimit } from './cs2-frame-rate-options';
import { useCs2Status, type Cs2ConfigStatus } from './cs2-status';

export function Cs2LaunchSettings({
  section = 'all',
}: {
  section?: 'all' | 'graphics' | 'launcher';
} = {}) {
  const showGraphics = section === 'all' || section === 'graphics';
  const showLauncher = section === 'all' || section === 'launcher';
  const desktop = isDesktopHost();
  const { status, refresh, error: statusError } = useCs2Status();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const disabled = !status || busy;
  const qualityLabels = { 'very-high': '最高', high: '高', medium: '中', preserve: '保留原画质' };
  const [draft, setDraft] = useState<Pick<
    Cs2ConfigStatus,
    'qualityPreset' | 'frameRateLimit' | 'preferMulnx'
  > | null>(null);
  const [saved, setSaved] = useState(false);
  const preferences = draft ?? status;
  const dirty = Boolean(
    draft &&
    status &&
    ((showGraphics &&
      (draft.qualityPreset !== status.qualityPreset ||
        draft.frameRateLimit !== status.frameRateLimit)) ||
      (showLauncher && draft.preferMulnx !== status.preferMulnx)),
  );
  function edit(next: NonNullable<typeof draft>) {
    setDraft(next);
    setSaved(false);
    setError('');
  }
  async function save() {
    if (disabled || !preferences || !dirty) return;
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      await desktopInvoke('set_cs2_preferences', {
        qualityPreset: preferences.qualityPreset,
        frameRateLimit: preferences.frameRateLimit,
        preferMulnx: preferences.preferMulnx ?? false,
      });
      setSaved(true);
      refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '启动设置未保存，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Panel className="settings-card">
      <div className="preparation-check-heading">
        <h2>
          {section === 'graphics'
            ? '游戏画质与帧率'
            : section === 'launcher'
              ? '游戏启动方式'
              : '下次启动设置'}
        </h2>
        {showLauncher ? <StatusPill tone="info">2.x 实验功能</StatusPill> : null}
      </div>
      <p>
        {section === 'launcher'
          ? '切换下次启动游戏使用的启动方式，不改变当前游戏进程。'
          : '画质与帧率在下次启动游戏时生效，不改变当前游戏画面。'}
      </p>
      {desktop ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="settings-fields">
            {showLauncher ? (
              <Select
                label="游戏启动方式"
                value={preferences?.preferMulnx ? 'mulnx' : 'steam'}
                disabled={disabled}
                onChange={(event) => {
                  if (preferences)
                    edit({ ...preferences, preferMulnx: event.target.value === 'mulnx' });
                }}
              >
                <option value="steam">标准启动</option>
                <option value="mulnx">TakeSense 官方启动器（原 MulNX）</option>
              </Select>
            ) : null}
            {showGraphics ? (
              <>
                <Select
                  label="游戏画质"
                  value={preferences?.qualityPreset ?? 'medium'}
                  disabled={disabled}
                  onChange={(event) => {
                    if (preferences)
                      edit({
                        preferMulnx: preferences.preferMulnx ?? false,
                        qualityPreset: event.target.value as Cs2ConfigStatus['qualityPreset'],
                        frameRateLimit: preferences.frameRateLimit,
                      });
                  }}
                >
                  {Object.entries(qualityLabels).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
                <Select
                  label="游戏帧率上限"
                  value={preferences?.frameRateLimit ?? 60}
                  disabled={disabled}
                  onChange={(event) => {
                    if (preferences)
                      edit({
                        preferMulnx: preferences.preferMulnx ?? false,
                        qualityPreset: preferences.qualityPreset,
                        frameRateLimit: Number(event.target.value) as Cs2FrameRateLimit,
                      });
                  }}
                >
                  {CS2_FRAME_RATE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.launchLabel}
                    </option>
                  ))}
                </Select>
              </>
            ) : null}
          </div>
          {showLauncher && preferences?.preferMulnx ? (
            <p>
              TakeSense
              为实验性启动方式，首次进入工作台时需联网自动下载准备；如遇平台冲突请先退出冲突程序。仅用于离线
              Demo 或已授权观战。
            </p>
          ) : null}
          {showGraphics ? (
            <>
              {status?.nativeHudToggle ? <p>按 H 切换 CS2 原生 HUD</p> : null}
              {status?.spectatorWarning ? (
                <StatusBanner tone="warning">{status.spectatorWarning}</StatusBanner>
              ) : null}
              <p>默认 60 帧／秒，为雷达与 OBS 留出图形资源。30 帧／秒适合资源紧张或 30 帧播出。</p>
              {preferences?.frameRateLimit === 0 ? (
                <StatusBanner tone="danger">
                  不限帧可能占满图形资源，导致雷达或播出画面卡顿。
                </StatusBanner>
              ) : null}
              {preferences?.qualityPreset === 'medium' ? (
                <p>中画质采用游戏原生预设，包含 FSR 缩放，画面清晰度会降低。</p>
              ) : null}
            </>
          ) : null}
          <div className="settings-save-row">
            <Button type="submit" variant="primary" disabled={disabled || !dirty}>
              {busy ? '保存中…' : section === 'graphics' ? '保存画质与帧率' : '保存启动设置'}
            </Button>
            <span role="status">
              {saved
                ? '已保存，下次启动生效。'
                : dirty
                  ? '有未保存的修改'
                  : '修改后保存，下次启动生效。'}
            </span>
          </div>
        </form>
      ) : null}
      {showGraphics ? (
        <details className="settings-details">
          <summary>启动方式说明</summary>
          <p>无边框窗口 · 分辨率适配工作台</p>
          <p>游戏与 OBS 分别自动准备；OBS 首次使用需启用 WebSocket 服务器。</p>
          <p>
            解说配置包含数字键 1–9 与 0 的观战选择及 CS2 原生 HUD 切换。
            键位无法应用或恢复时会显示原因。
          </p>
          <div>
            <code>-console -allow_third_party_software -worldwide</code>
            <p>
              仅传给本次 Steam 启动，Steam
              中保存的启动项保持原样。第三方软件选项可能影响信任系数。工作台会按屏幕可用空间调整游戏尺寸。
            </p>
            <p>
              本次帧率同时应用到游戏配置和启动时加载的配置文件，退出后恢复。存在无法处理的冲突时会提示检查配置。
            </p>
          </div>
          <p>结束本次制作或退出 Mizar 时关闭本次游戏并恢复设置。返回设置和隐藏工作区会保留游戏。</p>
        </details>
      ) : null}
      {error || statusError ? (
        <StatusBanner tone="danger">{error || statusError}</StatusBanner>
      ) : null}
    </Panel>
  );
}
