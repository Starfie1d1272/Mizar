import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { ProgramProjection } from '@mizar/core/projection';
import {
  programTransition,
  type ProgramPhase,
  type ProgramSceneId,
  type ProgramSceneState,
  type ProgramPresentation,
} from '@mizar/protocol/program-scenes';
import type { BpSession } from '../bp/controller.js';
import { replaceDurableJson } from '../infrastructure/durable-json.js';
import {
  sceneExecutionScope,
  sceneMatchScope,
  sceneRequestScope,
  sceneResultScope,
} from '../scope/identities.js';
import type { ProjectionCoordinator } from '../projections/projection-coordinator.js';
import type { ProgramSceneController } from './controller.js';
import { settledRegulationBreak } from './presentation.js';

export const DEFAULT_PROGRAM_TIMINGS = Object.freeze({
  bpFinalMs: 12_000,
  introMs: 6_000,
  shortIntroMs: 2_000,
  hudLeadMs: 5_000,
  halftimeLeadMs: 5_000,
  mapResultMs: 12_000,
  ggHoldMs: 3_000,
  warmupFinalMs: 10_000,
  bpRevealSettleMs: 450,
  switchBudgetMs: 1000,
});

type DirectorView = NonNullable<ProgramSceneState['director']>;
type WarmupScene = 'waiting' | 'gameplay';
type Decision = {
  scene: ProgramSceneId | null;
  condition: string;
  take: boolean;
  replayBp?: boolean;
};

const take = (scene: ProgramSceneId, condition = '当前节目阶段已就绪。'): Decision => ({
  scene,
  condition,
  take: true,
});

function wait(scene: ProgramSceneId | null, condition: string): Decision {
  return { scene, condition, take: false };
}

export function programPhase(
  p: ProgramProjection,
  breakLeadMs: number = DEFAULT_PROGRAM_TIMINGS.halftimeLeadMs,
): ProgramPhase {
  if (!p.match) return 'prematch';
  const series = p.series;
  const current = series?.maps.find((map) => map.mapOrder === series.currentMapOrder);
  if (series?.status === 'completed') return 'postmatch';
  const formal =
    current?.status === 'current' &&
    current.mapName === p.map.name &&
    series?.bindingState === 'bound';
  if (formal && (p.map.phase === 'live' || p.map.phase === 'intermission')) {
    const boundary = settledRegulationBreak(p);
    if (
      boundary &&
      p.round?.phase !== 'live' &&
      !(
        p.clock?.phase === 'freezetime' &&
        p.clock.endsInSeconds !== null &&
        p.clock.endsInSeconds * 1000 <= breakLeadMs
      )
    )
      return boundary;
    return 'gameplay';
  }
  const nextMap = series?.maps.find((map) => map.status === 'pending' || map.status === 'current');
  if (p.map.phase === 'warmup' && nextMap?.mapName === p.map.name) return 'warmup';
  return series?.maps.some((map) => map.status === 'completed') ? 'intermap' : 'prematch';
}

/** Owns program phase and intent. The scene controller reports the confirmed Take. */
export class ProgramDirector {
  private view: DirectorView = {
    mode: 'preparation',
    phase: 'prematch',
    intent: 'auto',
    readiness: 'waiting',
    next: null,
    nextReason: '等待编排数据。',
    reason: null,
    introDurationMs: 6000,
    sceneElapsedMs: 0,
  };
  private manual = false;
  private takeover: ProgramPhase | null = null;
  private inFlight: ProgramSceneId | null = null;
  private nextAttemptAt = 0;
  private warmupChoice: WarmupScene = 'waiting';
  private warmupChanged = false;
  private elapsed = 0;
  private lastTime: number | null = null;
  private scene: ProgramSceneId = 'waiting';
  private phase: ProgramPhase = 'prematch';
  private matchKey = '';
  private mapKey = '';
  private firstBpPlayed = false;
  private bpShownAt: number | null = null;
  private introStarted = false;
  private resultShown = false;
  private liveMap = '';
  private ggUntil = 0;
  private generation = 0;
  private readonly preferencePath: string | undefined;

  constructor(
    private readonly projections: ProjectionCoordinator,
    private readonly scenes: ProgramSceneController,
    private readonly bp: BpSession,
    private readonly production: () => boolean,
    private readonly now = () => performance.now(),
    private readonly timings = DEFAULT_PROGRAM_TIMINGS,
    private readonly presentation: () => ProgramPresentation | undefined = () => undefined,
    private readonly isOutputLive: () => boolean = () => true,
    obsConfigPath?: string,
  ) {
    this.preferencePath = obsConfigPath
      ? join(dirname(obsConfigPath), 'program-preferences.json')
      : undefined;
  }

