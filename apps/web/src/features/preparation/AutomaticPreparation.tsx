import { isDesktopHost } from '../../api/desktop-transport';
import type { OrchestrationView } from '@mizar/protocol/orchestration';
import { useLocalRead } from '../../api/production-client';
import { useEffect, useState } from 'react';
import { readObsConfigurationContext } from '../../api/obs-client';
import { StatusBanner } from '../../ui';

export function AutomaticPreparation() {
  // A view of the OBS configuration owner's latest receipt, independent of preparation.
  const [configuration, setConfiguration] = useState('');
  useEffect(() => {
    if (!isDesktopHost()) return;
    let active = true;
    let revision = 0;
    const refresh = () => {
      const requested = ++revision;
      void readObsConfigurationContext().then(
        ({ message }) => {
          if (active && requested === revision) setConfiguration(message);
        },
        () => {
          if (active && requested === revision) setConfiguration('');
        },
      );
    };
    window.addEventListener('mizar:obs-configuration-finished', refresh);
    window.addEventListener('mizar:obs-configuration-changed', refresh);
    refresh();
    return () => {
      active = false;
      window.removeEventListener('mizar:obs-configuration-finished', refresh);
      window.removeEventListener('mizar:obs-configuration-changed', refresh);
    };
  }, []);
  const camera = useLocalRead<OrchestrationView>(
    isDesktopHost() ? '/local/v1/orchestration' : null,
  );
  return (
    <>
      {camera?.tool?.phase === 'preparing-bundle' && camera.tool.busy ? (
        <StatusBanner tone="info">正在准备游戏组件，可继续使用工作台。</StatusBanner>
      ) : null}
      {configuration ? <StatusBanner tone="warning">{configuration}</StatusBanner> : null}
    </>
  );
}
