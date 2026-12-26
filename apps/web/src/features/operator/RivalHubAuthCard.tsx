import { Button, Panel, StatusBanner, StatusPill } from '../../ui/primitives';
import { useRivalHubAuth, type UseRivalHubAuthReturn } from './useRivalHubAuth';

export type RivalHubAuthCardProps = {
  variant?: 'compact' | 'inline';
  auth?: UseRivalHubAuthReturn;
  onAuthorized?: () => void | Promise<void>;
  onRefreshMatches?: () => void;
  refreshingMatches?: boolean;
  className?: string;
};

export function RivalHubAuthCard({
  variant = 'inline',
  auth: externalAuth,
  onAuthorized,
  onRefreshMatches,
  refreshingMatches = false,
  className = '',
}: RivalHubAuthCardProps) {
  const internalAuth = useRivalHubAuth({
    enabled: !externalAuth,
    ...(onAuthorized ? { onAuthorized } : {}),
  });
  const auth = externalAuth ?? internalAuth;
  const {
    connection,
    loading,
    pairing,
    pairingStarting,
    authorizeUrl,
    loadError,
    error,
    message,
    refreshConnection,
    startPairing,
    openAuthorizePage,
  } = auth;

  if (variant === 'compact') {
    if (connection === null) {
      return (
        <div className={className || undefined}>
          {loadError ? (
            <StatusBanner tone="warning">
              <span>{loadError}</span>
              <div className="preparation-actions">
                <Button loading={loading} onClick={() => void refreshConnection(true)}>
                  重试
                </Button>
              </div>
            </StatusBanner>
          ) : (
            <p role="status">正在读取 RivalHub 连接…</p>
          )}
        </div>
      );
    }

    if (!connection.paired) {
      return (
        <div
          className={className ? `operator-rivalhub-form ${className}` : 'operator-rivalhub-form'}
        >
          <div className="preparation-actions">
            <Button
              variant="primary"
              loading={pairingStarting}
              disabled={pairing || pairingStarting}
              onClick={() => void startPairing()}
            >
              连接 RivalHub
            </Button>
            {pairing && authorizeUrl ? (
              <Button onClick={() => void openAuthorizePage()}>重新打开授权页面</Button>
            ) : null}
          </div>
          {pairing ? <p role="status">正在等待 RivalHub 授权…</p> : null}
          {error ? <StatusBanner tone="danger">{error}</StatusBanner> : null}
          {message ? <StatusBanner tone="info">{message}</StatusBanner> : null}
        </div>
      );
    }

    if (connection.refreshError) {
      return (
        <div
          className={className ? `operator-rivalhub-form ${className}` : 'operator-rivalhub-form'}
        >
          <StatusBanner tone="warning">
            <span>{connection.refreshError}</span>
            <div className="preparation-actions">
              <Button
                loading={pairingStarting}
                disabled={pairing || pairingStarting}
                onClick={() => void startPairing()}
              >
                重新授权
              </Button>
              {pairing && authorizeUrl ? (
                <Button onClick={() => void openAuthorizePage()}>重新打开授权页面</Button>
              ) : null}
            </div>
          </StatusBanner>
          {pairing ? <p role="status">正在等待 RivalHub 授权…</p> : null}
          {error ? <StatusBanner tone="danger">{error}</StatusBanner> : null}
          {message ? <StatusBanner tone="info">{message}</StatusBanner> : null}
        </div>
      );
    }

    const identity = connection.authorizedUser?.displayName ?? connection.displayName;
    return (
      <div className={className ? `operator-rivalhub-form ${className}` : 'operator-rivalhub-form'}>
        <div className="preparation-actions">
          <StatusPill tone="success">已连接 RivalHub</StatusPill>
          {identity ? <span>{identity}</span> : null}
        </div>
        {message ? <StatusBanner tone="info">{message}</StatusBanner> : null}
      </div>
    );
  }

  // variant === 'inline'
  if (connection === null) {
    return null;
  }

  if (!connection.paired) {
    return (
      <Panel
        className={className ? `operator-rivalhub-panel ${className}` : 'operator-rivalhub-panel'}
      >
        <div className="operator-rivalhub-header">
          <div>
            <h3>连接 RivalHub 赛事</h3>
            <p>在 RivalHub 登录并确认授权，完成后将自动读取线上赛程与比赛资料。</p>
          </div>
        </div>
        <div className="operator-rivalhub-form">
          <div className="preparation-actions">
            <Button
              variant="primary"
              loading={pairingStarting}
              disabled={pairing || pairingStarting}
              onClick={() => void startPairing()}
            >
              连接 RivalHub
            </Button>
            {pairing && authorizeUrl ? (
              <Button onClick={() => void openAuthorizePage()}>重新打开授权页面</Button>
            ) : null}
          </div>
          {pairing ? <p role="status">正在等待 RivalHub 授权，请在浏览器中完成确认…</p> : null}
          {error ? <StatusBanner tone="danger">{error}</StatusBanner> : null}
          {message ? <StatusBanner tone="info">{message}</StatusBanner> : null}
        </div>
      </Panel>
    );
  }

  if (connection.refreshError) {
    return (
      <div className={className ? `operator-rivalhub-form ${className}` : 'operator-rivalhub-form'}>
        <StatusBanner tone="warning">
          <span>{connection.refreshError}</span>
          <div className="preparation-actions">
            <Button
              loading={pairingStarting}
              disabled={pairing || pairingStarting}
              onClick={() => void startPairing()}
            >
              重新授权
            </Button>
            {onRefreshMatches ? (
              <Button
                loading={refreshingMatches}
                disabled={refreshingMatches}
                onClick={onRefreshMatches}
              >
                刷新比赛
              </Button>
            ) : null}
            {pairing && authorizeUrl ? (
              <Button onClick={() => void openAuthorizePage()}>重新打开授权页面</Button>
            ) : null}
          </div>
        </StatusBanner>
        {pairing ? <p role="status">正在等待 RivalHub 重新授权…</p> : null}
        {error ? <StatusBanner tone="danger">{error}</StatusBanner> : null}
        {message ? <StatusBanner tone="info">{message}</StatusBanner> : null}
      </div>
    );
  }

  return null;
}