  async loadWarmupScene(log: FastifyBaseLogger): Promise<void> {
    if (!this.preferencePath) return;
    try {
      const saved: unknown = JSON.parse(await readFile(this.preferencePath, 'utf8'));
      if (
        typeof saved !== 'object' ||
        saved === null ||
        !('warmupScene' in saved) ||
        (saved.warmupScene !== 'waiting' && saved.warmupScene !== 'gameplay')
      )
        throw new Error('热身画面偏好无效。');
      this.warmupChoice = saved.warmupScene;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      log.warn({ err }, '热身画面偏好无法读取，保留原文件。');
    }
  }

  get(): DirectorView {
    return { ...this.view, warmupScene: this.warmupChoice, sceneElapsedMs: this.elapsed };
  }

  hasObservedIntermap(): boolean {
    const presentation = this.presentation();
    return (
      presentation?.intermap !== undefined &&
      presentation.intermap.mapOrder > (presentation.completed.at(-1)?.mapOrder ?? 0)
    );
  }

  async setWarmupScene(scene: WarmupScene, valid: () => boolean): Promise<boolean> {
    if (!valid()) return false;
    if (this.preferencePath) {
      const saved = await replaceDurableJson(
        this.preferencePath,
        { warmupScene: scene },
        { canCommit: valid },
      );
      if (!saved) return false;
    }
    this.warmupChoice = scene;
    this.warmupChanged = true;
    this.interrupt();
    return true;
  }

  canApplyWarmupScene(): boolean {
    const { program, operator } = this.projections.getCurrent();
    return (
      this.production() &&
      operator.matchContext.origin !== 'fixture' &&
      this.currentPhase(program) === 'warmup'
    );
  }

  isHeld(): boolean {
    return this.manual || this.takeover !== null;
  }

  hold(): void {
    this.manual = true;
    this.takeover = null;
    this.interrupt();
    this.view = {
      ...this.view,
      mode: 'manual',
      intent: 'manual',
      temporaryTakeover: false,
      gg: null,
    };
  }

  takeOver(): void {
    if (this.manual) return;
    this.takeover = this.currentPhase(this.projections.getCurrent().program);
    this.interrupt();
    this.view = { ...this.view, mode: 'manual', temporaryTakeover: true, gg: null };
  }

  resume(): void {
    this.manual = false;
    this.takeover = null;
    this.interrupt();
    this.view = { ...this.view, mode: 'auto', intent: 'auto', temporaryTakeover: false };
  }

  clearRetryDelay(): void {
    this.nextAttemptAt = 0;
  }

  interrupt(): void {
    this.generation++;
    this.nextAttemptAt = 0;
  }

  private takeBudget(from: ProgramSceneId, to: ProgramSceneId): number {
    return programTransition(from, to).durationMs + this.timings.switchBudgetMs;
  }

  private bpRecapMs(): number {
    return Math.max(
      this.timings.bpFinalMs,
      this.bp.revealDurationMs() + this.timings.bpRevealSettleMs,
    );
  }

  private bpRecapFits(p: ProgramProjection, active: ProgramSceneId): boolean {
    return (
      p.map.roundNumber === 0 &&
      p.round?.phase === 'freezetime' &&
      p.clock?.phase === 'freezetime' &&
      (p.clock.endsInSeconds ?? 0) * 1000 >=
        this.timings.hudLeadMs +
          this.takeBudget(active, 'bp') +
          this.takeBudget('bp', 'gameplay') +
          this.bpRecapMs()
    );
  }

  private hudDue(p: ProgramProjection, active: ProgramSceneId): boolean {
    return (
      p.round?.phase === 'live' ||
      (p.clock?.phase === 'freezetime' &&
        p.clock.endsInSeconds !== null &&
        p.clock.endsInSeconds * 1000 <=
          this.timings.hudLeadMs + this.takeBudget(active, 'gameplay'))
    );
  }

  currentPhase(p: ProgramProjection): ProgramPhase {
    const phase = programPhase(
      p,
      this.timings.halftimeLeadMs + this.takeBudget('halftime', 'gameplay'),
    );
    const activeMap = p.series?.maps.some((map) => map.status === 'current') ?? false;
    if (
      sceneMatchScope(p) === this.matchKey &&
      phase !== 'postmatch' &&
      p.status.telemetry !== 'fresh' &&
      (phase !== 'intermap' || activeMap)
    )
      return this.phase;
    return phase;
  }

