import { RivalHubMatchLibrary, type WebsiteSchedule } from './RivalHubMatchLibrary';
import { useCallback, useEffect, useRef, useState } from 'react';
import { switchToRivalhubBp, useBpWorkspace } from '../bp/client';
import { Button, Dialog, Panel, StatusBanner, StatusPill } from '../ui/primitives';
import {
  openRivalHubAuthorization,
  productionAction,
  type Production,
} from '../preparation/client';
import { desktopInvoke } from '../workspace/client';
import { obsStreamLabel, type ObsStatus } from '../workspace/obs-client';
import { RivalHubSyncControls } from './RivalHubSyncControls';
import { broadcastStatsProgramSchema } from '@mizar/protocol/broadcast-stats-presentation';

type Connection = {
  paired: boolean;
  displayName: string | null;
  authorizedUser?: { userId: string; displayName: string } | null;
  activeMatchId: string | null;
  activeSourceMatchId: string | null;
  activeDeviceName: string | null;
  pairing?: 'idle' | 'pending';
  refreshError?: string | null;
};

type Schedule = WebsiteSchedule;

export function RivalHubPreparationPanel({
  mode = 'matches',
  onLoaded = () => window.location.assign('/?tab=match'),
}: {
  mode?: 'matches' | 'settings';
  onLoaded?: () => void;
}) {
  const [connection, setConnection] = useState<Connection | null>(null);
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [pairing, setPairing] = useState(false);
  const [pairingStarting, setPairingStarting] = useState(false);
  const [authorizeUrl, setAuthorizeUrl] = useState<string | null>(null);
  const [rePairing, setRePairing] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const selectingRef = useRef(false);
  const [confirming, setConfirming] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<{
    matchId: string;
    production: Production;
    obs: ObsStatus | null;
    cs2Running: boolean;
  } | null>(null);
  const [finishingOld, setFinishingOld] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statsSummary, setStatsSummary] = useState<{
    fetchedAt: string | null;
    cards: number;
  } | null>(null);
  const [statsRefreshing, setStatsRefreshing] = useState(false);
  const readStats = useCallback(async () => {
    const [status, snapshot] = await Promise.all([
      fetch('/local/v1/broadcast-stats-status', { cache: 'no-store' }),
      fetch('/local/v1/broadcast-stats-program', { cache: 'no-store' }),
    ]);
    const meta = status.ok
      ? ((await status.json()) as { fetchedAt: string | null })
      : { fetchedAt: null };
    const parsed = broadcastStatsProgramSchema.safeParse(
      snapshot.ok ? await snapshot.json() : null,
    );
    setStatsSummary({
      fetchedAt: meta.fetchedAt,
      cards: parsed.success ? parsed.data.pages.length : 0,
    });
  }, []);
  useEffect(() => {
    if (mode !== 'settings' || !connection?.paired) return;
    queueMicrotask(() => void readStats().catch(() => setStatsSummary(null)));
    const timer = setInterval(() => void readStats().catch(() => setStatsSummary(null)), 10_000);
    return () => clearInterval(timer);
  }, [mode, connection?.paired, readStats]);

  const { workspace: bpWorkspace } = useBpWorkspace();

  const [refreshing, setRefreshing] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const manualAt = useRef(0);
  const refresh = useCallback(async (manual = false) => {
    if (request.current) return;
    if (manual) {
      const now = Date.now();
      if (now - manualAt.current < 1000) return;
      manualAt.current = now;
    }
    const controller = new AbortController();
    request.current = controller;
    setRefreshing(true);
    setLoadError(null);
    const timeout = setTimeout(() => controller.abort('timeout'), 15_000);
    try {
      const response = await fetch('/local/v1/rivalhub-connection', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('无法读取赛事连接，请刷新重试。');
      const next = (await response.json()) as Connection;
      if (controller.signal.aborted) return;
      setConnection(next);
      if (next.pairing === 'pending') setPairing(true);
      if (next.paired) {
        const scheduleResponse = await fetch(
          manual ? '/operator/rivalhub/schedule/refresh' : '/local/v1/rivalhub-schedule',
          {
            method: manual ? 'POST' : 'GET',
            cache: 'no-store',
            signal: controller.signal,
          },
        );
        if (!scheduleResponse.ok) throw new Error('赛事赛程暂时无法获取，请刷新重试。');
        const nextSchedule = (await scheduleResponse.json()) as Schedule;
        if (!controller.signal.aborted) setSchedule(nextSchedule);
      } else setSchedule(null);
    } catch (reason) {
      if (!controller.signal.aborted || controller.signal.reason === 'timeout')
        setLoadError(
          controller.signal.aborted
            ? '获取赛程超时，请刷新重试。'
            : reason instanceof Error
              ? reason.message
              : '获取赛程失败，请刷新重试。',
        );
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) {
        request.current = null;
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void refresh();
    });
    const timer = setInterval(() => void refresh(), 10_000);
    return () => {
      active = false;
      clearInterval(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [refresh]);

  useEffect(() => {
    if (!pairing) return;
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
          setMessage('RivalHub 已连接。');
          await refresh();
        } else if (result.status === 'expired' || result.status === 'idle') {
          setPairing(false);
          setAuthorizeUrl(null);
          setError('授权已过期，请重新连接。');
        }
      } catch {
        // A brief network interruption does not cancel an open authorization.
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [pairing, refresh]);

  async function handlePair() {
    const popup = window.__TAURI_INTERNALS__ ? null : window.open('', 'mizar-rivalhub');
    setPairingStarting(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch('/operator/rivalhub/pairing/start', { method: 'POST' });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { message?: string } | null;
        throw new Error(data?.message ?? '无法打开授权页面，请重试。');
      }
      const result = (await response.json()) as { authorizeUrl: string };
      await openRivalHubAuthorization(result.authorizeUrl, popup);
      setAuthorizeUrl(result.authorizeUrl);
      setPairing(true);
    } catch (err) {
      popup?.close();
      setError(err instanceof Error ? err.message : '连接未完成。');
    } finally {
      setPairingStarting(false);
    }
  }

  async function performSelectMatch(matchId: string) {
    const response = await fetch('/operator/rivalhub/select', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ matchId, activate: true }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { message?: string } | null;
      throw new Error(data?.message ?? '比赛选择未完成。');
    }
    const result = (await response.json()) as { loaded?: boolean; matchId?: string };
    if (result.loaded !== true || result.matchId !== matchId)
      throw new Error('比赛尚未确认载入，请刷新当前本场后重试。');
    setMessage('本场已载入。');
    onLoaded();
  }

  async function readCurrentProduction(): Promise<Production | null> {
    try {
      const response = await fetch('/local/v1/production', {
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      return response.ok ? ((await response.json()) as Production) : null;
    } catch {
      return null;
    }
  }

  async function handleSelectMatch(matchId: string) {
    if (!matchId || selectingRef.current) return;
    selectingRef.current = true;
    setSelecting(true);
    setError(null);
    setMessage(null);
    try {
      const [production, obs, cs2] = await Promise.all([
        readCurrentProduction(),
        fetch('/local/v1/obs', {
          cache: 'no-store',
          signal: AbortSignal.timeout(5000),
        })
          .then(async (response) => (response.ok ? ((await response.json()) as ObsStatus) : null))
          .catch(() => null),
        window.__TAURI_INTERNALS__
          ? desktopInvoke('cs2_config_status').catch(() => null)
          : Promise.resolve(null),
      ]);
      const cs2Running = Boolean(cs2 && !cs2.busy && cs2.running);
      if (production && (production.mode === 'live' || production.mode === 'hidden')) {
        setSwitchError(null);
        setPendingSwitch({ matchId, production, obs, cs2Running });
        return;
      }
      await performSelectMatch(matchId);
    } catch (err) {
      setError(err instanceof Error ? err.message : '选择比赛失败。');
    } finally {
      selectingRef.current = false;
      setSelecting(false);
    }
  }

  async function handleSwitchDataOnly() {
    if (!pendingSwitch || selectingRef.current) return;
    selectingRef.current = true;
    setSelecting(true);
    setSwitchError(null);
    setError(null);
    try {
      await performSelectMatch(pendingSwitch.matchId);
      setPendingSwitch(null);
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : '选择比赛失败。');
    } finally {
      selectingRef.current = false;
      setSelecting(false);
    }
  }

  async function handleFinishAndSwitch() {
    if (!pendingSwitch || selectingRef.current) return;
    selectingRef.current = true;
    setSelecting(true);
    setFinishingOld(true);
    setSwitchError(null);
    setError(null);
    try {
      const result = await productionAction(
        'finish',
        pendingSwitch.production,
        false,
        undefined,
        undefined,
        undefined,
        false,
      );
      if (result !== 'confirmed') {
        throw new Error('旧制作尚未确认完全退出，已保留原场次。请先完成收尾后再载入新场次。');
      }
      const nextProduction = await readCurrentProduction();
      if (nextProduction && nextProduction.mode !== 'preparation') {
        throw new Error('旧制作仍在进行中，已保留原场次。请先完成收尾后再载入新场次。');
      }
      await performSelectMatch(pendingSwitch.matchId);
      setPendingSwitch(null);
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : '结束旧制作未完成，已保留原场次。');
    } finally {
      selectingRef.current = false;
      setSelecting(false);
      setFinishingOld(false);
    }
  }

  async function handleConfirmCandidate() {
    if (!bpWorkspace?.pendingRivalhub) return;
    setConfirming(true);
    setError(null);
    setMessage(null);
    try {
      await switchToRivalhubBp(bpWorkspace.contextRevision, bpWorkspace.pendingRivalhub.revision);
      setMessage('本场已载入。');
      onLoaded();
    } catch (err) {
      setError(err instanceof Error ? err.message : '确认在线比赛失败。');
    } finally {
      setConfirming(false);
    }
  }

  const Container = mode === 'settings' ? Panel : 'section';
  return (
    <Container
      className={mode === 'settings' ? 'operator-rivalhub-panel' : 'rivalhub-library-source'}
      aria-label="RivalHub 赛事连接与准备"
    >
      {connection === null ? (
        <p role="status">{loadError ? '赛事连接尚未读取' : '正在读取赛事连接…'}</p>
      ) : !connection.paired || (mode === 'settings' && rePairing) ? (
        mode === 'matches' ? (
          <Button
            onClick={() => {
              window.location.href = '/settings?tab=rivalhub';
            }}
          >
            连接 RivalHub
          </Button>
        ) : (
          <>
            <div className="operator-rivalhub-header">
              <div>
                <h2>连接 RivalHub 赛事</h2>
                <p>在 RivalHub 登录并确认授权，完成后会自动连接，再到比赛库选择本场。</p>
              </div>
            </div>
            <div className="operator-rivalhub-form">
              <div>
                <Button
                  variant="primary"
                  loading={pairingStarting}
                  disabled={pairing || pairingStarting}
                  onClick={() => void handlePair()}
                >
                  连接 RivalHub
                </Button>
                {pairing && authorizeUrl ? (
                  <Button onClick={() => void openRivalHubAuthorization(authorizeUrl)}>
                    重新打开授权页面
                  </Button>
                ) : null}
                {connection?.paired ? (
                  <Button disabled={pairingStarting} onClick={() => setRePairing(false)}>
                    取消
                  </Button>
                ) : null}
              </div>
              {pairing ? <p role="status">正在等待 RivalHub 授权…</p> : null}
            </div>
          </>
        )
      ) : (
        <>
          {mode === 'settings' ? (
            <>
              <div className="operator-rivalhub-header">
                <div>
                  <h2>{schedule?.competition?.name ?? '已连接赛事'}</h2>
                  <p>
                    {schedule?.viewer || connection.authorizedUser
                      ? `授权账号：${(schedule?.viewer ?? connection.authorizedUser)!.displayName}`
                      : '授权账号：暂未提供'}{' '}
                    · {schedule?.competition?.name ?? '赛事已连接'}
                  </p>
                </div>
                <StatusPill tone={loadError || connection.refreshError ? 'warning' : 'success'}>
                  {loadError || connection.refreshError ? '已授权 · 同步异常' : '已授权'}
                </StatusPill>
              </div>
            </>
          ) : null}
          {mode === 'settings' ? (
            <>
              <div className="preparation-actions">
                <Button
                  variant="primary"
                  onClick={() => {
                    window.location.href = '/resources?source=website';
                  }}
                >
                  去比赛库
                </Button>
              </div>
              <RivalHubSyncControls />
              <div className="preparation-actions">
                <span>
                  本场统计：
                  {statsSummary?.fetchedAt
                    ? `${new Date(statsSummary.fetchedAt).toLocaleString()} · ${statsSummary.cards} 张可用`
                    : '暂无快照'}
                </span>
                <Button
                  disabled={statsRefreshing || !connection.activeMatchId}
                  loading={statsRefreshing}
                  onClick={() => {
                    setStatsRefreshing(true);
                    setError(null);
                    void fetch('/operator/rivalhub/stats/refresh', { method: 'POST' })
                      .then(async (response) => {
                        if (!response.ok)
                          throw new Error(
                            ((await response.json()) as { message?: string }).message ??
                              '统计刷新失败。',
                          );
                        await readStats();
                      })
                      .catch((reason: Error) => setError(reason.message))
                      .finally(() => setStatsRefreshing(false));
                  }}
                >
                  刷新统计
                </Button>
              </div>
              <details>
                <summary>连接管理</summary>
                <div className="preparation-actions">
                  <Button onClick={() => setRePairing(true)}>重新授权 / 更换连接</Button>
                  <Button
                    onClick={() => {
                      void fetch('/operator/rivalhub/disconnect', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: '{}',
                      })
                        .then((response) => {
                          if (!response.ok) throw new Error('断开未完成，请重试。');
                          return refresh();
                        })
                        .catch((error: Error) => setError(error.message));
                    }}
                  >
                    断开 RivalHub
                  </Button>
                </div>
              </details>
            </>
          ) : null}
          {mode === 'matches' ? (
            <>
              {!selecting && bpWorkspace?.pendingRivalhub ? (
                <div className="operator-rivalhub-candidate">
                  <div className="operator-rivalhub-candidate-info">
                    <small>待确认比赛候选</small>
                    <strong>
                      {bpWorkspace.pendingRivalhub.entrants.a.name} vs{' '}
                      {bpWorkspace.pendingRivalhub.entrants.b.name}
                    </strong>
                    <span>
                      {bpWorkspace.pendingRivalhub.competition} ·{' '}
                      {bpWorkspace.pendingRivalhub.format.toUpperCase()}
                    </span>
                  </div>
                  <Button
                    variant="primary"
                    loading={confirming}
                    disabled={confirming}
                    onClick={() => void handleConfirmCandidate()}
                  >
                    确认加载比赛
                  </Button>
                </div>
              ) : null}

              {schedule === null ? (
                <p role="status">{loadError ? '赛程未能加载' : '正在加载近期比赛…'}</p>
              ) : (
                <RivalHubMatchLibrary
                  key={schedule.library?.scopeId}
                  schedule={schedule}
                  selecting={selecting}
                  actionError={error}
                  activeMatchId={connection.activeMatchId}
                  refreshing={refreshing}
                  onRefresh={() => void refresh(true)}
                  onSelect={(id) => void handleSelectMatch(id)}
                />
              )}
            </>
          ) : null}
        </>
      )}

      {(mode === 'matches' && !schedule) || (mode === 'settings' && loadError) ? (
        <Button
          aria-label="刷新比赛"
          disabled={refreshing}
          loading={refreshing}
          onClick={() => void refresh(true)}
        >
          刷新比赛
        </Button>
      ) : null}
      {mode === 'matches' && connection?.refreshError ? (
        <StatusBanner tone="warning">{connection.refreshError}</StatusBanner>
      ) : null}
      {loadError ? (
        <StatusBanner tone="warning">
          {loadError}
          {schedule ? ' 当前保留上次赛程。' : ''}
        </StatusBanner>
      ) : null}
      {error && !(mode === 'matches' && schedule) ? (
        <StatusBanner tone="danger">{error}</StatusBanner>
      ) : null}
      {message ? <StatusBanner tone="info">{message}</StatusBanner> : null}
      <Dialog
        open={Boolean(pendingSwitch)}
        title="当前有正在进行的制作"
        onClose={() => {
          if (!selecting && !finishingOld) {
            setPendingSwitch(null);
            setSwitchError(null);
          }
        }}
        actions={
          <>
            <Button
              disabled={selecting || finishingOld}
              onClick={() => {
                setPendingSwitch(null);
                setSwitchError(null);
              }}
            >
              取消
            </Button>
            <Button
              disabled={selecting || finishingOld}
              loading={selecting && !finishingOld}
              onClick={() => void handleSwitchDataOnly()}
            >
              仅载入比赛资料
            </Button>
            <Button
              variant="primary"
              disabled={selecting || finishingOld}
              loading={finishingOld}
              onClick={() => void handleFinishAndSwitch()}
            >
              结束旧制作并载入新场次
            </Button>
          </>
        }
      >
        {pendingSwitch ? (
          <>
            <p>
              当前制作处于
              {pendingSwitch.production.mode === 'live' ? '工作台制作中' : '工作区已隐藏'}
              状态{pendingSwitch.cs2Running ? '，且受管 CS2 正在运行' : ''}。请选择切换方式：
            </p>
            <p>
              OBS 状态：
              {pendingSwitch.obs?.connection === 'connected'
                ? `推流${obsStreamLabel(pendingSwitch.obs)} · ${pendingSwitch.obs.recording ? '正在录像' : '未录像'}`
                : '未连接'}
              。OBS 的直播与录像会继续保留，由操作者在 OBS 中控制。
            </p>
            <ul>
              <li>
                <strong>仅载入比赛资料</strong>：保持当前 CS2 与 OBS
                原样运行，旧游戏执行的归属保持不变，不会自动改绑到新场次。
              </li>
              <li>
                <strong>结束旧制作并载入新场次</strong>
                ：按顺序结束旧制作并退役旧来源，确认退出完成后再载入新场次并进入新场准备。
              </li>
            </ul>
            {switchError ? <StatusBanner tone="danger">{switchError}</StatusBanner> : null}
          </>
        ) : null}
      </Dialog>
    </Container>
  );
}
