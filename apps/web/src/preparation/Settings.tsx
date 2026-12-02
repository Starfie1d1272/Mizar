import { isDesktopHost } from '../workspace/desktop-transport';
import type { DesktopResult } from '@mizar/protocol/desktop-ipc';
import { ObserverSettingsPanel, GameAutomationSettingsPanel } from './ObserverSettings';
import { ObsSettings } from './ObsSettings';
import { CameraSettings } from '../orchestration/CameraSettings';
import { MulnxToolControls } from '../orchestration/MulnxToolControls';
import type { OrchestrationView } from '@mizar/protocol/orchestration';
import { Cs2ConsoleSettings } from '../debug/Cs2ConsoleSettings';
import { SupportExport } from '../debug/SupportExport';
import { SoundSettings } from '../audio/SoundSettings';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Panel, StatusBanner, StatusPill } from '../ui';
import { desktopInvoke } from '../workspace/client';
import { RivalHubPreparationPanel } from '../operator/RivalHubPreparationPanel';
import { useLocalRead, type Production } from './client';
import { Cs2Recovery } from './Cs2Recovery';
import { Cs2BackupImport } from './Cs2BackupImport';
import { Cs2LaunchSettings } from './Cs2LaunchSettings';
import { SteamAvatarSettings } from './SteamAvatarSettings';
import { UpdateSettings } from './UpdateSettings';
import { ResourceSettings } from './ResourceSettings';

type ReadPhase = 'unknown' | 'checking' | 'ready' | 'failed';

// Native diagnostics retain details. Show only the known tool phase here, never raw IPC errors.
function statusReadReason(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  const phase = message.match(/失败（(启动工具|读取输出|等待工具|解析输出编码|解析结果)）/)?.[1];
  if (phase) return `检测工具失败（${phase}）。`;
  return error instanceof Error && error.name === 'TimeoutError'
    ? '桌面检测请求超时。'
    : '桌面检测请求失败。';
}