  private decide(p: ProgramProjection, active: ProgramSceneId, phase: ProgramPhase): Decision {
    const bpReady = () => this.projections.getBpAssessment().readiness === 'ready';
    if (
      phase === 'prematch' ||
      phase === 'warmup' ||
      phase === 'intermap' ||
      phase === 'postmatch'
    ) {
      const result =
        phase === 'intermap' && this.hasObservedIntermap()
          ? undefined
          : this.presentation()?.completed.at(-1);
      const isResult = phase === 'intermap' || phase === 'postmatch';
      const following =
        phase === 'postmatch'
          ? 'match_result'
          : phase === 'intermap'
            ? 'intermap'
            : phase === 'warmup'
              ? this.warmupChoice
              : 'waiting';
      if (isResult && phase === 'postmatch' && active === following)
        return wait(null, '本场节目已结束。');
      if (isResult && !this.resultShown && result) {
        const remainingMs = this.ggUntil - this.now();
        if (active === 'gameplay' && remainingMs > 0) {
          this.view.gg = { mapEpoch: result.cursor.mapEpoch, remainingMs };
          return wait('map_result', '等待单图结束提示。');
        }
        return take('map_result');
      }
      if (isResult && active === 'map_result' && this.elapsed < this.timings.mapResultMs)
        return wait(following, '等待单图统计展示结束。');
      if (phase === 'warmup' && this.warmupChanged)
        return take(this.warmupChoice, '应用热身画面偏好。');
      if (!isResult && !this.firstBpPlayed && p.match && bpReady()) {
        if (this.isOutputLive()) return take('bp', '推流或录制已确认，播放首次 BP。');
        if (active !== following) return take(following);
        return wait('bp', '开播后自动播放 BP。');
      }
      if (!isResult && active === 'bp' && this.bp.get().state !== 'hidden') {
        if (this.bp.get().state === 'shown') this.bpShownAt ??= this.elapsed;
        if (
          this.bpShownAt === null ||
          this.elapsed - this.bpShownAt < this.timings.warmupFinalMs + this.timings.bpRevealSettleMs
        )
          return wait(following, '等待 BP 展示结束。');
      }
      return take(following);
    }

    if (p.status.telemetry !== 'fresh') return wait(null, '等待当前比赛遥测恢复。');
    if (phase === 'halftime' || phase === 'overtime_break') {
      if (this.presentation()?.halftime?.boundary !== phase)
        return wait('halftime', '等待已结算边界的比赛统计。');
      if (active === 'halftime') return wait('gameplay', '等待下半场或加时开始。');
      return take('halftime');
    }
    const seconds = p.clock?.phase === 'freezetime' ? p.clock.endsInSeconds : null;
    const firstFreeze =
      p.map.roundNumber === 0 && p.round?.phase === 'freezetime' && seconds !== null && seconds > 0;
    if (!firstFreeze || this.hudDue(p, active)) {
      if (active === 'gameplay' && !this.scenes.automaticReassertNeeded()) {
        const { ct, t } = p.map.score;
        if (
          ct !== null &&
          t !== null &&
          (ct + t < 12 || (ct === 12 && t === 11) || (ct === 11 && t === 12))
        )
          return wait('halftime', '等待常规半场或加时前的结算。');
        return wait('map_result', '等待单图结果确认。');
      }
      return take('gameplay', '正式比赛画面优先。');
    }
    if (active === 'matchup' && this.introStarted) {
      return this.elapsed >= this.view.introDurationMs
        ? take('gameplay')
        : wait('gameplay', '等待对阵板展示结束。');
    }
    const remaining = seconds * 1000;
    const toGame = this.timings.hudLeadMs + this.takeBudget('matchup', 'gameplay');
    if (active === 'bp' && this.introStarted && this.elapsed < this.bpRecapMs())
      return wait('gameplay', '等待首回合 BP 回顾结束。');
    const introBudget = remaining - toGame - this.takeBudget(active, 'matchup');
    if (!this.introStarted && bpReady() && this.isOutputLive() && this.bpRecapFits(p, active))
      return { ...take('bp'), replayBp: true };
    if (introBudget >= this.timings.shortIntroMs) {
      this.view.introDurationMs = Math.min(introBudget, this.timings.introMs);
      return take('matchup');
    }
    return take('gameplay');
  }

