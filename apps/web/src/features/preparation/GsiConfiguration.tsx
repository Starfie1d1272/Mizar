import { useCallback, useEffect, useRef, useState } from 'react';
import type { DesktopResult } from '@mizar/protocol/desktop-ipc';
import { StatusBanner, StatusPill } from '../../ui';
import { desktopInvoke } from '../../api/desktop-client';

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

export function useGsiConfiguration(enabled: boolean) {
  const [gsi, setGsi] = useState<DesktopResult<'gsi_status'> | null>(null);
  const [cs2, setCs2] = useState<DesktopResult<'cs2_host_status'> | null>(null);
  const [gsiPhase, setGsiPhase] = useState<ReadPhase>(enabled ? 'checking' : 'unknown');
  const [cs2Phase, setCs2Phase] = useState<ReadPhase>(enabled ? 'checking' : 'unknown');
  const [gsiError, setGsiError] = useState('');
  const [cs2Error, setCs2Error] = useState('');
  const statusRequest = useRef(0);
  // Installation reads its final status directly; only external notifications trigger another read.
  const ownConfiguredEvent = useRef<Event | null>(null);
  const readStatus = useCallback(async () => {
    if (!enabled) return null;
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
  }, [enabled]);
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
    if (!enabled) return;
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
  }, [enabled, readStatus, refreshGsi]);

  async function installGsi() {
    await desktopInvoke('configure_gsi', { restore: false, choose: false });
    const event = new Event('mizar:gsi-configured');
    ownConfiguredEvent.current = event;
    window.dispatchEvent(event);
    ownConfiguredEvent.current = null;
    return refreshGsi();
  }

  async function selectCs2() {
    const selected = await desktopInvoke('select_cs2_installation', { executable: false });
    if (selected) await refreshGsi();
    return selected;
  }

  return { gsi, cs2, gsiPhase, cs2Phase, gsiError, cs2Error, refreshGsi, installGsi, selectCs2 };
}

type Configuration = ReturnType<typeof useGsiConfiguration>;

export function GsiStatus({
  configuration: { gsi, gsiPhase: phase },
}: {
  configuration: Configuration;
}) {
  return (
    <StatusPill
      tone={
        phase === 'failed' || gsi?.readFailed || gsi?.conflict
          ? 'warning'
          : phase === 'ready' && gsi?.installed
            ? 'success'
            : 'info'
      }
    >
      {phase === 'unknown'
        ? '尚未检测 GSI'
        : phase === 'checking'
          ? '正在检测 GSI'
          : phase === 'failed' || gsi?.readFailed
            ? '无法检查 GSI'
            : gsi?.conflict
              ? '需检查'
              : gsi?.installed
                ? 'GSI 文件已配置'
                : '待安装 GSI'}
    </StatusPill>
  );
}

export function GsiFindings({
  configuration: { gsi, gsiError },
}: {
  configuration: Configuration;
}) {
  return (
    <>
      {gsiError && <StatusBanner tone="warning">GSI 读取失败：{gsiError}</StatusBanner>}
      {gsi?.issues?.map((issue) => (
        <StatusBanner key={issue.code} tone={gsi.readFailed ? 'danger' : 'warning'}>
          {issue.message}
        </StatusBanner>
      ))}
    </>
  );
}
