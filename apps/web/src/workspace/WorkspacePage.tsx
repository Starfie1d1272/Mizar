import { isDesktopHost } from './desktop-transport';
import { usePreparationStatus } from '../preparation/AutomaticPreparation';
import { cancelProductionEntry, retryPendingPreparation } from '../preparation/client';
import { useRadarViewSource } from '../realtime/radar-view-source';
import { MatchConnectionControl } from './MatchConnectionControl';
import { ObserverHints } from './ObserverHints';
import { ReviewDialog, closeReviewWindow } from './ReviewDialog';
import { PreflightReview } from './PreflightReview';
import { PreviousScoreReminder } from './PreviousScoreReminder';
import { RosterCapture } from '../preparation/RosterCapture';
import { AspectRatioCanvas, MinBudgetCanvas } from '../patterns/ScaledCanvas';
import { CameraControls } from '../orchestration/CameraControls';
import type { ObsOutputsStatus } from '@mizar/protocol/obs';
import type { OrchestrationView } from '@mizar/protocol/orchestration';
import type { ProductionGuidance } from '@mizar/protocol/program-scenes';
import type { ObserverRuntimeView } from '../preparation/observer-preparation';
import { Mixer, useMixerState } from '../audio/Mixer';
import { MusicControls } from '../music/MusicControls';
import { ObsOutputControls } from './ObsOutputControls';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { PROGRAM_SCENES } from '@mizar/protocol/program-scenes';
import type { ContextEnvelope } from '@mizar/core/match-context';
import type { MatchDocumentV1 } from '@mizar/protocol/context';
import type { OperatorPayload } from '@mizar/protocol/operator';
import type { ProgramPayload, ProgramSnapshot } from '@mizar/protocol/program';
import { getMap, resolveSnapshot } from '@cs2-toolkit/game-data';
import { useBpSession } from '../bp/client';
import { useLocalChannelClient } from '../realtime';
import { Radar, useRadarAssetProvider } from '@mizar/hud-view';
import { hasRadarViewFrame } from '@mizar/hud-view';
import {
  desktopInvoke,
  HostWindowControlError,
  selectProgramScene,
  useProgramScenes,
} from './client';
import {
  workspaceCurrentPov,
  workspaceIssues,
  workspaceMatchScore,
  type WorkspaceIssue,
} from './model';
import { workspaceLiveRosterAlert, type LiveRosterConnection } from './live-roster-model';
import { useObsOutputs, useObsStatus } from './obs-client';
import { repairObs, useObsPreparation, type ObsPreparationOutcome } from './obs-preparation';
import {
  useLocalRead,
  useLocalReadWithTime,
  openTool,
  productionAction,
  type Production,
  command,
} from '../preparation/client';
import { Button, Checkbox, StatusBanner, Dialog, Select } from '../ui';
import { ProductionStatus } from './ProductionStatus';
import { LiveRosterAlert } from './LiveRosterAlert';
import type { SyncHealth } from './sync-health';
import { RivalHubLiveSourcePanel, RivalHubSyncReview } from './RivalHubLiveSourcePanel';
import { LocalOverlayControls } from '../preparation/LocalOverlayControls';
import {
  useCs2Status,
  useWorkspaceExitStatus,
  workspaceExitLabel,
} from '../preparation/cs2-status';
import { NextSceneCard } from './NextSceneCard';
import './workspace.css';

const finishOutputKinds = ['stream', 'record'] as const;
const finishOutputLabels = { stream: '直播', record: '录像' };

async function openPreparation(path: string) {
  if (isDesktopHost()) {
    await desktopInvoke('open_main', { path });
    await closeReviewWindow();
  } else if (!window.open(path, 'mizar-preparation'))
    throw new Error('处理页面未能打开，请允许弹出窗口后重试。');
}