export function Settings({
  tab,
  expandExperimental = false,
}: {
  tab: string;
  expandExperimental?: boolean;
}) {
  const [experimentalOpen, setExperimentalOpen] = useState(expandExperimental);
  const camera = useLocalRead<OrchestrationView>(
    tab === 'advanced' ? '/local/v1/orchestration' : null,
  );
  const production = useLocalRead<Production>(isDesktopHost() ? '/local/v1/production' : null);
  const readiness =
    useLocalRead<{ id: string; label: string; ready: boolean; reason: string }[]>(
      '/local/v1/readiness',
    );
  const gameData = readiness?.find((item) => item.id === 'game-data');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [gsi, setGsi] = useState<DesktopResult<'gsi_status'> | null>(null);
  const [cs2, setCs2] = useState<DesktopResult<'cs2_host_status'> | null>(null);
  const [gsiPhase, setGsiPhase] = useState<ReadPhase>(isDesktopHost() ? 'checking' : 'unknown');
  const [cs2Phase, setCs2Phase] = useState<ReadPhase>(isDesktopHost() ? 'checking' : 'unknown');
  const [gsiError, setGsiError] = useState('');
  const [cs2Error, setCs2Error] = useState('');
  const statusRequest = useRef(0);
  // Installation reads its final status directly; only external notifications trigger another read.
  const ownConfiguredEvent = useRef<Event | null>(null);
  const readStatus = useCallback(async () => {
    if (!isDesktopHost()) return null;
    const request = ++statusRequest.current;
    const [nextGsi] = await Promise.all([
      desktopInvoke('gsi_status')
        .then((next) => {
          if (request !== statusRequest.current) return null;
          setGsi(next);
          setGsiPhase('ready');
          return next;
        })
        .catch((error: unknown) => {
          if (request === statusRequest.current) {
            setGsiPhase('failed');
            setGsiError(statusReadReason(error));
          }
          return null;
        }),
      desktopInvoke('cs2_host_status')
        .then((next) => {
          if (request !== statusRequest.current) return;
          setCs2(next);
          setCs2Phase('ready');
        })
        .catch((error: unknown) => {
          if (request === statusRequest.current) {
            setCs2Phase('failed');
            setCs2Error(statusReadReason(error));
          }
        }),
    ]);
    return request === statusRequest.current ? nextGsi : null;
  }, []);
  const refreshGsi = useCallback(() => {
    setGsiPhase('checking');
    setCs2Phase('checking');
    setGsiError('');
    setCs2Error('');
    setGsi(null);
    setCs2(null);
    return readStatus();
  }, [readStatus]);
  useEffect(() => {
    const requests = statusRequest;
    void readStatus();
    const reload = (event: Event) => {
      if (event !== ownConfiguredEvent.current) void refreshGsi();
    };
    window.addEventListener('mizar:gsi-configured', reload);
    return () => {
      requests.current++;
      window.removeEventListener('mizar:gsi-configured', reload);
    };
  }, [readStatus, refreshGsi]);
  async function action(run: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await run();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '操作未完成。');
      if (tab === 'environment') await refreshGsi().catch(() => {});
    } finally {
      setBusy(false);
    }
  }
  const gsiInstallButton = (
    <Button
      disabled={busy}
      variant={
        gsiPhase === 'ready' && !gsi?.readFailed && (!gsi?.installed || gsi?.conflict)
          ? 'primary'
          : 'secondary'
      }
      onClick={() =>
        void action(async () => {
          await desktopInvoke('configure_gsi', { restore: false, choose: false });
          const event = new Event('mizar:gsi-configured');
          ownConfiguredEvent.current = event;
          window.dispatchEvent(event);
          ownConfiguredEvent.current = null;
          const next = await refreshGsi();
          setMessage(
            next?.installed && !next.conflict && !next.readFailed
              ? 'GSI 文件已配置，请重新启动 CS2 以加载配置。'
              : '已执行安装检查，请处理上方列出的问题后重新检查。',
          );
        })
      }
    >
      {gsi?.conflict ? '修复 GSI' : '安装 GSI'}
    </Button>
  );
  return (
    <>
      {tab === 'general' ? (
        <div className="settings-tab-stack">
          <section className="settings-section" aria-labelledby="settings-section-sound">
            <h2 id="settings-section-sound" className="settings-section__title">
              声音与音乐
            </h2>
            <SoundSettings />
          </section>
          <section className="settings-section" aria-labelledby="settings-section-spectator">
            <h2 id="settings-section-spectator" className="settings-section__title">
              观战显示
            </h2>
            <div className="settings-grid">
              <ObserverSettingsPanel section="nickname" />
              <SteamAvatarSettings />
            </div>
          </section>
        </div>
      ) : tab === 'advanced' ? (
        <div className="settings-tab-stack">
          <section className="settings-section" aria-labelledby="settings-section-platform">
            <h2 id="settings-section-platform" className="settings-section__title">
              赛事平台与提前提示
            </h2>
            <div className="settings-grid">
              <RivalHubPreparationPanel mode="settings" />
              <ObserverSettingsPanel section="early-hint" />
            </div>
          </section>
          <section className="settings-section" aria-labelledby="settings-section-experimental">
            <h2 id="settings-section-experimental" className="settings-section__title">
              实验功能
            </h2>
            <Panel className="settings-card settings-card--wide">
              <details
                className="settings-experimental"
                open={experimentalOpen}
                onToggle={(event) => setExperimentalOpen(event.currentTarget.open)}
              >
                <summary className="settings-experimental__summary">
                  <span>2.x 实验功能</span>
                  <span className="settings-experimental__subtitle">
                    点击展开 MulNX 启动与自动运镜设置
                  </span>
                  <StatusPill tone="info">2.x 实验功能</StatusPill>
                </summary>
                <p className="settings-experimental__hint">
                  包含 MulNX
                  启动方式与自动化、自动运镜及运镜工具维护。默认不影响常规观战与制播流程。
                </p>
                <div className="settings-experimental__content">
                  <div className="settings-grid">
                    <Cs2LaunchSettings section="launcher" />
                    <GameAutomationSettingsPanel />
                  </div>
                  <CameraSettings />
                  <Panel className="settings-card">
                    <div className="preparation-check-heading">
                      <h2>运镜工具维护</h2>
                      <StatusPill tone="info">2.x 实验功能</StatusPill>
                    </div>
                    <p>在资源管理中查看运镜工具版本与状态。</p>
                    <a href="/packages">管理资源</a>
                    <MulnxToolControls tool={camera?.tool} runtimeOnly />
                  </Panel>
                </div>
              </details>
            </Panel>
          </section>
          <section className="settings-section" aria-labelledby="settings-section-maintenance">
            <h2 id="settings-section-maintenance" className="settings-section__title">
              更新与诊断支持
            </h2>
            <div className="settings-grid advanced-settings-layout">
              <div className="advanced-settings-column">
                <UpdateSettings />
                <ResourceSettings />
              </div>
              <SupportExport />
            </div>
          </section>
        </div>
      ) : (
        <div className="settings-tab-stack">
          <section className="settings-section" aria-labelledby="settings-section-obs">
            <h2 id="settings-section-obs" className="settings-section__title">
              OBS 连接与节目
            </h2>
            <ObsSettings />
          </section>
          <section className="settings-section" aria-labelledby="settings-section-cs2">
            <h2 id="settings-section-cs2" className="settings-section__title">
              CS2 与游戏配置
            </h2>
            <div className="game-settings-layout">
              {!isDesktopHost() ? (
                <div className="game-settings-desktop-notice">
                  <StatusBanner tone="info">请在 Mizar 桌面应用中管理 CS2 与 GSI。</StatusBanner>
                </div>
              ) : null}
              <div className="game-settings-current">
                <Panel className="settings-card game-settings-connection">
                  <div className="preparation-check-heading">
                    <h2>游戏连接</h2>
                    <StatusPill
                      tone={
                        gsiPhase === 'failed' || gsi?.readFailed || gsi?.conflict
                          ? 'warning'
                          : gsiPhase === 'ready' && gsi?.installed
                            ? 'success'
                            : 'info'
                      }
                    >
                      {gsiPhase === 'unknown'
                        ? '尚未检测 GSI'
                        : gsiPhase === 'checking'
                          ? '正在检测 GSI'
                          : gsiPhase === 'failed' || gsi?.readFailed
                            ? '无法检查 GSI'
                            : gsi?.conflict
                              ? '需检查'
                              : gsi?.installed
                                ? 'GSI 文件已配置'
                                : '待安装 GSI'}
                    </StatusPill>
                  </div>
                  <div className="game-settings-signals">
                    <p>
                      {cs2Phase === 'unknown'
                        ? 'CS2 窗口状态待确认'
                        : cs2Phase === 'checking'
                          ? '正在检测 CS2 窗口'
                          : cs2Phase === 'failed'
                            ? '无法读取 CS2 窗口状态'
                            : cs2?.found
                              ? cs2.managed
                                ? 'CS2 窗口已就绪'
                                : '已检测到 CS2，打开工作台后安排窗口'
                              : '等待 CS2 窗口'}
                    </p>
                    <p role="status">
                      {!gameData
                        ? '游戏数据 · 状态待确认'
                        : gameData.ready
                          ? '游戏数据 · 已收到'
                          : `游戏数据 · ${gameData.reason}`}
                    </p>
                  </div>
                  {cs2?.message ? <p role="alert">{cs2.message}</p> : null}
                  {gsiError ? (
                    <StatusBanner tone="warning">
                      GSI 读取失败：{gsiError} 点击「重新检查 CS2 与
                      GSI」重查；详细原因见高级设置中的诊断与支持。
                    </StatusBanner>
                  ) : null}
                  {cs2Error ? (
                    <StatusBanner tone="warning">
                      CS2 窗口读取失败：{cs2Error} 点击「重新检查 CS2 与
                      GSI」重查；详细原因见高级设置中的诊断与支持。
                    </StatusBanner>
                  ) : null}
                  {gsi?.issues?.map((issue) => (
                    <StatusBanner key={issue.code} tone={gsi.readFailed ? 'danger' : 'warning'}>
                      {issue.message}
                    </StatusBanner>
                  ))}
                  {gsi?.endpointConflict ? (
                    <>
                      <p>
                        点击「修复 GSI」，自动备份并停用这些重复配置；可通过「恢复原 GSI
                        配置」撤销。其他接收地址的配置会保留。
                      </p>
                    </>
                  ) : null}
                  {isDesktopHost() ? (
                    <>
                      <div className="preparation-actions">
                        <Button
                          variant={
                            gsiPhase !== 'ready' || gsi?.readFailed || cs2Phase === 'failed'
                              ? 'primary'
                              : 'secondary'
                          }
                          disabled={busy}
                          onClick={() => void action(refreshGsi)}
                        >
                          重新检查 CS2 与 GSI
                        </Button>
                        {!gsi?.installed || gsi?.conflict ? gsiInstallButton : null}
                      </div>
                    </>
                  ) : null}
                  <section aria-label="配置与恢复">
                    <Cs2Recovery production={production} showManagedDetails />
                  </section>
                </Panel>
                <Panel className="settings-card game-settings-maintenance">
                  <h2>安装位置与维护</h2>
                  <p>安装位置、GSI 配置与游戏设置备份在这里分别管理。</p>
                  {isDesktopHost() ? (
                    <details
                      key={String(Boolean(gsi && !gsi.detected))}
                      open={Boolean(gsi && !gsi.detected)}
                    >
                      <summary>安装位置与 GSI 维护</summary>
                      <p>新写入的配置在下次启动 CS2 时加载。</p>
                      <div className="preparation-actions">
                        {gsi?.installed && !gsi.conflict ? gsiInstallButton : null}
                        <Button
                          disabled={busy || (!gsi?.installed && !gsi?.conflict)}
                          onClick={() =>
                            void action(async () => {
                              await desktopInvoke('configure_gsi', {
                                restore: true,
                                choose: false,
                              });
                              await refreshGsi();
                              setMessage('原 GSI 配置已恢复，请重新启动 CS2 以加载配置。');
                            })
                          }
                        >
                          恢复原 GSI 配置
                        </Button>
                        <Button
                          disabled={busy}
                          onClick={() =>
                            void action(async () => {
                              const selected = await desktopInvoke('select_cs2_installation', {
                                executable: false,
                              });
                              if (selected) {
                                await refreshGsi();
                                setMessage(
                                  '已更新 CS2 安装位置并自动完成配置，下次启动 CS2 生效。',
                                );
                              }
                            })
                          }
                        >
                          选择 CS2 安装目录
                        </Button>
                        <Button
                          disabled={busy}
                          onClick={() =>
                            void action(async () => {
                              const selected = await desktopInvoke('select_cs2_installation', {
                                executable: true,
                              });
                              if (selected) {
                                await refreshGsi();
                                setMessage(
                                  '已更新 CS2 安装位置并自动完成配置，下次启动 CS2 生效。',
                                );
                              }
                            })
                          }
                        >
                          选择 cs2.exe
                        </Button>
                        <Button
                          disabled={busy || !gsi?.cfgPath}
                          onClick={() =>
                            void action(() => desktopInvoke('open_cs2_config_directory'))
                          }
                        >
                          打开配置文件夹
                        </Button>
                      </div>
                    </details>
                  ) : null}

                  {isDesktopHost() ? (
                    <details>
                      <summary>游戏设置备份</summary>
                      <Cs2BackupImport />
                      <p>
                        游戏设置备份用于恢复 Mizar 启动前的画质、帧率与观战设置，与 GSI
                        接收配置不同。需要恢复时，上方游戏连接区域会显示处理入口。
                      </p>
                      <Button
                        disabled={busy}
                        onClick={() => void action(() => desktopInvoke('open_cs2_backup'))}
                      >
                        打开游戏设置备份目录
                      </Button>
                    </details>
                  ) : null}
                </Panel>
              </div>
              <div className="game-settings-preferences">
                <Cs2LaunchSettings section="graphics" />
                <Cs2ConsoleSettings />
              </div>
            </div>
          </section>
        </div>
      )}
      {message ? <StatusBanner tone="info">{message}</StatusBanner> : null}
    </>
  );
}
