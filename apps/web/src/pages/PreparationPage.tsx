import { isDesktopHost } from '../api/desktop-transport';
import { SeriesBindingControls } from '../features/preparation/SeriesBindingControls';
import { MatchBpSection } from '../features/preparation/MatchBpSection';
import { useHudConfigClient } from '../api/realtime/hud-config-client';
import { hudStyleReference } from '../features/preparation/hud-style-reference';
import { EventMatchWorkspace } from '../features/preparation/EventMatchWorkspace';
import { BpPresentationSettingsPanel } from '../features/preparation/BpPresentationSettings';
import '../features/preparation/production.css';
import { usePreparationStatus } from '../api/preparation-status';
import { AutomaticPreparation } from '../features/preparation/AutomaticPreparation';
import { DemoTestPanel } from '../features/preparation/DemoTestPanel';
import { matchRound } from '../features/preparation/match-presentation';
import { ProductionStatus } from '../features/workspace/ProductionStatus';
import type { ContextEnvelope } from '@mizar/core/match-context';
import type { MatchDocumentV1 } from '@mizar/protocol/context';
import type { ProductionGuidance } from '@mizar/protocol/program-scenes';
import { MatchDocumentView, type MatchSection } from '../features/preparation/MatchDocumentView';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { OperatorShell } from '../features/operator/OperatorShell';
import { RivalHubPreparationPanel } from '../features/operator/RivalHubPreparationPanel';
import { RivalHubSyncControls } from '../features/operator/RivalHubSyncControls';
import { desktopInvoke } from '../api/desktop-client';
import { LocalTournamentEditor } from '../features/local-tournament/LocalTournamentEditor';
import { Button, Dialog, Panel, SourceBadge, StatusBanner, StatusPill } from '../ui';
import { LocalOverlayControls } from '../features/preparation/LocalOverlayControls';
import { LocalMatchControls } from '../features/preparation/LocalMatchControls';
import { useLocalTournament } from '../features/preparation/tournament';
import {
  cancelProductionEntry,
  openTool,
  productionAction,
  retryObsExit,
  useLocalRead,
  type Production,
} from '../api/production-client';
import { FirstRunWizard } from '../features/preparation/FirstRunWizard';
import { RivalHubAuthCard } from '../features/operator/RivalHubAuthCard';
import { useRivalHubAuth } from '../features/operator/useRivalHubAuth';
import { Settings } from '../features/preparation/Settings';
import { Cs2Recovery } from '../features/preparation/Cs2Recovery';
import { useWorkspaceExitStatus } from '../features/game/cs2-status';
import { useUpdateDraftGuard } from '../api/updates-client';
import '../features/preparation/preparation.css';

const tabs = {
  '/matches': [
    ['details', '比赛资料'],
    ['roster', '队伍与名单'],
  ],
  '/picture': [
    ['hud', '画面预览'],
    ['overlay', '本机 HUD'],
  ],
  '/settings': [
    ['general', '常规与声音'],
    ['environment', 'OBS 与游戏环境'],
    ['advanced', '高级与实验功能'],
    ['support', '诊断与反馈'],
  ],
} as const;

function TeamBadge({ name, logoUrl }: { readonly name: string; readonly logoUrl: string | null }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <span className="preparation-team-badge" aria-hidden="true">
      {logoUrl && logoUrl !== failedUrl ? (
        <img src={logoUrl} alt="" onError={() => setFailedUrl(logoUrl)} />
      ) : (
        name.slice(0, 1)
      )}
    </span>
  );
}

const HudPresetDirectory = lazy(() =>
  import('../features/preparation/HudPresetDirectory').then(({ HudPresetDirectory }) => ({
    default: HudPresetDirectory,
  })),
);