function ContextPanel({
  operator,
  program,
  programCursor,
  connectionInRadar,
}: {
  readonly operator: OperatorPayload | null;
  readonly program: ProgramPayload | null;
  readonly programCursor: ProgramSnapshot['cursor'] | null;
  readonly connectionInRadar: boolean;
}) {
  const match = operator?.matchContext.summary;
  const score = workspaceMatchScore(program);
  const pov = workspaceCurrentPov(program);
  const issues = workspaceIssues(operator);
  const document = useLocalRead<ContextEnvelope<MatchDocumentV1>>(
    operator?.matchContext.rosterAuthority === 'rivalhub' ? '/local/v1/match-document' : null,
  );
  const connection = useLocalRead<LiveRosterConnection & { syncHealth?: SyncHealth }>(
    operator?.matchContext.rosterAuthority === 'rivalhub' ? '/local/v1/rivalhub-connection' : null,
    3000,
  );
  const rosterAlert = workspaceLiveRosterAlert(
    operator,
    program,
    document?.document ?? null,
    connection,
    programCursor,
  );
  const [captureOpen, setCaptureOpen] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(
    () =>
      window.location.pathname === '/workspace/review' &&
      new URLSearchParams(window.location.search).get('kind') === 'issues',
  );
  const [issueError, setIssueError] = useState<{ key: string; message: string } | null>(null);
  const [matchNavigationError, setMatchNavigationError] = useState('');
  const canCaptureRoster = operator?.matchContext.rosterAuthority !== 'rivalhub';
  const captureNeedsAttention =
    !match || Boolean(rosterAlert) || issues.some(({ id }) => id === 'roster' || id === 'steam64');
  const attentionIssues = rosterAlert
    ? issues.filter((issue) => issue.id !== 'steam64' && issue.id !== 'roster')
    : issues;
  const issueKey = `${issues.map((issue) => issue.id).join(',')}:${rosterAlert?.key ?? ''}`;
  const visibleIssueError = issueError?.key === issueKey ? issueError.message : null;
  async function openIssue(issue: WorkspaceIssue) {
    const path = issue.path;
    setIssueError(null);
    try {
      if (issue.run === 'refresh-rivalhub') await command('/operator/rivalhub/refresh');
      else if (path === '/debug' && isDesktopHost()) await openTool('diagnostics');
      else await openPreparation(path);
    } catch (error) {
      setIssueError({
        key: issueKey,
        message: error instanceof Error ? error.message : '处理页面无法打开，请重试。',
      });
    }
  }
  return (
    <section className="workspace-context" aria-label="当前比赛与制作状态">
      {match ? (
        <>
          <div className="workspace-match-score">
            <strong title={score?.teamA.name ?? match?.entryAName}>
              {score?.teamA.name ?? match?.entryAName ?? '队伍 A'}
            </strong>
            <b aria-label="当前图回合比分">
              {score?.teamA.mapScore ?? '–'} : {score?.teamB.mapScore ?? '–'}
            </b>
            <strong title={score?.teamB.name ?? match?.entryBName}>
              {score?.teamB.name ?? match?.entryBName ?? '队伍 B'}
            </strong>
          </div>
          <div className="workspace-context__meta">
            <small className="workspace-score-detail" title={score?.seriesScoreText ?? undefined}>
              {score?.currentMapName ?? '地图待确认'}
              {score?.seriesScoreText ? ` · 系列 ${score.seriesScoreText}` : ''}
            </small>
            <p className="workspace-pov" title={pov ?? undefined}>
              视角 · {pov ?? '等待观战数据'}
            </p>
          </div>
        </>
      ) : (
        <p>尚未选择比赛，可先准备音画与音乐。</p>
      )}
      <div className="workspace-context__actions">
        {!connectionInRadar ? <MatchConnectionControl /> : null}
        {canCaptureRoster && captureNeedsAttention ? (
          <Button onClick={() => setCaptureOpen(true)}>
            {match ? '识别服务器首发' : '从服务器创建本地比赛'}
          </Button>
        ) : null}
        <details
          className="workspace-match-menu"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && event.currentTarget.open) {
              event.currentTarget.open = false;
              event.currentTarget.querySelector('summary')?.focus();
            }
          }}
        >
          <summary className="mizar-button">本场 ▾</summary>
          <div className="workspace-match-menu__list">
            <Button
              onClick={() => {
                setMatchNavigationError('');
                void openPreparation('/matches').catch((failure: unknown) =>
                  setMatchNavigationError(
                    failure instanceof Error ? failure.message : '比赛资料未能打开，请重试。',
                  ),
                );
              }}
            >
              比赛资料
            </Button>
            <PreflightReview
              operator={operator}
              program={program}
              cursor={programCursor}
              onOpen={openPreparation}
            />
            {canCaptureRoster && !captureNeedsAttention ? (
              <Button onClick={() => setCaptureOpen(true)}>识别服务器首发</Button>
            ) : null}
            {matchNavigationError ? <p role="alert">{matchNavigationError}</p> : null}
          </div>
        </details>
        {canCaptureRoster ? (
          <Dialog
            open={captureOpen}
            title={match ? '核对现场首发' : '从服务器创建本地比赛'}
            modal={false}
            className="workspace-recovery workspace-roster-capture"
            onClose={() => setCaptureOpen(false)}
          >
            <p>连接服务器并进入观战后，核对双方十人名单，再确认保存。</p>
            <RosterCapture
              key={match?.matchId ?? 'empty'}
              create={!match}
              autoOpen
              {...(match ? { names: { a: match.entryAName, b: match.entryBName } } : {})}
            />
          </Dialog>
        ) : null}
      </div>
      <PreviousScoreReminder operator={operator} program={program} document={document} />
      <LiveRosterAlert
        alert={rosterAlert}
        matchId={operator?.matchContext.summary?.matchId}
        suppressAutomatic={connection?.syncHealth?.status === 'attention'}
        recovered={
          operator?.runtime.telemetryFreshness === 'fresh' &&
          operator.identity.state === 'matched' &&
          operator.activeLineup.state === 'complete' &&
          operator.activeLineup.retainedCount === 0 &&
          !operator.identity.issues.some((issue) => issue.code === 'lineup_differs_from_expected')
        }
        onReview={() =>
          void openIssue({
            id: 'live-roster',
            summary: '上场选手／账号与网站首发不一致',
            detail: '',
            action: '核对网站名单',
            path: '/matches?tab=roster',
          })
        }
        error={visibleIssueError}
      />
      {attentionIssues.length > 0 ? (
        <div className="workspace-attention" data-multiple={attentionIssues.length > 1}>
          <span role="status" title={attentionIssues.map((issue) => issue.summary).join('；')}>
            <Button
              variant="secondary"
              className="workspace-issue-summary"
              onClick={() => setIssuesOpen(true)}
            >
              {attentionIssues[0]!.summary}
            </Button>
            {attentionIssues.length > 1 ? ` · 共 ${attentionIssues.length} 项` : ''}
          </span>
          <Button onClick={() => void openIssue(attentionIssues[0]!)}>
            {attentionIssues[0]!.action}
          </Button>
          {issues.length > 1 ? <Button onClick={() => setIssuesOpen(true)}>全部问题</Button> : null}
        </div>
      ) : null}
      {visibleIssueError && issues.length > 0 ? <p role="alert">{visibleIssueError}</p> : null}
      <ReviewDialog
        kind="issues"
        open={issuesOpen && issues.length > 0}
        title="本场需要处理"
        modal={false}
        className="workspace-recovery"
        onClose={() => setIssuesOpen(false)}
      >
        {issues.map((issue) => (
          <section key={issue.id} aria-label={issue.summary}>
            <h3>{issue.summary}</h3>
            <p>{issue.detail}</p>
            <Button onClick={() => void openIssue(issue)}>{issue.action}</Button>
          </section>
        ))}
        {visibleIssueError ? <p role="alert">{visibleIssueError}</p> : null}
      </ReviewDialog>
    </section>
  );
}