  async tick(): Promise<void> {
    const time = this.now();
    const obsWritable = this.scenes.obsWritesAllowed();
    const { program: p, operator } = this.projections.getCurrent();
    const active = this.scenes.get().active;
    const phase = this.currentPhase(p);
    const producing = this.production() && operator.matchContext.origin !== 'fixture';
    this.bp.setPaused(
      producing &&
        phase === 'gameplay' &&
        p.status.telemetry === 'fresh' &&
        p.status.identity !== 'mismatch' &&
        ['paused', 'timeout_ct', 'timeout_t'].includes(p.clock?.phase ?? ''),
    );
    const matchKey = sceneMatchScope(p);
    const mapKey = sceneExecutionScope(p);
    if (matchKey !== this.matchKey) {
      this.matchKey = matchKey;
      this.firstBpPlayed = false;
    }
    const heldBeforePhase = this.manual || this.takeover !== null;
    if (this.takeover !== null && this.takeover !== phase) this.takeover = null;
    const mapResultScope = sceneResultScope(p);
    if (phase === 'gameplay' && p.status.telemetry === 'fresh' && p.status.identity !== 'mismatch')
      this.liveMap = mapResultScope;
    if (this.phase !== phase) {
      this.ggUntil =
        !heldBeforePhase &&
        (phase === 'intermap' || phase === 'postmatch') &&
        active === 'gameplay' &&
        this.liveMap === mapResultScope
          ? time + this.timings.ggHoldMs
          : 0;
    }
    if (mapKey !== this.mapKey && (phase === 'warmup' || phase === 'gameplay')) {
      this.mapKey = mapKey;
      this.introStarted = false;
      this.resultShown = false;
    }
    const changedScene = active !== this.scene;
    if (changedScene || this.phase !== phase) {
      this.scene = active;
      this.elapsed = 0;
      if (changedScene) this.bpShownAt = null;
    } else if (this.lastTime !== null) {
      this.elapsed += Math.min(1000, Math.max(0, time - this.lastTime));
    }
    this.phase = phase;
    this.lastTime = time;
    this.view.gg = null;
    const decision = this.decide(p, active, phase);
    const held = this.manual || this.takeover !== null;
    const taking =
      decision.take &&
      decision.scene !== null &&
      (decision.scene !== active ||
        this.scenes.automaticReassertNeeded() ||
        decision.replayBp === true);
    const blocked = taking ? this.scenes.automaticBlockedReason(decision.scene!) : null;
    const retrying = taking && time < this.nextAttemptAt;
    const ready = obsWritable && producing && taking && !held && !blocked && !retrying;
    this.view = {
      ...this.view,
      phase,
      intent: this.manual ? 'manual' : 'auto',
      temporaryTakeover: this.takeover !== null,
      readiness: ready ? 'ready' : 'waiting',
      mode: !producing ? 'preparation' : held ? 'manual' : blocked ? 'blocked' : 'auto',
      next: decision.scene === active ? null : decision.scene,
      nextStatus: decision.scene ? 'predicted' : phase === 'postmatch' ? 'complete' : 'awaiting',
      nextReason: decision.condition,
      readyToTake: ready ? decision.scene : null,
      reason: held ? '人工控制当前画面。' : (blocked ?? (retrying ? this.view.reason : null)),
    };
    if (!producing || held || !obsWritable) return;
    if (this.inFlight) {
      if (
        this.inFlight !== 'gameplay' &&
        decision.take &&
        decision.scene === 'gameplay' &&
        phase === 'gameplay' &&
        this.hudDue(p, active)
      )
        this.scenes.cancelAutomatic();
      return;
    }
    if (!ready || !decision.scene) {
      if (decision.scene === this.warmupChoice && phase === 'warmup' && decision.scene === active)
        this.warmupChanged = false;
      if (active === 'map_result') this.resultShown = true;
      return;
    }
    const target = decision.scene;
    this.inFlight = target;
    const generation = this.generation;
    const requestScope = sceneRequestScope(p);
    const valid = () => {
      const current = this.projections.getCurrent().program;
      if (
        !this.production() ||
        !this.scenes.obsWritesAllowed() ||
        this.generation !== generation ||
        sceneMatchScope(current) !== matchKey ||
        this.currentPhase(current) !== phase
      )
        return false;
      if (target === 'bp' && !this.isOutputLive()) return false;
      if (phase === 'gameplay') {
        const activeScene = this.scenes.get().active;
        if (sceneRequestScope(current) !== requestScope) return false;
        if (target !== 'gameplay' && this.hudDue(current, activeScene)) return false;
        if (decision.replayBp && !this.bpRecapFits(current, activeScene)) return false;
      }
      return true;
    };
    try {
      const result = await this.scenes.selectAutomatic(
        target,
        this.scenes.get().revision,
        valid,
        decision.replayBp,
      );
      if (!result.ok) {
        if (!result.cancelled) {
          this.nextAttemptAt = this.now() + (result.retryable === false ? 8_000 : 1_000);
          this.view = {
            ...this.view,
            mode: 'blocked',
            readiness: 'waiting',
            reason: result.message,
          };
        }
        return;
      }
      if (!valid()) return;
      if (target === 'bp') {
        this.firstBpPlayed = true;
        if (decision.replayBp) this.introStarted = true;
      }
      if (target === 'matchup') this.introStarted = true;
      if (target === 'map_result') this.resultShown = true;
      if (phase === 'warmup' && target === this.warmupChoice) this.warmupChanged = false;
      this.elapsed = 0;
      this.scene = target;
    } finally {
      this.inFlight = null;
    }
  }
}
