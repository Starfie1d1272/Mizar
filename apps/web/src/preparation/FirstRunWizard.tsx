import { useCallback, useEffect, useState } from 'react';
import { RivalHubAuthCard } from '../operator/RivalHubAuthCard';
import type { UseRivalHubAuthReturn } from '../operator/useRivalHubAuth';
import { Button, Dialog, Panel, StatusBanner } from '../ui';
import { isDesktopHost } from '../workspace/desktop-transport';
import { useObsStatus } from '../workspace/obs-client';
import { GsiFindings, GsiStatus, useGsiConfiguration } from './GsiConfiguration';
import { ObsSettings } from './ObsSettings';

export const ONBOARDING_DISMISSED_KEY = 'mizar:onboarding-dismissed';

export interface FirstRunWizardProps {
  desktopHost?: boolean;
  onDismiss?: () => void;
  rivalHubAuth?: UseRivalHubAuthReturn;
}

type Step = 1 | 2;

function readDismissed(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function FirstRunWizard({ desktopHost, onDismiss, rivalHubAuth }: FirstRunWizardProps) {
  const isDesktop = desktopHost ?? isDesktopHost();
  const [dismissed, setDismissed] = useState(() => !isDesktop || readDismissed());
  const [step, setStep] = useState<Step | null>(null);
  const [engaged, setEngaged] = useState(false);
  const gsi = useGsiConfiguration(isDesktop && !dismissed);
  const obs = useObsStatus();
  const gsiReady = Boolean(gsi.gsi?.installed && !gsi.gsi.conflict && !gsi.gsi.readFailed);
  const obsConnected = obs?.connection === 'connected';
  const configured = gsiReady && Boolean(obs?.configured ?? obsConnected);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dismiss = useCallback(() => {
    try {
      window.localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      // Dismiss this session even when browser storage is unavailable.
    }
    setDismissed(true);
    onDismiss?.();
  }, [onDismiss]);

  useEffect(() => {
    if (dismissed || engaged || !configured) return;
    // Record upgraded installations before the next restart, including offline OBS.
    void Promise.resolve().then(dismiss);
  }, [configured, dismissed, engaged, dismiss]);

  async function runGsi(operation: () => Promise<unknown>) {
    setEngaged(true);
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'GSI 操作未完成。');
    } finally {
      setBusy(false);
    }
  }

  if (dismissed || (!engaged && (configured || gsi.gsiPhase === 'checking' || (gsiReady && !obs))))
    return null;
  const current = step ?? (gsiReady ? 2 : 1);
  const selectStep = (next: Step) => {
    setEngaged(true);
    setStep(next);
  };

  return (
    <Dialog
      open
      title="首次使用准备"
      onClose={dismiss}
      showCloseButton={false}
      actions={<Button onClick={dismiss}>跳过，稍后在设置中配置</Button>}
    >
      <p>确认 CS2 游戏数据接入与 OBS 连接后，即可开始制播。</p>
      <div className="preparation-actions" aria-label="配置步骤">
        <Button variant={current === 1 ? 'primary' : 'secondary'} onClick={() => selectStep(1)}>
          1. CS2 与 GSI {gsiReady ? '（已就绪）' : ''}
        </Button>
        <Button variant={current === 2 ? 'primary' : 'secondary'} onClick={() => selectStep(2)}>
          2. OBS 连接 {obsConnected ? '（已就绪）' : ''}
        </Button>
      </div>
      {current === 1 ? (
        <Panel className="settings-card">
          <div className="preparation-check-heading">
            <h3>CS2 与 GSI</h3>
            <GsiStatus configuration={gsi} />
          </div>
          <GsiFindings configuration={gsi} />
          {error && <StatusBanner tone="warning">{error}</StatusBanner>}
          <div className="preparation-actions">
            {!gsiReady && (
              <>
                <Button disabled={busy} onClick={() => void runGsi(gsi.selectCs2)}>
                  选择 CS2 安装目录
                </Button>
                <Button disabled={busy} onClick={() => void runGsi(gsi.installGsi)}>
                  {gsi.gsi?.conflict ? '修复 GSI' : '安装 GSI'}
                </Button>
              </>
            )}
            <Button disabled={busy} onClick={() => void runGsi(gsi.refreshGsi)}>
              重新检查 CS2 与 GSI
            </Button>
            <Button variant="primary" onClick={() => selectStep(2)}>
              下一步：连接 OBS
            </Button>
          </div>
        </Panel>
      ) : (
        <>
          <ObsSettings onboarding onAction={() => setEngaged(true)} />
          <div className="preparation-actions">
            <Button onClick={() => selectStep(1)}>上一步</Button>
            <Button variant="primary" onClick={dismiss}>
              开始使用
            </Button>
          </div>
        </>
      )}
      <section
        className="first-run-optional-platform"
        aria-labelledby="first-run-optional-platform-heading"
      >
        <h4 id="first-run-optional-platform-heading">可选 · 在线赛事平台</h4>
        <p>可在此完成授权，也可稍后在首页连接。</p>
        <RivalHubAuthCard variant="compact" {...(rivalHubAuth ? { auth: rivalHubAuth } : {})} />
      </section>
    </Dialog>
  );
}