function ObsConfidence() {
  const read = useLocalReadWithTime<{
    preview: { scene: string; image: string } | null;
    reason?: 'scene_changing' | 'disconnected' | 'unavailable';
  }>('/local/v1/obs/confidence', 2000);
  const [lastGood, setLastGood] = useState<{
    preview: { scene: string; image: string };
    updatedAt: number;
  } | null>(null);

  if (read.value?.preview && read.updatedAt !== null && lastGood?.updatedAt !== read.updatedAt) {
    setLastGood({ preview: read.value.preview, updatedAt: read.updatedAt });
  } else if (
    lastGood !== null &&
    read.polledAt !== null &&
    read.polledAt - lastGood.updatedAt >= (read.value?.reason === 'disconnected' ? 8_000 : 30_000)
  ) {
    setLastGood(null);
  }

  const currentPreview = read.value?.preview ?? lastGood?.preview ?? null;
  const currentTime = read.value?.preview ? read.updatedAt : (lastGood?.updatedAt ?? null);
  const stale = !read.value?.preview && lastGood !== null;

  return (
    <section className="workspace-confidence" aria-label="OBS 画面确认">
      {currentPreview ? (
        <>
          <img src={currentPreview.image} alt={`OBS 画面确认：${currentPreview.scene}`} />
          <small className="workspace-confidence__time" data-stale={stale ? 'true' : undefined}>
            {stale ? '画面未更新 · 上次 ' : '画面确认 · '}
            {currentTime
              ? new Date(currentTime).toLocaleTimeString('zh-CN', { hour12: false })
              : '更新中'}
          </small>
        </>
      ) : (
        <div className="workspace-confidence__empty">
          <span>OBS 预览暂不可用</span>
          <Button onClick={() => void openPreparation('/settings?tab=obs')}>检查连接</Button>
        </div>
      )}
    </section>
  );
}

function useLiveRadarAvailability(
  radar: ReturnType<typeof useLocalChannelClient<'radar'>>,
): boolean {
  const getSnapshot = useCallback(() => {
    const current = radar.getSnapshot();
    return hasRadarViewFrame(current.state === 'live' ? current.current : null);
  }, [radar]);
  return useSyncExternalStore(radar.subscribe, getSnapshot, getSnapshot);
}

function WorkspaceLeftContent() {
  const [musicError, setMusicError] = useState('');
  const observer = useLocalRead<ObserverRuntimeView & { programCommandQueued?: boolean }>(
    '/local/v1/observer',
  );
  const guidance = useLocalRead<ProductionGuidance>('/local/v1/production-guidance');
  const radar = useLocalChannelClient('radar');
  const radarSource = useRadarViewSource(radar);
  const operator = useLocalChannelClient('operator');
  const program = useLocalChannelClient('program');
  const state = useSyncExternalStore(
    operator.subscribe,
    operator.getSnapshot,
    operator.getSnapshot,
  );
  const programState = useSyncExternalStore(
    program.subscribe,
    program.getSnapshot,
    program.getSnapshot,
  );
  const payload = state.state === 'live' ? (state.current?.payload ?? null) : null;
  const liveRadar = useLiveRadarAvailability(radar);
  const plannedMap =
    (guidance?.phase === 'map_end'
      ? payload?.seriesProgress?.maps.find((map) => map.status === 'pending')
      : payload?.seriesProgress?.maps.find((map) => map.status === 'current')) ??
    payload?.seriesProgress?.maps.find((map) => map.status === 'pending');
  const radarAssetProvider = useRadarAssetProvider();
  const map =
    guidance?.phase === 'map_end'
      ? plannedMap?.mapName
      : (payload?.runtime.mapName ?? plannedMap?.mapName);
  const gameDataSnapshot = resolveSnapshot({
    mode: 'realtime',
    allowRealtimeFallback: true,
  }).snapshot;
  const mapDef = map && gameDataSnapshot ? getMap(gameDataSnapshot, map) : null;
  const artwork =
    mapDef && radarAssetProvider
      ? (radarAssetProvider.getMapAsset(mapDef.id, 'default')?.url ?? null)
      : null;
  const interrupted =
    guidance?.phase !== 'map_end' &&
    guidance?.phase !== 'match_end' &&
    payload?.runtime.telemetryFreshness === 'stale' &&
    !observer?.programCommandQueued;
  const connectionInRadar =
    !liveRadar &&
    guidance?.phase !== 'match_end' &&
    (guidance?.phase === 'map_end' || payload?.runtime.telemetryFreshness !== 'fresh') &&
    !interrupted;
  return (
    <main className="workspace-left mizar-surface" aria-label="现场工作区">
      <div className="workspace-left__top">
        <section className="workspace-radar" aria-label="比赛雷达">
          <div className="workspace-radar__picture">
            {liveRadar ? (
              <Radar source={radarSource} zoomMode="full-map" />
            ) : (
              <div className="workspace-radar-placeholder" data-artwork={Boolean(artwork)}>
                {artwork ? (
                  <img src={artwork} alt={`${map} 地图底图，无实时选手标记`} />
                ) : (
                  <div className="workspace-radar-grid" aria-hidden="true">
                    <i />
                    <i />
                  </div>
                )}
                <div className="workspace-empty">
                  <strong>
                    {guidance?.phase === 'match_end'
                      ? '比赛已结束'
                      : guidance?.phase === 'map_end'
                        ? plannedMap
                          ? `准备第 ${plannedMap.mapOrder} 图`
                          : '准备下一图'
                        : payload?.runtime.telemetryFreshness === 'fresh'
                          ? '游戏数据接收中 · 等待雷达画面'
                          : observer?.programCommandQueued
                            ? '等待本图数据'
                            : payload?.runtime.telemetryFreshness === 'stale'
                              ? '游戏数据已中断'
                              : '填写 GoTV 后接收比赛画面'}
                  </strong>
                  <p>
                    {guidance?.phase === 'match_end'
                      ? '请核对直播与录像状态'
                      : guidance?.phase === 'map_end'
                        ? '填写本图新的 GoTV'
                        : payload?.runtime.telemetryFreshness === 'fresh'
                          ? '等待雷达画面更新'
                          : observer?.programCommandQueued
                            ? '连接已提交，请等待游戏数据'
                            : '连接 GoTV 后显示比赛画面'}
                  </p>
                  {interrupted ? (
                    <Button onClick={() => void openPreparation('/settings?tab=gsi')}>
                      检查游戏连接
                    </Button>
                  ) : connectionInRadar ? (
                    <MatchConnectionControl primary />
                  ) : null}
                </div>
              </div>
            )}
          </div>
        </section>
        <div className="workspace-left__details">
          <ObserverHints />
          <div className="workspace-left__context">
            <MusicControls
              compact
              onAddMusic={() => {
                setMusicError('');
                void openPreparation('/settings?tab=music').catch((reason: unknown) =>
                  setMusicError(
                    reason instanceof Error ? reason.message : '声音设置未能打开，请重试。',
                  ),
                );
              }}
            />
            {musicError ? <StatusBanner tone="warning">{musicError}</StatusBanner> : null}
            <ContextPanel
              connectionInRadar={connectionInRadar}
              operator={payload}
              programCursor={
                programState.state === 'live' ? (programState.current?.cursor ?? null) : null
              }
              program={
                programState.state === 'live' ? (programState.current?.payload ?? null) : null
              }
            />
            <ProductionStatus compact matchId={payload?.matchContext.summary?.matchId ?? null} />
          </div>
        </div>
      </div>
      <ObsConfidence />
    </main>
  );
}

