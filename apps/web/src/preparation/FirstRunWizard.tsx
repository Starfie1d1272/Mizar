import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopResult } from '@mizar/protocol/desktop-ipc';
import { RivalHubAuthCard } from '../operator/RivalHubAuthCard';
import type { UseRivalHubAuthReturn } from '../operator/useRivalHubAuth';
import { Button, Dialog, Panel, StatusBanner, StatusPill } from '../ui';
import { desktopInvoke } from '../workspace/client';
import { isDesktopHost } from '../workspace/desktop-transport';
import { obsCommand, refreshObsStatus, useObsStatus } from '../workspace/obs-client';
import { prepareObs, useObsPreparation } from '../workspace/obs-preparation';

export const ONBOARDING_DISMISSED_KEY = 'mizar:onboarding-dismissed';

export interface FirstRunWizardProps {
  /** 仅用于测试覆盖桌面端宿主判断 */
  desktopHost?: boolean;
  /** 关闭向导后的回调 */
  onDismiss?: () => void;
  /** 可选共享 RivalHub 授权状态 */
  rivalHubAuth?: UseRivalHubAuthReturn;
}

type Step = 1 | 2;
type CheckPhase = 'checking' | 'ready' | 'failed';

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeDismissed() {
  try {
    window.localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
  } catch {
    // 忽略存储不可用时的异常，确保向导可正常关闭
  }
}

function isGsiReady(gsi: DesktopResult<'gsi_status'> | null): boolean {
  return Boolean(gsi?.installed && !gsi.conflict && !gsi.readFailed);
}

