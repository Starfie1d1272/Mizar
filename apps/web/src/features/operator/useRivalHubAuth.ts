import { useCallback, useEffect, useRef, useState } from 'react';
import { openRivalHubAuthorization } from '../../api/production-client';
import { isDesktopHost } from '../../api/desktop-transport';

export type RivalHubConnection = {
  paired: boolean;
  displayName: string | null;
  authorizedUser?: { userId: string; displayName: string } | null;
  activeMatchId: string | null;
  activeSourceMatchId: string | null;
  activeDeviceName: string | null;
  pairing?: 'idle' | 'pending';
  refreshError?: string | null;
};

export type UseRivalHubAuthOptions = {
  enabled?: boolean;
  pollIntervalMs?: number;
  onAuthorized?: () => void | Promise<void>;
  onDisconnected?: () => void | Promise<void>;
};

export type UseRivalHubAuthReturn = {
  connection: RivalHubConnection | null;
  loading: boolean;
  pairing: boolean;
  pairingStarting: boolean;
  rePairing: boolean;
  disconnecting: boolean;
  authorizeUrl: string | null;
  loadError: string | null;
  error: string | null;
  message: string | null;
  statusText: string;
  refreshConnection: (manual?: boolean) => Promise<RivalHubConnection | null>;
  startPairing: () => Promise<void>;
  openAuthorizePage: () => Promise<void>;
  startRePairing: () => void;
  cancelRePairing: () => void;
  disconnect: () => Promise<void>;
  clearFeedback: () => void;
};

export function useRivalHubAuth({
  enabled = true,
  pollIntervalMs = 10_000,
  onAuthorized,
  onDisconnected,
}: UseRivalHubAuthOptions = {}): UseRivalHubAuthReturn {
  const [connection, setConnection] = useState<RivalHubConnection | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [pairing, setPairing] = useState(false);
  const [pairingStarting, setPairingStarting] = useState(false);
  const [rePairing, setRePairing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const requestRef = useRef<AbortController | null>(null);
  const manualAtRef = useRef(0);
  const onAuthorizedRef = useRef(onAuthorized);
  const onDisconnectedRef = useRef(onDisconnected);
  useEffect(() => {
    onAuthorizedRef.current = onAuthorized;
    onDisconnectedRef.current = onDisconnected;
  });

  const refreshConnection = useCallback(
    async (manual = false): Promise<RivalHubConnection | null> => {
      if (!enabled || requestRef.current) return null;
      if (manual) {
        const now = Date.now();
        if (now - manualAtRef.current < 1000) return null;
        manualAtRef.current = now;
      }
      const controller = new AbortController();
      requestRef.current = controller;
      setLoading(true);
      setLoadError(null);
      const timeout = setTimeout(() => controller.abort('timeout'), 15_000);
      try {
        const response = await fetch('/local/v1/rivalhub-connection', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok) throw new Error('无法读取 RivalHub 连接状态，请刷新重试。');
        const next = (await response.json()) as RivalHubConnection;
        if (controller.signal.aborted) return null;
        setConnection(next);
        if (next.pairing === 'pending') setPairing(true);
        return next;
      } catch (reason) {
        if (!controller.signal.aborted || controller.signal.reason === 'timeout') {
          setLoadError(
            controller.signal.aborted
              ? '读取 RivalHub 连接状态超时，请刷新重试。'
              : reason instanceof Error
                ? reason.message
                : '无法读取 RivalHub 连接状态，请刷新重试。',
          );
        }
        return null;
      } finally {
        clearTimeout(timeout);
        if (requestRef.current === controller) {
          requestRef.current = null;
          setLoading(false);
        }
      }
    },
    [enabled],
  );

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    queueMicrotask(() => {
      if (active) void refreshConnection();
    });
    const timer =
      pollIntervalMs > 0 ? setInterval(() => void refreshConnection(), pollIntervalMs) : null;
    return () => {
      active = false;
      if (timer) clearInterval(timer);
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [enabled, pollIntervalMs, refreshConnection]);

  useEffect(() => {
    if (!enabled || !pairing) return;
    let active = true;
    const poll = async () => {
      try {
        const response = await fetch('/operator/rivalhub/pairing/poll', { method: 'POST' });
        if (!response.ok) return;
        const result = (await response.json()) as { status: string };
        if (!active) return;
        if (result.status === 'authorized') {
          setPairing(false);
          setRePairing(false);
          setAuthorizeUrl(null);
          setError(null);
          setMessage('RivalHub 已连接。');
          await refreshConnection();
          await onAuthorizedRef.current?.();
        } else if (result.status === 'expired' || result.status === 'idle') {
          setPairing(false);
          setAuthorizeUrl(null);
          setError('授权已过期或已取消，请重新点击「连接 RivalHub」。');
        }
      } catch {
        // Brief network interruption does not cancel an open authorization.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [enabled, pairing, refreshConnection]);

  const startPairing = useCallback(async () => {
    const popup = isDesktopHost() ? null : window.open('', 'mizar-rivalhub');
    setPairingStarting(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch('/operator/rivalhub/pairing/start', { method: 'POST' });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(data?.message ?? '无法打开授权页面，请稍后重试。');
      }
      const result = (await response.json()) as { authorizeUrl: string };
      await openRivalHubAuthorization(result.authorizeUrl, popup);
      setAuthorizeUrl(result.authorizeUrl);
      setPairing(true);
    } catch (err) {
      popup?.close();
      setError(err instanceof Error ? err.message : '连接未完成，请重试。');
    } finally {
      setPairingStarting(false);
    }
  }, []);

  const openAuthorizePage = useCallback(async () => {
    if (!authorizeUrl) return;
    setError(null);
    try {
      await openRivalHubAuthorization(authorizeUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法打开授权页面，请重试。');
    }
  }, [authorizeUrl]);

  const startRePairing = useCallback(() => {
    setRePairing(true);
    setError(null);
    setMessage(null);
  }, []);

  const cancelRePairing = useCallback(() => {
    setRePairing(false);
    setError(null);
  }, []);

  const disconnect = useCallback(async () => {
    setDisconnecting(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch('/operator/rivalhub/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(data?.message ?? '断开连接未完成，请重试。');
      }
      setRePairing(false);
      setPairing(false);
      setAuthorizeUrl(null);
      setMessage('已断开 RivalHub 连接。');
      await refreshConnection();
      await onDisconnectedRef.current?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '断开连接未完成，请重试。');
    } finally {
      setDisconnecting(false);
    }
  }, [refreshConnection]);

  const clearFeedback = useCallback(() => {
    setError(null);
    setMessage(null);
  }, []);

  const statusText = pairingStarting
    ? '正在准备授权页面…'
    : pairing
      ? '正在等待 RivalHub 授权，请在浏览器中完成登录并确认。'
      : rePairing
        ? '正在重新授权 RivalHub，完成后将更新当前连接。'
        : connection === null
          ? (loadError ?? '正在读取 RivalHub 连接…')
          : !connection.paired
            ? '尚未连接 RivalHub，授权后可直接读取线上赛程与比赛资料。'
            : connection.refreshError
              ? '已授权，但同步出现异常，可尝试重新授权或刷新比赛。'
              : '已连接 RivalHub。';

  return {
    connection,
    loading,
    pairing,
    pairingStarting,
    rePairing,
    disconnecting,
    authorizeUrl,
    loadError,
    error,
    message,
    statusText,
    refreshConnection,
    startPairing,
    openAuthorizePage,
    startRePairing,
    cancelRePairing,
    disconnect,
    clearFeedback,
  };
}