function WorkspaceDockContent() {
  const sceneState = useProgramScenes();
  const { snapshot: bp } = useBpSession();
  const obs = useObsStatus();
  const [message, setMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const preparation = usePreparationStatus();
  const entryNotice = preparation?.message ?? '';
  const obsPreparation = useObsPreparation(obs?.preparationTask);
  const obsOutputs = useObsOutputs();
  const preparingObs = preparation?.running || obsPreparation.phase === 'running';
  const [dockDetail, setDockDetail] = useState<'notices' | 'display' | 'tools' | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [finishOpen, setFinishOpen] = useState(false);
  const [finishReviewedOutputs, setFinishReviewedOutputs] = useState<ObsOutputsStatus | null>(null);
  const [finishStops, setFinishStops] = useState({ stream: false, record: false });
  const [finishError, setFinishError] = useState('');
  const [busy, setBusy] = useState(false);
  const layoutRequest = useRef(0);
  const [overlayRecovering, setOverlayRecovering] = useState(false);
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 6000);
    return () => clearTimeout(timer);
  }, [message]);
  const production = useLocalRead<Production>('/local/v1/production');
  const guidance = useLocalRead<ProductionGuidance>('/local/v1/production-guidance');
  const { status: cs2 } = useCs2Status();
  const orchestration = useLocalRead<OrchestrationView>('/local/v1/orchestration');
  const showCamera = Boolean(cs2?.preferMulnx || orchestration?.status.connected);
  const exit = useWorkspaceExitStatus();
  const visibleError = exit?.message || errorMessage || exit?.windowMessage || '';
  useEffect(() => {
    const hide = () => {
      void fetch('/local/v1/production', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
        .then((response) => response.json() as Promise<Production>)
        .then((current) =>
          current.mode === 'preparation'
            ? undefined
            : command('/operator/production', {
                action: 'hide',
                expectedRevision: current.revision,
              }),
        )
        .catch(() => setErrorMessage('工作区已隐藏，制作状态暂未同步。'));
    };
    window.addEventListener('mizar-hide', hide);
    return () => window.removeEventListener('mizar-hide', hide);
  }, []);
  async function action(run: () => Promise<unknown>, reportsExit = false) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setErrorMessage('');
    try {
      await run();
    } catch (error) {
      if (error instanceof HostWindowControlError) return;
      const detail = error instanceof Error ? error.message : '操作未完成。';
      const shared = reportsExit
        ? await desktopInvoke('workspace_exit_status').catch(() => null)
        : null;
      // Host owns exit errors. Do not leave a second, stale copy after recovery.
      if (shared?.message !== detail) setErrorMessage(detail);
    } finally {
      setBusy(false);
    }
  }
  const navigate = (open: Promise<unknown>) => {
    void open.catch((error: unknown) => {
      if (!(error instanceof HostWindowControlError))
        setErrorMessage(error instanceof Error ? error.message : '工具窗口未能打开。');
    });
  };
  const mixer = useMixerState();
  const micChannel = mixer.state?.channels.microphone ?? null;
  const micMuted = micChannel?.control === 'available' && micChannel.muted === true;
  const mode = sceneState?.director?.mode;
  const director = sceneState?.director;
  const manual = director?.intent === 'manual';
  const connected = obs?.connection === 'connected';
  const obsNeedsRepair = Boolean(connected && (obs.readiness?.blockingFindings?.length ?? 0) > 0);
  const obsRepairReason =
    obs?.readiness?.blockingFindings?.[0]?.message ||
    (obsPreparation.phase === 'failed' ? obsPreparation.message : '') ||
    visibleError ||
    'OBS 场景尚未就绪';
  async function retryObsPreparation() {
    await action(async () => {
      if (preparation && !preparation.running && !preparation.cancelled && isDesktopHost()) {
        await retryPendingPreparation();
        return;
      }
      const result: ObsPreparationOutcome = await repairObs();
      const blocking = result.blockingFindings ?? [];
      const warnings = result.warnings ?? [];
      if (blocking.length > 0) {
        setErrorMessage(blocking.map((item) => item.message).join('；'));
        return;
      }
      if (warnings.length > 0) {
        setMessage(`场景已修复，音频仍有提醒：${warnings[0]!.message}`);
        return;
      }
      const freshObs = result.obs ?? obs;
      if (freshObs && freshObs.sceneAligned === false && freshObs.expectedScene) {
        setMessage(
          `OBS 场景结构已就绪；当前处于「${freshObs.currentScene ?? '其他场景'}」，可点击场景按钮切至「${freshObs.expectedScene}」。`,
        );
        return;
      }
      setMessage('OBS 场景已就绪，可以开始制作');
    });
  }
  return (
    <main
      className="workspace-dock mizar-surface"
      data-camera={showCamera}
      aria-label="现场控制底栏"
    >
      <section className="workspace-direction" aria-label="节目控制">
        <div className="workspace-section-heading">
          <span
            className="workspace-director-mode"
            data-mode={mode}
            data-tone={mode === 'blocked' ? 'warning' : undefined}
          >
            {director?.temporaryTakeover
              ? '临时接管'
              : manual
                ? '手动编排'
                : mode === 'auto'
                  ? '自动编排'
                  : mode === 'blocked'
                    ? '等待自动切换'
                    : '准备中'}
          </span>
          {director && sceneState ? (
            <Checkbox
              label="自动编排"
              checked={!manual}
              disabled={busy}
              onChange={(event) => {
                const actionName = event.currentTarget.checked ? 'resume' : 'manual';
                void action(() =>
                  command('/operator/program-director', {
                    action: actionName,
                    expectedRevision: sceneState.revision,
                  }),
                );
              }}
            />
          ) : null}
          {director?.temporaryTakeover ? (
            <Button
              disabled={busy || !sceneState}
              onClick={() =>
                sceneState &&
                void action(() =>
                  command('/operator/program-director', {
                    action: 'resume',
                    expectedRevision: sceneState.revision,
                  }),
                )
              }
            >
              立即恢复自动
            </Button>
          ) : null}
        </div>
        <div className="workspace-scene-buttons" aria-label="手动切换场景">
          {PROGRAM_SCENES.map((scene) => (
            <Button
              key={scene.id}
              disabled={busy || !sceneState || !sceneState.available.includes(scene.id)}
              aria-pressed={
                (sceneState?.observedActive === undefined
                  ? sceneState?.active
                  : sceneState.observedActive) === scene.id
              }
              title={sceneState?.blocked?.[scene.id] ?? `手动切换到${scene.title}`}
              onClick={() =>
                sceneState && void action(() => selectProgramScene(scene.id, sceneState.revision))
              }
            >
              {scene.title}
            </Button>
          ))}
        </div>
        <div className="workspace-next-preview" aria-label="下一个场景预览">
          {guidance?.phase === 'pre_match' || guidance?.phase === 'map_end' ? (
            <Select
              label="热身播出"
              disabled={busy || !sceneState?.director}
              value={sceneState?.director?.warmupScene ?? 'waiting'}
              onChange={(event) => {
                const scene = event.currentTarget.value;
                if (sceneState && (scene === 'waiting' || scene === 'gameplay'))
                  void action(() =>
                    command('/operator/program-director', {
                      action: 'warmup',
                      scene,
                      expectedRevision: sceneState.revision,
                    }),
                  );
              }}
            >
              <option value="waiting">等待画面</option>
              <option value="gameplay">游戏画面</option>
            </Select>
          ) : null}
          <NextSceneCard
            director={sceneState?.director}
            bpActive={Boolean(bp && bp.state !== 'hidden')}
          />
        </div>
      </section>
      <section className="workspace-spectator" aria-label="现场控制">
        <div className="workspace-section-heading">
          {exit?.windowMessage ? (
            <Button
              className="workspace-window-warning"
              aria-label="窗口控制需要处理"
              onClick={() => {
                if (exit?.message && isDesktopHost()) {
                  void desktopInvoke('open_tool', { tool: 'review', presetId: 'exit' }).catch(() =>
                    setDetailsOpen(true),
                  );
                } else setDetailsOpen(true);
              }}
            >
              窗口告警
            </Button>
          ) : (
            <small>现场控制</small>
          )}
          {bp && bp.state !== 'hidden' && bp.projection ? (
            <span>
              BP · {bp.revealedCount} / {bp.projection.steps.length}
            </span>
          ) : null}
        </div>
        <div className="workspace-spectator__actions">
          <Button onClick={() => setDockDetail('display')}>本机显示</Button>
          <Button
            disabled={busy || !isDesktopHost()}
            aria-busy={busy}
            onClick={() =>
              void action(async () => {
                const focused = await desktopInvoke('restore_cs2_focus');
                if (!focused) setMessage('操作已完成，未能将焦点交还 CS2。');
              })
            }
          >
            返回游戏
          </Button>
        </div>
        {showCamera ? (
          <div role="region" aria-label="运镜控制">
            <CameraControls workspace />
          </div>
        ) : null}
        <Mixer compact mixer={mixer} />
      </section>
      <section className="workspace-production" aria-label="制作工具">
        <div className="workspace-section-heading">
          <span data-tone={obs && !connected ? 'warning' : undefined}>
            {obs?.collectionState === 'external'
              ? 'OBS · 个人集合'
              : obs?.collectionState === 'switching'
                ? 'OBS · 正在切换集合'
                : connected
                  ? 'OBS · 已连接'
                  : obs?.connection === 'invalid_password'
                    ? 'OBS · 密码无效'
                    : obs?.connection === 'password_required'
                      ? 'OBS · 需要密码'
                      : obs
                        ? 'OBS · 未连接'
                        : 'OBS · 连接待确认'}
          </span>
          <Button onClick={() => navigate(openPreparation('/settings?tab=obs'))}>OBS 配置</Button>
        </div>
        {obs?.collectionState === 'external' ? (
          <StatusBanner tone="info">
            场景与音频自动控制已暂停，切回「Mizar 制播」后继续。
          </StatusBanner>
        ) : null}
        <ObsOutputControls
          obsOutputs={obsOutputs}
          onError={setErrorMessage}
          connected={connected}
          microphone={micChannel}
          onUnmuteMicrophone={() => mixer.update('microphone', { muted: false })}
          startWarning={
            connected && !preparingObs && obs.collectionState !== 'external'
              ? obs.captureDiagnostic?.state === 'needs_attention'
                ? '游戏画面可能需要检查，请核对 OBS 预览。'
                : (obs.readiness?.warnings?.[0]?.message ?? null)
              : null
          }
        />
        {obs?.microphone?.reason ? (
          <p role="status">
            {obs.microphone.reason === 'unavailable'
              ? 'OBS 未枚举到可用麦克风。'
              : `首选麦克风不可用，当前使用 ${obs.microphone.actual}。`}
          </p>
        ) : null}
        <RivalHubLiveSourcePanel compact />
        {entryNotice ? (
          <Button onClick={() => setDockDetail('notices')}>
            {preparation?.running ? '启动准备 · 查看状态' : '上次准备结果'}
          </Button>
        ) : null}
        <Button onClick={() => setDockDetail('tools')}>更多工具</Button>
      </section>
      <Dialog open={dockDetail === 'tools'} title="更多工具" onClose={() => setDockDetail(null)}>
        <div className="workspace-tools">
          {showCamera ? (
            <Button onClick={() => navigate(openPreparation('/settings?tab=camera'))}>
              配置运镜
            </Button>
          ) : null}
          <Button
            onClick={() =>
              navigate(
                isDesktopHost()
                  ? desktopInvoke('open_tool', { tool: 'game-picture' })
                  : openPreparation('/workspace/game-picture'),
              )
            }
          >
            调整游戏画质
          </Button>
          <Button onClick={() => navigate(openTool('hud'))}>HUD 编辑器</Button>
          <Button
            onClick={() =>
              void openTool('diagnostics').catch((reason: unknown) =>
                setErrorMessage(reason instanceof Error ? reason.message : '诊断窗口无法打开。'),
              )
            }
          >
            运行诊断
          </Button>
          <Button
            disabled={busy || !isDesktopHost()}
            onClick={() =>
              void action(async () => {
                const request = ++layoutRequest.current;
                const result = await desktopInvoke('restore_layout');
                if (result === 'panels') {
                  setMessage('工作台面板布局请求已提交。');
                  return;
                }
                setMessage('布局请求已提交，游戏窗口对齐结果仍待确认。');
                void (async () => {
                  for (let attempt = 0; attempt < 32; attempt++) {
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                    const status = await desktopInvoke('cs2_host_status').catch(() => null);
                    if (request !== layoutRequest.current) return;
                    if (!status || status.layoutPending) continue;
                    if (!status.visible) return;
                    if (status.managed) {
                      setMessage('已确认 CS2 窗口对齐；工作台面板布局请求已提交。');
                      return;
                    }
                    if (!status.found || status.geometry?.alignmentRetries === 0) {
                      setMessage('');
                      setErrorMessage(
                        status.message ||
                          (!status.found
                            ? '尚未找到 CS2。打开游戏后再恢复布局。'
                            : '工作台面板布局请求已提交，CS2 窗口对齐尚未确认。'),
                      );
                      return;
                    }
                  }
                  if (request === layoutRequest.current)
                    setMessage('布局请求已提交，CS2 窗口对齐尚未确认。');
                })();
              })
            }
          >
            恢复布局
          </Button>
          <Button
            disabled={busy || !isDesktopHost()}
            aria-busy={overlayRecovering}
            onClick={() =>
              void action(async () => {
                setOverlayRecovering(true);
                try {
                  const result = await desktopInvoke('recover_program_overlay');
                  setMessage(result);
                } finally {
                  setOverlayRecovering(false);
                }
              })
            }
          >
            {overlayRecovering ? '正在重建本机 HUD…' : '恢复本机 HUD'}
          </Button>
          <Button
            disabled={!production || busy}
            onClick={() => production && void action(() => productionAction('hide', production))}
          >
            隐藏工作区
          </Button>
        </div>
      </Dialog>
      <Dialog open={dockDetail === 'display'} title="本机显示" onClose={() => setDockDetail(null)}>
        <LocalOverlayControls onMessage={setMessage} />
      </Dialog>
      <Dialog
        open={dockDetail === 'notices' && Boolean(entryNotice)}
        title={preparation?.running ? '启动准备状态' : '上次准备结果'}
        onClose={() => setDockDetail(null)}
      >
        {entryNotice ? (
          <StatusBanner tone={preparation?.running || preparation?.cancelled ? 'info' : 'warning'}>
            {entryNotice}
            {!preparation?.running && !preparation?.cancelled ? (
              <Button onClick={() => void action(() => retryPendingPreparation())}>重试准备</Button>
            ) : null}
            {!preparation?.cancelled && !preparation?.entered ? (
              <Button onClick={() => void action(() => cancelProductionEntry())}>取消准备</Button>
            ) : null}
          </StatusBanner>
        ) : null}
      </Dialog>
      <footer className="workspace-message" role="status">
        {micMuted ? <span className="workspace-mic-muted">麦克风已静音</span> : null}
        {preparingObs ? (
          <div className="workspace-obs-repair">
            <span>{obsPreparation.message || '正在修复 OBS…'}</span>
          </div>
        ) : obsNeedsRepair || obsPreparation.phase === 'failed' ? (
          <div className="workspace-obs-repair">
            <span title={obsRepairReason}>{obsRepairReason}</span>
            <Button variant="primary" disabled={busy} onClick={() => void retryObsPreparation()}>
              重试
            </Button>
          </div>
        ) : null}
        {!visibleError && !preparingObs && !obsNeedsRepair && obsPreparation.phase !== 'failed' ? (
          <span title={sceneState?.director?.reason ?? undefined}>
            {sceneState?.director?.reason || '点击场景切换播出 · 切换后保持手动'}
          </span>
        ) : null}
        {visibleError && !preparingObs && !obsNeedsRepair && obsPreparation.phase !== 'failed' ? (
          <button
            className="workspace-error"
            onClick={() => {
              if (exit?.message && isDesktopHost()) {
                void desktopInvoke('open_tool', { tool: 'review', presetId: 'exit' }).catch(() =>
                  setDetailsOpen(true),
                );
              } else setDetailsOpen(true);
            }}
            title={visibleError}
            aria-label="查看错误详情"
          >
            <span role="alert">{visibleError}</span>
          </button>
        ) : null}
        {message ? (
          <span className="workspace-feedback" role="status">
            {message}
          </span>
        ) : null}
        <div className="workspace-footer-actions">
          <Button onClick={() => navigate(openPreparation('/settings'))}>返回设置</Button>
          <Button
            className="workspace-exit"
            disabled={!production || busy || Boolean(exit?.busy)}
            aria-busy={busy || Boolean(exit?.busy)}
            onClick={() => {
              const { stream, record } = obsOutputs.outputs ?? {};
              setFinishReviewedOutputs(obsOutputs.outputs);
              setFinishStops({
                stream: stream?.active === true && stream.ownedBySession === true,
                record: record?.active === true && record.ownedBySession === true,
              });
              setFinishError('');
              setFinishOpen(true);
            }}
          >
            {exit?.busy ? '正在结束…' : '结束本次制作'}
          </Button>
        </div>
      </footer>

      {(() => {
        const currentOutputs = obsOutputs.outputs;
        const outputChanged = finishOutputKinds.some(
          (kind) => finishReviewedOutputs?.[kind].revision !== currentOutputs?.[kind].revision,
        );
        const unknownStop = finishOutputKinds.some(
          (kind) => finishStops[kind] && currentOutputs?.[kind].active == null,
        );
        const stoppingAnyOutput = finishOutputKinds.some(
          (kind) => finishStops[kind] && currentOutputs?.[kind].active === true,
        );
        const outputBusy = Boolean(obsOutputs.pending.stream || obsOutputs.pending.record);
        return (
          <Dialog
            open={finishOpen}
            title="结束本次制作？"
            onClose={() => {
              if (!busy) setFinishOpen(false);
            }}
            actions={
              <>
                <Button
                  disabled={busy}
                  onClick={() => {
                    if (!busy) setFinishOpen(false);
                  }}
                >
                  继续制作
                </Button>
                <Button
                  className="workspace-exit-confirm"
                  disabled={!production || busy || outputBusy || (!outputChanged && unknownStop)}
                  onClick={() =>
                    production &&
                    void action(async () => {
                      setFinishError('');
                      if (outputChanged) {
                        setFinishReviewedOutputs(currentOutputs);
                        return;
                      }
                      let reviewed = currentOutputs;
                      for (const output of finishOutputKinds) {
                        const state = reviewed?.[output];
                        if (!finishStops[output] || state?.active === false) continue;
                        if (state?.active !== true) return;
                        const label = finishOutputLabels[output];
                        try {
                          const updated = await obsOutputs.execute({
                            output,
                            action: 'stop',
                            expectedRevision: state.revision,
                          });
                          if (updated?.[output].active !== false) {
                            setFinishError(
                              updated?.[output].result?.message ??
                                `未能确认${label}已停止，请在 OBS 中核对。`,
                            );
                            return;
                          }
                          if (
                            finishOutputKinds.some(
                              (kind) =>
                                kind !== output &&
                                updated[kind].revision !== reviewed?.[kind].revision,
                            )
                          ) {
                            setFinishError('OBS 输出状态已变化，请核对后重新确认。');
                            return;
                          }
                          reviewed = updated;
                        } catch (error) {
                          setFinishError(
                            error instanceof Error
                              ? error.message
                              : `停止${label}失败，请在 OBS 中核对。`,
                          );
                          return;
                        }
                      }
                      await productionAction('finish', production);
                      setFinishOpen(false);
                    }, true)
                  }
                >
                  {outputChanged
                    ? '重新确认 OBS 输出'
                    : stoppingAnyOutput
                      ? '下播并结束制作'
                      : '结束本次制作'}
                </Button>
              </>
            }
          >
            <p>
              {isDesktopHost() ? '将关闭本次 CS2 并恢复由 Mizar 修改的设置，' : ''}
              停止自动编排，并尝试将 OBS 切到等待画面。
            </p>
            <p>网站同步将收尾，已接收的比赛记录继续等待确认，之后释放本次数据源。</p>
            {finishOutputKinds.map((kind) => {
              const state = currentOutputs?.[kind];
              if (state?.active !== true && !finishStops[kind]) return null;
              const label = finishOutputLabels[kind];
              const suffix =
                state?.active === undefined || state.active === null
                  ? '（状态待确认）'
                  : state.active === false
                    ? '（已停止）'
                    : state.ownedBySession === true
                      ? ''
                      : '（由 OBS 外部启动）';
              return (
                <Checkbox
                  key={kind}
                  label={`同时停止当前${label}${suffix}`}
                  checked={finishStops[kind]}
                  disabled={busy}
                  onChange={(event) =>
                    setFinishStops({ ...finishStops, [kind]: event.target.checked })
                  }
                />
              );
            })}
            {outputChanged ? (
              <StatusBanner tone="warning">
                OBS 输出状态已变化，请核对当前输出及停止选项。
              </StatusBanner>
            ) : unknownStop ? (
              <StatusBanner tone="warning">所选输出的状态待确认，请在 OBS 中核对。</StatusBanner>
            ) : null}
            {finishError ? <StatusBanner tone="danger">{finishError}</StatusBanner> : null}
          </Dialog>
        );
      })()}
      <Dialog
        open={detailsOpen}
        modal={false}
        title={exit?.message ? '结束制作需要处理' : '操作未完成'}
        onClose={() => setDetailsOpen(false)}
        showCloseButton={false}
        actions={
          <>
            {exit?.message ? (
              <Button
                onClick={() =>
                  void openPreparation('/').catch((reason: unknown) =>
                    setErrorMessage(
                      reason instanceof Error ? reason.message : '准备中心无法打开。',
                    ),
                  )
                }
              >
                打开准备中心
              </Button>
            ) : null}
            <Button onClick={() => setDetailsOpen(false)}>关闭详情</Button>
          </>
        }
      >
        <p>{visibleError}</p>
        <p>
          {exit?.message
            ? `${workspaceExitLabel(exit.stage)}：按原因处理后，在准备中心重试；再次失败时导出诊断包反馈。`
            : exit?.windowMessage
              ? '按上面的窗口控制原因处理，再点恢复布局或切回工作台重试；正常退出本次游戏后，在准备中心完成恢复。'
              : sceneState?.director?.reason}
        </p>
      </Dialog>
    </main>
  );
}