export function FirstRunWizard({ desktopHost, onDismiss, rivalHubAuth }: FirstRunWizardProps) {
  const isDesktop = desktopHost ?? isDesktopHost();
  const [dismissed, setDismissed] = useState<boolean>(() => !isDesktop || readDismissed());
  const [stepOverride, setStepOverride] = useState<Step | null>(null);
  const [engaged, setEngaged] = useState(false);

  const [gsi, setGsi] = useState<DesktopResult<'gsi_status'> | null>(null);
  const [gsiPhase, setGsiPhase] = useState<CheckPhase>(
    isDesktop && !dismissed ? 'checking' : 'ready',
  );
  const [gsiMessage, setGsiMessage] = useState('');
  const [gsiBusy, setGsiBusy] = useState(false);
  const gsiRequestRef = useRef(0);

  const obs = useObsStatus();
  const preparation = useObsPreparation(obs?.preparationTask);
  const [obsBusy, setObsBusy] = useState(false);
  const [obsMessage, setObsMessage] = useState('');
  const [obsError, setObsError] = useState('');
  const [obsWaitTimedOut, setObsWaitTimedOut] = useState(false);

  const gsiReady = gsiPhase === 'ready' && isGsiReady(gsi);
  const obsConnected = obs?.connection === 'connected';

  const checkGsi = useCallback(async () => {
    if (!isDesktop) return null;
    const requestId = ++gsiRequestRef.current;
    setGsiPhase('checking');
    setGsiMessage('');
    try {
      const next = await desktopInvoke('gsi_status');
      if (requestId !== gsiRequestRef.current) return null;
      setGsi(next);
      setGsiPhase('ready');
      return next;
    } catch (error) {
      if (requestId !== gsiRequestRef.current) return null;
      setGsiPhase('failed');
      setGsiMessage(error instanceof Error ? error.message : '读取 CS2 与 GSI 状态失败，请重试。');
      return null;
    }
  }, [isDesktop]);

  useEffect(() => {
    if (!isDesktop || dismissed) return;
    const requestId = ++gsiRequestRef.current;
    let active = true;
    void desktopInvoke('gsi_status')
      .then((next) => {
        if (!active || requestId !== gsiRequestRef.current) return;
        setGsi(next);
        setGsiPhase('ready');
      })
      .catch((error: unknown) => {
        if (!active || requestId !== gsiRequestRef.current) return;
        setGsiPhase('failed');
        setGsiMessage(
          error instanceof Error ? error.message : '读取 CS2 与 GSI 状态失败，请重试。',
        );
      });
    return () => {
      active = false;
    };
  }, [isDesktop, dismissed]);

  const autoSilenced = !engaged && gsiPhase !== 'checking' && gsiReady && obsConnected;
  const opened =
    isDesktop &&
    !dismissed &&
    !autoSilenced &&
    (engaged || (gsiPhase !== 'checking' && (!gsiReady || obs !== null || obsWaitTimedOut)));
  const step: Step = stepOverride ?? (!gsiReady ? 1 : 2);
  const setStep = useCallback((nextStep: Step) => {
    setEngaged(true);
    setStepOverride(nextStep);
  }, []);

  // 若 OBS 首次轮询尚未返回，短时间后仍未返回则允许打开向导
  useEffect(() => {
    if (!isDesktop || dismissed || opened || obs !== null) return;
    const timer = window.setTimeout(() => {
      setObsWaitTimedOut(true);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [isDesktop, dismissed, opened, obs]);

  const handleDismiss = useCallback(() => {
    writeDismissed();
    setDismissed(true);
    onDismiss?.();
  }, [onDismiss]);

  async function runGsiAction(task: () => Promise<void>) {
    if (gsiBusy) return;
    setEngaged(true);
    setGsiBusy(true);
    setGsiMessage('');
    try {
      await task();
    } catch (error) {
      setGsiMessage(error instanceof Error ? error.message : '操作未完成，请重试。');
    } finally {
      setGsiBusy(false);
    }
  }

  async function handleSelectCs2Dir() {
    await runGsiAction(async () => {
      const selected = await desktopInvoke('select_cs2_installation', { executable: false });
      if (selected) {
        const next = await checkGsi();
        setGsiMessage(
          isGsiReady(next)
            ? '已更新 CS2 安装目录并完成 GSI 配置，重启 CS2 后生效。'
            : '已更新 CS2 安装目录，请继续检查 GSI 配置。',
        );
      }
    });
  }

  async function handleConfigureGsi() {
    await runGsiAction(async () => {
      await desktopInvoke('configure_gsi', { restore: false, choose: false });
      window.dispatchEvent(new Event('mizar:gsi-configured'));
      const next = await checkGsi();
      setGsiMessage(
        isGsiReady(next)
          ? 'GSI 已配置完成，请重新启动 CS2 以加载配置。'
          : '已执行 GSI 配置，请查看上方状态提示。',
      );
    });
  }

  async function runObsAction(task: () => Promise<void>) {
    if (obsBusy) return;
    setEngaged(true);
    setObsBusy(true);
    setObsError('');
    setObsMessage('');
    try {
      await task();
    } catch (error) {
      setObsError(error instanceof Error ? error.message : 'OBS 操作未完成，请重试。');
    } finally {
      setObsBusy(false);
    }
  }

  async function handleUseLocalObs() {
    await runObsAction(async () => {
      await obsCommand('use-local-connection', { useLocalSettings: true });
      const next = await refreshObsStatus();
      setObsMessage(
        next?.connection === 'connected'
          ? '已采用本机 OBS 连接设置。'
          : '已应用本机 OBS 连接设置，如仍未连接请确认 OBS 已开启 WebSocket 服务。',
      );
    });
  }

  async function handleCheckObs() {
    await runObsAction(async () => {
      await obsCommand('check');
      await refreshObsStatus();
    });
  }

  async function handlePrepareObs() {
    await runObsAction(async () => {
      await prepareObs();
    });
  }

  if (!isDesktop || dismissed || !opened) return null;

  const executableMissing = obs?.facts?.executable === 'not_found';
  const executableAmbiguous = Boolean(
    obs?.findings.some((finding) => finding.code === 'executable_ambiguous'),
  );
  const processStopped = obs?.facts?.process === 'stopped';
  const listenerRefused = obs?.facts?.listener === 'refused';
  const canUseLocalConnection =
    !obsConnected &&
    !executableMissing &&
    !executableAmbiguous &&
    !processStopped &&
    !listenerRefused;

  const obsPreparing = preparation.phase === 'running';
  const obsSceneReady = Boolean(obs?.readiness?.ready);

  return (
    <Dialog
      open={opened}
      title="首次使用准备"
      onClose={handleDismiss}
      showCloseButton={false}
      actions={<Button onClick={handleDismiss}>跳过，稍后在设置中配置</Button>}
    >
      <p>只需确认 CS2 游戏数据接入与 OBS 连接，即可开始使用 Mizar 制播。</p>

      <div className="preparation-tabs" role="tablist" aria-label="配置步骤">
        <Button variant={step === 1 ? 'primary' : 'secondary'} onClick={() => setStep(1)}>
          1. CS2 与 GSI {gsiReady ? '（已就绪）' : ''}
        </Button>
        <Button variant={step === 2 ? 'primary' : 'secondary'} onClick={() => setStep(2)}>
          2. OBS 连接 {obsConnected ? '（已就绪）' : ''}
        </Button>
      </div>

      {step === 1 ? (
        <Panel className="settings-card">
          <div className="preparation-check-heading">
            <h3>步骤 1：CS2 与 GSI</h3>
            <StatusPill
              tone={
                gsiPhase === 'checking'
                  ? 'info'
                  : gsiReady
                    ? 'success'
                    : gsiPhase === 'failed' || gsi?.readFailed || gsi?.conflict
                      ? 'warning'
                      : 'info'
              }
            >
              {gsiPhase === 'checking'
                ? '正在检测'
                : gsiReady
                  ? '已就绪'
                  : gsi?.conflict
                    ? '存在冲突'
                    : gsiPhase === 'failed' || gsi?.readFailed
                      ? '检测失败'
                      : '待配置'}
            </StatusPill>
          </div>

          <p>
            {gsiPhase === 'checking'
              ? '正在自动检测 CS2 安装位置与 GSI 配置…'
              : gsiReady
                ? '已检测到 CS2 安装目录并完成 GSI 配置。若刚刚完成配置，请重启 CS2 使其生效。'
                : !gsi?.detected
                  ? '未自动发现 CS2 安装目录，请手动选择 CS2 目录后再配置 GSI。'
                  : gsi.conflict
                    ? '检测到存在冲突的 GSI 配置文件，点击「一键配置 GSI」可自动备份并修复。'
                    : '已发现 CS2 安装目录，但尚未安装 GSI 配置文件。'}
          </p>

          {gsi?.cfgPath ? <p>配置文件位置：{gsi.cfgPath}</p> : null}

          {gsiMessage ? (
            <StatusBanner tone={gsiPhase === 'failed' ? 'warning' : 'info'}>
              {gsiMessage}
            </StatusBanner>
          ) : null}

          {gsi?.issues?.map((issue) => (
            <StatusBanner key={issue.code} tone={gsi.readFailed ? 'danger' : 'warning'}>
              {issue.message}
            </StatusBanner>
          ))}

          <div className="preparation-actions">
            {!gsiReady ? (
              <>
                <Button
                  variant={!gsi?.detected ? 'primary' : 'secondary'}
                  disabled={gsiBusy || gsiPhase === 'checking'}
                  onClick={() => void handleSelectCs2Dir()}
                >
                  选择 CS2 目录
                </Button>
                <Button
                  variant={gsi?.detected ? 'primary' : 'secondary'}
                  disabled={gsiBusy || gsiPhase === 'checking'}
                  loading={gsiBusy}
                  onClick={() => void handleConfigureGsi()}
                >
                  一键配置 GSI
                </Button>
              </>
            ) : null}
            <Button disabled={gsiBusy || gsiPhase === 'checking'} onClick={() => void checkGsi()}>
              重新检测
            </Button>
            <Button variant={gsiReady ? 'primary' : 'secondary'} onClick={() => setStep(2)}>
              下一步：连接 OBS
            </Button>
          </div>
        </Panel>
      ) : (
        <Panel className="settings-card">
          <div className="preparation-check-heading">
            <h3>步骤 2：OBS 连接</h3>
            <StatusPill
              tone={
                obsConnected
                  ? 'success'
                  : obs?.connection === 'invalid_password' ||
                      obs?.connection === 'password_required'
                    ? 'warning'
                    : 'info'
              }
            >
              {obsConnected
                ? '已连接'
                : obs?.connection === 'invalid_password'
                  ? '密码无效'
                  : obs?.connection === 'password_required'
                    ? '需要密码'
                    : '未连接'}
            </StatusPill>
          </div>

          {!obsConnected ? (
            <>
              <p>
                请先打开 OBS，并在「工具 → WebSocket 服务器设置」中开启 WebSocket
                服务，然后点击下方按钮检测或采用本机连接。
              </p>
              {obsError ? <StatusBanner tone="warning">{obsError}</StatusBanner> : null}
              {obsMessage ? <StatusBanner tone="info">{obsMessage}</StatusBanner> : null}
              <div className="preparation-actions">
                {canUseLocalConnection ? (
                  <Button
                    variant="primary"
                    disabled={obsBusy}
                    loading={obsBusy}
                    onClick={() => void handleUseLocalObs()}
                  >
                    采用本机 OBS
                  </Button>
                ) : null}
                <Button
                  variant={canUseLocalConnection ? 'secondary' : 'primary'}
                  disabled={obsBusy}
                  onClick={() => void handleCheckObs()}
                >
                  重新检测
                </Button>
              </div>
            </>
          ) : (
            <>
              <p>OBS 已连接，可一键为 OBS 准备「Mizar 制播」场景集合。</p>
              <div className="preparation-check-heading">
                <span>Mizar 制播场景集合</span>
                <StatusPill tone={obsSceneReady ? 'success' : 'info'}>
                  {obsSceneReady ? '已就绪' : obsPreparing ? '准备中' : '待准备'}
                </StatusPill>
              </div>
              {obsError ? <StatusBanner tone="warning">{obsError}</StatusBanner> : null}
              {preparation.phase === 'failed' && preparation.message ? (
                <StatusBanner tone="warning">{preparation.message}</StatusBanner>
              ) : null}
              {obsPreparing && preparation.message ? (
                <StatusBanner tone="info">{preparation.message}</StatusBanner>
              ) : null}
              <div className="preparation-actions">
                {!obsSceneReady ? (
                  <Button
                    variant="primary"
                    disabled={obsBusy || obsPreparing}
                    loading={obsBusy || obsPreparing}
                    onClick={() => void handlePrepareObs()}
                  >
                    准备 Mizar 制播场景
                  </Button>
                ) : null}
                <Button variant={obsSceneReady ? 'primary' : 'secondary'} onClick={handleDismiss}>
                  开始使用
                </Button>
              </div>
            </>
          )}

          <div className="preparation-actions">
            <Button onClick={() => setStep(1)}>上一步</Button>
            {!obsConnected ? <Button onClick={handleDismiss}>开始使用</Button> : null}
          </div>
        </Panel>
      )}

      <section
        className="first-run-optional-platform"
        aria-labelledby="first-run-optional-platform-heading"
      >
        <h4 id="first-run-optional-platform-heading">可选 · 在线赛事平台</h4>
        <p>如使用 RivalHub 线上赛事，可在此直接完成授权，也可稍后在首页连接。</p>
        <RivalHubAuthCard variant="compact" {...(rivalHubAuth ? { auth: rivalHubAuth } : {})} />
      </section>
    </Dialog>
  );
}