export function PreparationPage() {
  const [localMatchDirty, setLocalMatchDirty] = useState(false);
  useUpdateDraftGuard(localMatchDirty);
  const path = window.location.pathname === '/operator' ? '/' : window.location.pathname;
  const options = tabs[path as keyof typeof tabs];
  const query = new URLSearchParams(window.location.search);
  const rawTab = query.get('tab');
  const requestedSection = query.get('section');
  const isCameraDeepLink =
    rawTab === 'camera' || (rawTab === 'music' && requestedSection === 'camera');
  const expandExperimental =
    isCameraDeepLink || (rawTab === 'advanced' && requestedSection === 'launcher');
  const legacySettingsTabMap: Record<string, string> = {
    general: 'general',
    music: 'general',
    environment: 'environment',
    gsi: 'environment',
    obs: 'environment',
    advanced: 'advanced',
    observer: 'advanced',
    camera: 'advanced',
    rivalhub: 'advanced',
    support: 'support',
  };
  const requestedTab =
    path === '/settings'
      ? isCameraDeepLink
        ? 'advanced'
        : rawTab
          ? (legacySettingsTabMap[rawTab] ?? rawTab)
          : null
      : rawTab;
  const createFromServer =
    new URLSearchParams(window.location.search).get('createFromServer') === '1';
  const openMatchSelection =
    new URLSearchParams(window.location.search).has('select') ||
    new URLSearchParams(window.location.search).has('createLocal');
  const tab =
    (path === '/matches' && createFromServer ? 'roster' : undefined) ??
    options?.find(([key]) => key === requestedTab)?.[0] ??
    options?.[0][0] ??
    '';
  const envelope = useLocalRead<ContextEnvelope<MatchDocumentV1>>('/local/v1/match-document');
  const match = envelope?.document;
  const round = match ? matchRound(match) : null;
  const stageAndRound = [
    match?.stageLabel,
    round && !match?.stageLabel?.replace(/\s+/g, '').includes(round.replace(/\s+/g, ''))
      ? round
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const onAirHud = useHudConfigClient(path === '/');
  const matchGuidance = useLocalRead<ProductionGuidance>(
    path === '/matches' && (envelope?.source === 'rivalhub' || envelope?.source === 'cache')
      ? '/local/v1/production-guidance'
      : null,
    5000,
  );
  const {
    view,
    refresh,
    status: libraryStatus,
    unavailable: libraryUnavailable,
    error: libraryError,
    reload: reloadLibrary,
    reloading: libraryReloading,
  } = useLocalTournament();
  const local =
    envelope?.source === 'local' ||
    (envelope?.source === 'cache' && envelope.cachedFrom === 'local');
  const canWriteLocal =
    local && libraryStatus === 'ready' && view?.activeLocalMatchId === match?.matchId;
  const exit = useWorkspaceExitStatus();
  const production = useLocalRead<Production>('/local/v1/production');
  const rivalHubAuth = useRivalHubAuth({ enabled: path === '/' });
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [obsRetrying, setObsRetrying] = useState(false);
  const [obsRetryMessage, setObsRetryMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  const preparation = usePreparationStatus();
  const showEntryHelp = path === '/' && production?.mode === 'preparation';
  const entering = Boolean(preparation?.running && !preparation.entered);
  const [submittingEntry, setSubmittingEntry] = useState(false);
  const [cancellingEntry, setCancellingEntry] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  const [cancelError, setCancelError] = useState('');
  const cancelling = useRef(false);
  const [demoOpen, setDemoOpen] = useState(() =>
    new URLSearchParams(window.location.search).has('demoTest'),
  );
  const [librarySource, setLibrarySource] = useState<'local' | 'website'>(() =>
    new URLSearchParams(window.location.search).get('source') === 'website' ? 'website' : 'local',
  );

  function reportActionError(error: unknown) {
    setMessage(error instanceof Error ? error.message : '操作未完成。');
  }

  async function action(run: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await run();
    } catch (error) {
      reportActionError(error);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    const enter = () => {
      void fetch('/local/v1/production', { cache: 'no-store' })
        .then((response) => response.json() as Promise<Production>)
        .then((current) => productionAction('enter', current))
        .catch((error: unknown) => {
          setMessage(error instanceof Error ? error.message : '操作未完成。');
        });
    };
    window.addEventListener('mizar-enter', enter);
    return () => {
      window.removeEventListener('mizar-enter', enter);
    };
  }, []);

  const capabilities = useLocalRead<
    {
      id: string;
      label: string;
      ready: boolean;
      attention: boolean;
      reason: string;
      href: string;
      action: string | null;
    }[]
  >('/local/v1/readiness');

  const problems = (capabilities ?? []).filter((item) => item.attention && item.action);
  const settingsTitle: Record<string, string> = {
    general: '常规与声音',
    environment: 'OBS 与游戏环境',
    advanced: '高级与实验功能',
    support: '诊断与反馈',
  };

  return (
    <OperatorShell active={path}>
      <main className="preparation" data-page={path}>
        <AutomaticPreparation />
        {path === '/' ? <FirstRunWizard rivalHubAuth={rivalHubAuth} /> : null}
        {preparation?.message ? (
          <StatusBanner tone={preparation.running ? 'info' : 'warning'}>
            {preparation.message}
          </StatusBanner>
        ) : null}
        {production?.mode === 'preparation' && production.obsExitState === 'pending' ? (
          <StatusBanner tone="info">正在确认 OBS 等待画面。</StatusBanner>
        ) : null}
        {production?.mode === 'preparation' && production.obsExitState === 'unconfirmed' ? (
          <StatusBanner tone="warning">
            <span>OBS 等待画面尚未确认，请检查 OBS。</span>{' '}
            <Button
              disabled={obsRetrying || Boolean(exit?.busy)}
              onClick={() => {
                setObsRetrying(true);
                setObsRetryMessage(null);
                void retryObsExit(production)
                  .then(
                    () => setObsRetryMessage({ ok: true, text: 'OBS 等待画面已确认。' }),
                    (error: unknown) =>
                      setObsRetryMessage({
                        ok: false,
                        text: error instanceof Error ? error.message : 'OBS 收尾重试未完成。',
                      }),
                  )
                  .finally(() => setObsRetrying(false));
              }}
            >
              {obsRetrying ? '正在重试…' : '重试 OBS 收尾'}
            </Button>
          </StatusBanner>
        ) : null}
        {obsRetryMessage && (!obsRetryMessage.ok || production?.obsExitState === 'confirmed') ? (
          <StatusBanner tone={obsRetryMessage.ok ? 'success' : 'danger'}>
            {obsRetryMessage.text}
          </StatusBanner>
        ) : null}
        <header className="preparation-heading">
          <div>
            <h1>
              {path === '/resources'
                ? '比赛库'
                : path === '/matches'
                  ? '比赛资料'
                  : path === '/picture'
                    ? '播出画面'
                    : path === '/settings'
                      ? (settingsTitle[tab] ?? '设置')
                      : '本场准备'}
            </h1>
          </div>
          <div className="preparation-heading__actions">
            <Button
              variant="primary"
              aria-describedby={showEntryHelp ? 'preparation-entry-help' : undefined}
              disabled={busy || cancellingEntry || Boolean(exit?.busy) || !production}
              onClick={() =>
                production &&
                void action(async () => {
                  setSubmittingEntry(true);
                  try {
                    await productionAction('enter', production);
                  } finally {
                    setSubmittingEntry(false);
                  }
                })
              }
            >
              {entering || submittingEntry
                ? '正在打开工作台…'
                : production?.mode !== 'preparation'
                  ? '返回工作台'
                  : '打开工作台'}
            </Button>
            {showEntryHelp ? (
              <p id="preparation-entry-help">
                打开后自动准备游戏和 OBS，比赛资料可稍后选择。如已有 CS2，将正常关闭后重新启动。
              </p>
            ) : null}
          </div>
        </header>
        {entering || submittingEntry || cancellingEntry || cancelFailed ? (
          <Button
            disabled={cancellingEntry}
            onClick={() => {
              if (cancelling.current) return;
              cancelling.current = true;
              setCancellingEntry(true);
              setCancelError('');
              void cancelProductionEntry()
                .then(() => setCancelFailed(false))
                .catch((error: unknown) => {
                  setCancelFailed(true);
                  setCancelError(error instanceof Error ? error.message : '操作未完成。');
                })
                .finally(() => {
                  cancelling.current = false;
                  setCancellingEntry(false);
                });
            }}
          >
            {cancellingEntry ? '正在取消…' : cancelFailed ? '重试取消' : '取消进入'}
          </Button>
        ) : null}

        {!(path === '/settings' && tab === 'environment') ? (
          <Cs2Recovery production={production} />
        ) : null}
        {cancelError ? <StatusBanner tone="danger">{cancelError}</StatusBanner> : null}
        {message ? (
          <StatusBanner tone="danger">
            {message}
            {message.includes('CS2 启动设置') ? (
              <p>
                <a href="/settings?tab=advanced&section=launcher">打开游戏启动设置</a>
              </p>
            ) : null}
          </StatusBanner>
        ) : null}
        {options ? (
          <nav className="preparation-tabs" aria-label="页面分区">
            {options.map(([key, label]) => (
              <a
                key={key}
                href={`${path}?tab=${key}`}
                aria-current={key === tab ? 'page' : undefined}
              >
                {label}
              </a>
            ))}
          </nav>
        ) : null}

        {path === '/' ? (
          <div className="preparation-dashboard" data-selected={Boolean(match)}>
            {!match ? (
              <Panel className="preparation-task-panel">
                <div className="preparation-task-content">
                  <div className="preparation-task-header">
                    <div>
                      <h2>选择比赛</h2>
                      <p>可先进入工作台准备 OBS、音画和音乐，再选择比赛。</p>
                    </div>
                  </div>
                  <div className="preparation-actions">
                    <Button
                      variant="primary"
                      onClick={() => {
                        window.location.href = '/resources';
                      }}
                    >
                      选择已有比赛
                    </Button>

                    {rivalHubAuth.connection?.paired && !rivalHubAuth.connection?.refreshError ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          window.location.href = '/resources?source=website';
                        }}
                      >
                        从 RivalHub 选择比赛
                      </Button>
                    ) : null}

                    <Button
                      variant="secondary"
                      onClick={() => {
                        window.location.href = '/matches?createLocal=1#local-match';
                      }}
                    >
                      创建本地比赛
                    </Button>
                  </div>
                  {!(rivalHubAuth.connection?.paired && !rivalHubAuth.connection?.refreshError) ? (
                    <RivalHubAuthCard variant="compact" auth={rivalHubAuth} />
                  ) : null}
                </div>
                <div className="preparation-task-art" aria-hidden="true">
                  <img src="/brand/mizar-mark.svg" alt="" />
                </div>
              </Panel>
            ) : (
              <Panel className="preparation-match">
                <div className="preparation-match__meta">
                  {match.competition?.name ? <span>{match.competition.name}</span> : null}
                  <StatusPill tone="info">
                    {envelope?.source === 'fixture'
                      ? '示例比赛'
                      : envelope?.source === 'local'
                        ? '本地比赛'
                        : 'RivalHub'}
                    {envelope?.freshness === 'stale' ? ' · 缓存资料' : ''}
                  </StatusPill>
                </div>
                <h2 className="preparation-match__teams">
                  <span className="preparation-match__team">
                    <TeamBadge name={match.entrants.a.name} logoUrl={match.entrants.a.logoUrl} />
                    <strong title={match.entrants.a.name}>{match.entrants.a.name}</strong>
                  </span>
                  <span className="preparation-match__versus">VS</span>
                  <span className="preparation-match__team">
                    <TeamBadge name={match.entrants.b.name} logoUrl={match.entrants.b.logoUrl} />
                    <strong title={match.entrants.b.name}>{match.entrants.b.name}</strong>
                  </span>
                </h2>
                <p>
                  {[
                    match.matchLabel &&
                    match.matchLabel.trim().toLowerCase() !==
                      `${match.entrants.a.name} vs ${match.entrants.b.name}`.trim().toLowerCase()
                      ? match.matchLabel
                      : null,
                    match.scheduledAt
                      ? new Date(match.scheduledAt).toLocaleString('zh-CN', {
                          timeZone: 'Asia/Shanghai',
                          hour12: false,
                        })
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                <div className="preparation-actions">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      window.location.href = '/resources';
                    }}
                  >
                    切换比赛
                  </Button>
                </div>
              </Panel>
            )}

            {match ? (
              <nav className="preparation-task-links" aria-label="本场准备任务">
                <a href="/matches">
                  <div className="preparation-task-title">
                    <strong>
                      <small>01</small> 比赛资料
                    </strong>
                  </div>
                  <div className="preparation-task-summary">
                    {match.entrants.a.players.filter((p) => p.isStarter).length === 5 &&
                    match.entrants.b.players.filter((p) => p.isStarter).length === 5 ? (
                      <b>双方首发齐全</b>
                    ) : (
                      (['a', 'b'] as const).map((side) => (
                        <div className="preparation-task-roster" key={side}>
                          <span title={match.entrants[side].name}>{match.entrants[side].name}</span>
                          <b>
                            {match.entrants[side].players.length
                              ? `首发 ${match.entrants[side].players.filter((p) => p.isStarter).length} 人`
                              : '名单待填写'}
                          </b>
                        </div>
                      ))
                    )}
                    <p>{stageAndRound || '阶段与轮次待填写'}</p>
                  </div>
                  <span className="preparation-task-entry">查看比赛资料 →</span>
                </a>
                <a
                  href="/matches#match-bp"
                  onClick={(event) => {
                    event.preventDefault();
                    window.location.href = '/matches#match-bp';
                  }}
                >
                  <div className="preparation-task-title">
                    <strong>
                      <small>02</small> 地图禁选
                    </strong>
                  </div>
                  <div className="preparation-task-summary">
                    <b>
                      {match.veto.length ? `已有 ${match.veto.length} 步 BP 记录` : '尚未录入 BP'}
                    </b>
                    {match.maps.length ? (
                      <ol className="preparation-task-maps">
                        {match.maps.map((map, index) => (
                          <li key={index}>
                            <small>{index + 1}</small>
                            {map.mapName.replace(/^de_/, '')}
                          </li>
                        ))}
                      </ol>
                    ) : null}
                  </div>
                  <span className="preparation-task-entry">查看地图与禁选 →</span>
                </a>
                <a className="preparation-task-hud" href="/picture?tab=hud">
                  <div className="preparation-task-title">
                    <strong>
                      <small>03</small> HUD 与包装
                    </strong>
                  </div>
                  <div className="preparation-task-summary">
                    {onAirHud.status === 'ready' ? (
                      <div className="preparation-task-preset-row">
                        <b className="preparation-task-preset" title={onAirHud.current.preset.name}>
                          已启用 · {onAirHud.current.preset.name}
                        </b>
                        <SourceBadge kind="sample" compact />
                      </div>
                    ) : (
                      <p>
                        {onAirHud.status === 'loading'
                          ? '正在读取启用预设…'
                          : '暂时无法确认启用预设，请检查连接。'}
                      </p>
                    )}
                  </div>
                  {onAirHud.status === 'ready' ? (
                    <figure className="preparation-task-reference">
                      <img
                        src={hudStyleReference(onAirHud.current.widgets['top-score-bar'].variant)}
                        alt="HUD 风格参考"
                      />
                    </figure>
                  ) : null}
                  <span className="preparation-task-entry">选择与编辑 →</span>
                </a>
              </nav>
            ) : null}
            <div className="preparation-overview">
              {problems.length ? (
                <Panel>
                  <h2>需要处理</h2>
                  {problems.map(({ id, label, reason, href, action: nextAction }) => (
                    <a
                      className="preparation-readiness"
                      data-tone="warning"
                      key={id}
                      href={href}
                      aria-label={nextAction ?? `检查 ${label}`}
                    >
                      <svg
                        aria-hidden="true"
                        className="preparation-check-icon"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                      >
                        <circle cx="12" cy="12" r="9" />
                        <path d="M12 7v6" />
                        <circle cx="12" cy="17" r="0.75" fill="currentColor" stroke="none" />
                      </svg>
                      <div>
                        <strong>{label}</strong>
                        <p>{reason}</p>
                      </div>
                      <span className="mizar-button">{nextAction}</span>
                    </a>
                  ))}
                </Panel>
              ) : null}
              <Panel className="preparation-quick-tools">
                <h2>工具与试播</h2>
                <div className="preparation-actions">
                  {(
                    [
                      ['hud', 'HUD 编辑器'],
                      ['bp', '地图与禁选'],
                      ['diagnostics', '运行诊断'],
                    ] as const
                  ).map(([tool, label]) => (
                    <Button key={tool} onClick={() => void action(() => openTool(tool))}>
                      {label}
                    </Button>
                  ))}
                  <Button onClick={() => setDemoOpen(true)}>Demo 试播</Button>
                </div>
              </Panel>
            </div>
            <Dialog
              className="demo-test-dialog"
              title="Demo 试播"
              open={demoOpen}
              onClose={() => setDemoOpen(false)}
            >
              <DemoTestPanel forceExpanded={demoOpen} />
            </Dialog>

            {match && production && production.mode !== 'preparation' ? (
              <ProductionStatus
                matchId={match.matchId}
                observedGuidance={
                  path === '/matches' &&
                  (envelope?.source === 'rivalhub' || envelope?.source === 'cache')
                    ? matchGuidance
                    : undefined
                }
                observedProduction={production}
              />
            ) : null}
          </div>
        ) : path === '/resources' ? (
          <>
            <div className="preparation-library-sources" aria-label="比赛库来源">
              <Button
                variant={librarySource === 'local' ? 'primary' : 'secondary'}
                aria-pressed={librarySource === 'local'}
                onClick={() => setLibrarySource('local')}
              >
                本地赛事
              </Button>
              <Button
                variant={librarySource === 'website' ? 'primary' : 'secondary'}
                aria-pressed={librarySource === 'website'}
                onClick={() => setLibrarySource('website')}
              >
                RivalHub 赛事
              </Button>
            </div>
            <div hidden={librarySource !== 'local'}>
              {libraryStatus !== 'ready' ? (
                <StatusBanner tone="warning">
                  {libraryStatus === 'loading'
                    ? '正在读取比赛库…'
                    : (libraryError ??
                      '比赛库读取失败，保留最近资料与草稿；连接恢复前暂停保存和载入。')}
                </StatusBanner>
              ) : null}
              {libraryUnavailable ? (
                <Button loading={libraryReloading} onClick={() => void reloadLibrary()}>
                  重新加载资料库
                </Button>
              ) : null}
              {view ? (
                <EventMatchWorkspace
                  view={view}
                  refresh={refresh}
                  action={action}
                  canWrite={libraryStatus === 'ready'}
                />
              ) : null}
              <details>
                <summary>回收站与本地管理</summary>
                <LocalMatchControls mode="select" action={action} />
              </details>
            </div>
            {librarySource === 'website' ? <RivalHubPreparationPanel mode="matches" /> : null}
          </>
        ) : path === '/matches' ? (
          <>
            <RivalHubSyncControls />
            <details
              className="preparation-switch"
              open={!match || createFromServer || openMatchSelection}
            >
              <summary>切换比赛</summary>
              {!match ? (
                <p>只需队名与赛制即可创建本地比赛；进入现场并连接服务器后，可识别十人名单。</p>
              ) : null}
              <h2 id="local-match">本地比赛</h2>
              <LocalMatchControls action={action} />
              <h2>RivalHub</h2>
              <RivalHubPreparationPanel mode="matches" />
            </details>
            {match && local ? (
              <>
                {libraryError ? <StatusBanner tone="warning">{libraryError}</StatusBanner> : null}
                {libraryUnavailable ? (
                  <Button loading={libraryReloading} onClick={() => void reloadLibrary()}>
                    重新加载资料库
                  </Button>
                ) : null}
                {tab === 'roster' ? (
                  <StatusBanner tone="info">
                    现场首发可在工作台连接服务器后识别；这里维护队伍资料与完整名单。
                  </StatusBanner>
                ) : null}
                {tab === 'details' ? (
                  <MatchDocumentView document={match} section="details" />
                ) : null}
                <details open={tab === 'roster'}>
                  <summary>{tab === 'roster' ? '编辑队伍与名单' : '编辑比赛资料'}</summary>
                  <LocalTournamentEditor
                    document={match}
                    canSave={canWriteLocal}
                    section={tab as MatchSection}
                    view={view}
                    refresh={refresh}
                    action={action}
                    onDirtyChange={setLocalMatchDirty}
                  />
                </details>
              </>
            ) : match ? (
              <>
                <div className="preparation-match__meta">
                  <span>
                    {envelope?.source === 'local'
                      ? '正在读取本地编辑状态。'
                      : envelope?.source === 'fixture'
                        ? 'RivalHub 赛事快照 · 示例比赛'
                        : 'RivalHub 比赛资料'}
                  </span>
                  {matchGuidance?.matchId === match.matchId &&
                  matchGuidance.rivalhubUrl &&
                  envelope?.source !== 'fixture' ? (
                    <a
                      href={matchGuidance.rivalhubUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(event) => {
                        if (!isDesktopHost()) return;
                        event.preventDefault();
                        const url = event.currentTarget.href;
                        void action(() =>
                          desktopInvoke('open_rivalhub_workbench', {
                            url,
                          }),
                        );
                      }}
                    >
                      在网站管理
                    </a>
                  ) : null}
                </div>
                <MatchDocumentView document={match} section={tab as MatchSection} />
              </>
            ) : null}
            {tab === 'details' && match ? (
              <MatchBpSection
                document={match}
                local={local}
                canWrite={canWriteLocal}
                contextRevision={view?.contextRevision}
              />
            ) : null}
            {tab === 'details' && match ? (
              <details
                id="series-binding"
                open={
                  window.location.hash === '#series-binding' ||
                  query.get('tab') === 'maps' ||
                  undefined
                }
              >
                <summary>现场地图对应（异常时处理）</summary>
                <SeriesBindingControls />
              </details>
            ) : null}
          </>
        ) : path === '/picture' ? (
          tab === 'hud' ? (
            <>
              <Suspense fallback={<StatusBanner tone="info">正在加载画面预览…</StatusBanner>}>
                <HudPresetDirectory action={action} />
              </Suspense>
              <BpPresentationSettingsPanel />
            </>
          ) : (
            <div className="preparation-overlay-workspace">
              <Panel className="preparation-overlay-display">
                <header>
                  <h2>本机 HUD</h2>
                  <p>仅影响本机显示，OBS 播出不变。其他 HUD 跟随当前预设。</p>
                </header>
                <LocalOverlayControls />
              </Panel>
              <Panel></Panel>
            </div>
          )
        ) : (
          <Settings tab={tab} expandExperimental={expandExperimental} />
        )}
      </main>
    </OperatorShell>
  );
}