export function WorkspaceLeft() {
  return (
    <div className="workspace-viewport workspace-viewport--left">
      <WorkspaceLeftContent />
    </div>
  );
}

export function WorkspaceDock() {
  return (
    <MinBudgetCanvas minWidth={1280} minHeight={240}>
      <WorkspaceDockContent />
    </MinBudgetCanvas>
  );
}

export function WorkspacePreview() {
  return (
    <AspectRatioCanvas width={1920} height={1080}>
      <div className="workspace-preview">
        <WorkspaceLeftContent />
        <div className="workspace-preview__game">CS2 游戏画面</div>
        <WorkspaceDockContent />
      </div>
    </AspectRatioCanvas>
  );
}

function ExitReview() {
  const exit = useWorkspaceExitStatus();
  const [error, setError] = useState('');
  return (
    <div className="workspace-review-native">
      <Dialog
        open
        modal={false}
        title="结束制作需要处理"
        className="workspace-review-dialog"
        onClose={() => void closeReviewWindow().catch((reason) => setError(String(reason)))}
        actions={
          <>
            <Button
              variant="primary"
              onClick={() => void openPreparation('/').catch((reason) => setError(String(reason)))}
            >
              返回准备中心处理
            </Button>
            <Button
              onClick={() =>
                void openTool('diagnostics').catch((reason) => setError(String(reason)))
              }
            >
              运行诊断
            </Button>
          </>
        }
      >
        <p>
          {exit
            ? (exit.message ??
              (exit.busy
                ? '正在处理，请等待结果。'
                : '退出异常已处理，请返回准备中心查看当前状态。'))
            : '正在读取退出结果…'}
        </p>
        {exit?.message ? (
          <p>
            {workspaceExitLabel(exit.stage)}尚未完成。请返回准备中心处理，备份和处理记录仍保留。
          </p>
        ) : null}

        {error ? <p role="alert">{error}</p> : null}
      </Dialog>
    </div>
  );
}

