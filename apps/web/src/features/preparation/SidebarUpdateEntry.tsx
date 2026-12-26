import { isDesktopHost } from '../../api/desktop-transport';
import { useState } from 'react';
import { Button } from '../../ui';
import {
  installDesktopUpdate,
  openUpdateReleasePage,
  sendUpdateAction,
  useUpdateStatus,
} from '../../api/updates-client';

export function SidebarUpdateEntry() {
  const desktop = isDesktopHost();
  const context = useUpdateStatus();
  const status = context?.status ?? null;
  const [acting, setActing] = useState(false);
  const [errorState, setErrorState] = useState<{ key: string; message: string } | null>(null);

  const mode = status?.staged
    ? 'staged'
    : status &&
        (!status.automatic || status.sessionPaused) &&
        status.candidate &&
        !status.manual &&
        status.activity !== 'downloading'
      ? 'download'
      : status?.manual && status.candidate
        ? 'manual'
        : null;

  const targetVersion =
    mode === 'staged' ? status?.staged?.version : (status?.candidate?.version ?? null);

  if (!desktop) return null;

  const errorKey =
    mode && targetVersion ? `${mode}:${targetVersion}:${status?.installBlockedReason ?? ''}` : null;
  const error = errorState && (!errorKey || errorState.key === errorKey) ? errorState.message : '';

  if (!status || !mode || !targetVersion) {
    if (!error) return null;
    return (
      <div className="product-sidebar-update">
        <p className="product-sidebar-update__error" role="alert">
          {error}
        </p>
        <a className="product-sidebar-update__link" href="/settings?tab=advanced">
          查看更新设置
        </a>
      </div>
    );
  }

  const blocked = mode === 'staged' && Boolean(status.installBlockedReason);
  const label = mode === 'staged' ? '更新已就绪' : '发现新版本';
  const actionLabel =
    mode === 'staged'
      ? acting
        ? '正在更新…'
        : '重启并更新'
      : mode === 'download'
        ? '下载更新'
        : '前往下载';

  const handleAction = async () => {
    if (acting || blocked) return;
    setActing(true);
    setErrorState(null);
    try {
      if (mode === 'staged') {
        await installDesktopUpdate();
      } else if (mode === 'download') {
        const next = await sendUpdateAction('download');
        context?.setStatus(next);
      } else {
        await openUpdateReleasePage(targetVersion);
      }
    } catch (reason) {
      setErrorState({
        key: errorKey ?? 'detached',
        message: reason instanceof Error ? reason.message : '操作未完成，请重试。',
      });
    } finally {
      setActing(false);
    }
  };

  return (
    <div className="product-sidebar-update">
      <div className="product-sidebar-update__meta">
        <span className="product-sidebar-update__label">{label}</span>
        <span className="product-sidebar-update__version">v{targetVersion}</span>
      </div>
      <Button
        variant={mode === 'staged' ? 'primary' : 'secondary'}
        disabled={acting || blocked}
        aria-busy={acting || undefined}
        onClick={() => void handleAction()}
      >
        {actionLabel}
      </Button>
      {mode === 'staged' &&
      (status.installBlockedReason ||
        (status.distribution === 'installed' &&
          !status.sessionPaused &&
          !status.autoApplySuppressedReason &&
          status.autoApplyBlockedReason)) ? (
        <p className="product-sidebar-update__reason">
          {status.installBlockedReason ?? status.autoApplyBlockedReason}
        </p>
      ) : null}
      {error ? (
        <>
          <p className="product-sidebar-update__error" role="alert">
            {error}
          </p>
          <a className="product-sidebar-update__link" href="/settings?tab=advanced">
            查看更新设置
          </a>
        </>
      ) : null}
    </div>
  );
}