export function WorkspaceReview() {
  if (new URLSearchParams(window.location.search).get('kind') === 'sync')
    return (
      <div className="workspace-review-native">
        <RivalHubSyncReview />
      </div>
    );
  if (new URLSearchParams(window.location.search).get('kind') === 'exit') return <ExitReview />;
  return (
    <div className="workspace-review-native">
      <WorkspaceReviewDetails />
      <section className="workspace-review-empty">
        <h1>本场核对</h1>
        <p>当前没有需要处理的提醒，或数据仍在加载。</p>
        <Button onClick={() => void closeReviewWindow()}>关闭窗口</Button>
      </section>
    </div>
  );
}

function WorkspaceReviewDetails() {
  const operator = useLocalChannelClient('operator');
  const program = useLocalChannelClient('program');
  const state = useSyncExternalStore(
    operator.subscribe,
    operator.getSnapshot,
    operator.getSnapshot,
  );
  const live = useSyncExternalStore(program.subscribe, program.getSnapshot, program.getSnapshot);
  return (
    <ContextPanel
      operator={state.state === 'live' ? (state.current?.payload ?? null) : null}
      program={live.state === 'live' ? (live.current?.payload ?? null) : null}
      programCursor={live.state === 'live' ? (live.current?.cursor ?? null) : null}
      connectionInRadar
    />
  );
}
