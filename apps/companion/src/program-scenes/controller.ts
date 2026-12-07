import { settledRegulationBreak } from './presentation.js';
import type { ProgramDirector } from './director.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PROGRAM_SCENES,
  programSceneIdSchema,
  programSceneStateSchema,
  programTransition,
  type ProgramSceneId,
} from '@mizar/protocol/program-scenes';
import type { ProjectionCoordinator } from '../projections/projection-coordinator.js';
import type { BpSession } from '../bp/controller.js';
import type { ObsProgramObservation } from '../obs/adapter.js';
import { ObsActionError } from '../obs/action-error.js';
import { ObsExitSafetyError, type ObsSceneSwitchOptions } from '../obs/reconcile.js';
import { ObsVideoError } from '../obs/video-transaction.js';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';

export class ProgramSceneController {
  private updatePending = false;
  private resourceActivationPending = false;
  private deferredResourceScene: ProgramSceneId | undefined;
  setResourceActivationPending(pending: boolean): void {
    this.resourceActivationPending = pending;
    if (!pending && this.deferredResourceScene !== undefined) {
      const target = this.deferredResourceScene;
      this.deferredResourceScene = undefined;
      this.forceScene(target);
    }
  }
  setUpdatePending(pending: boolean): void {
    this.updatePending = pending;
  }
  private director: ProgramDirector | undefined;
  private controlGeneration = 0;
  attachDirector(director: ProgramDirector): void {
    this.director = director;
  }
  resumeAutomatic(expectedRevision: string): boolean {
    if (this.updatePending || this.resourceActivationPending) return false;
    if (expectedRevision !== this.revision) return false;
    this.director?.resume();
    this.revision = randomUUID();
    return true;
  }
  cancelAutomatic(): void {
    this.automaticSwitch?.abort();
  }
  interruptAutomatic(): void {
    this.controlGeneration++;
    this.director?.interrupt();
    this.automaticSwitch?.abort();
  }
  holdAutomatic(): void {
    this.interruptAutomatic();
  }

  setManual(expectedRevision: string): boolean {
    if (this.updatePending || this.resourceActivationPending || expectedRevision !== this.revision)
      return false;
    this.interruptAutomatic();
    this.director?.hold();
    this.revision = randomUUID();
    return true;
  }

  programPhase() {
    return this.director?.get().phase ?? 'prematch';
  }

  automaticReassertNeeded(): boolean {
    return this.obsSceneUnknown;
  }

  controlValid(): () => boolean {
    const generation = this.controlGeneration;
    return () => generation === this.controlGeneration;
  }

  setWarmupScene(scene: 'waiting' | 'gameplay', expectedRevision: string) {
    if (expectedRevision === this.revision) this.interruptAutomatic();
    const current = this.controlValid();
    return this.enqueueSerial(async () => {
      const director = this.director;
      const valid = () =>
        !this.updatePending &&
        !this.resourceActivationPending &&
        expectedRevision === this.revision &&
        current();
      if (!director || !valid() || !(await director.setWarmupScene(scene, valid)))
        return { ok: false as const, message: '播出状态已变化，请核对后重试。' };
      this.revision = randomUUID();
      if (!this.obsWritesAllowed() || !director.canApplyWarmupScene()) return { ok: true as const };
      const result = await this.selectSerial(
        scene,
        this.revision,
        undefined,
        false,
        false,
        () => current() && director.canApplyWarmupScene(),
      );
      if (result.ok && current()) director.takeOver();
      return result.ok
        ? result
        : { ok: false as const, message: `已保存热身画面。${result.message}` };
    });
  }

  private active: ProgramSceneId = 'waiting';
  private bpCompact: 'off' | 'on' | 'unknown' = 'off';
  private bpFallbackReason: string | null = null;
  private compactPreparing = false;
  private bpCompactTarget: 'managed' | 'external' = 'managed';
  private revision = randomUUID();
  private introRevision: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private automaticSwitch: AbortController | undefined;
  private obsSceneUnknown = false;
  private obsReconciliation: Promise<void> | undefined;
  private nextObsReconciliation = 0;
  private preparing: { target: ProgramSceneId; revision: string } | undefined;

  private matchupStarted?: (revision: string, mapName: string | null) => void;

  onMatchupStarted(listener: (revision: string, mapName: string | null) => void): void {
    this.matchupStarted = listener;
  }

  constructor(
    private readonly projections: ProjectionCoordinator,
    private readonly bpSession: BpSession,
    private readonly switchObs?: (
      id: ProgramSceneId,
      options: ObsSceneSwitchOptions,
    ) => Promise<void>,
    private readonly switchObsForExit?: (options: ObsSceneSwitchOptions) => Promise<void>,
    private readonly switchBpCompact?: (visible: boolean, valid?: () => boolean) => Promise<void>,
    private readonly bpPresentationMode: () => 'full' | 'compact' = () => 'full',
    private readonly gameBackgroundReady: () => Promise<boolean> = () => Promise.resolve(false),
    readonly obsWritesAllowed: () => boolean = () => true,
  ) {}

  /** Only a scene Take within the managed collection counts as a temporary takeover. */
  obsProgramChanged(kind: ObsProgramObservation, scene?: ProgramSceneId | null): void {
    this.interruptAutomatic();
    this.revision = randomUUID();
    if (kind === 'disconnected' || kind === 'suspended') {
      this.obsSceneUnknown = true;
      return;
    }
    this.obsSceneUnknown = scene == null;
    if (scene && scene !== this.active) {
      if (this.active === 'bp') this.bpSession.finishSceneExit();
      this.active = scene;
    }
    if (kind === 'manual') this.director?.takeOver();
  }

  obsConfigurationChanged(): void {
    this.director?.clearRetryDelay();
  }

  reconcileObs(productionValid: () => boolean, now = performance.now()): Promise<void> {
    const needsCleanup = () => this.bpCompactTarget === 'managed' && this.bpCompact === 'unknown';
    if (
      this.obsReconciliation ||
      !needsCleanup() ||
      !this.obsWritesAllowed() ||
      !productionValid() ||
      now < this.nextObsReconciliation
    )
      return Promise.resolve();
    const current = this.controlValid();
    const valid = () => current() && productionValid() && this.obsWritesAllowed();
    const result = this.enqueueSerial(async () => {
      if (!valid() || !needsCleanup() || !this.switchBpCompact) return;
      try {
        await this.switchBpCompact(false, valid);
      } catch (error) {
        if (valid()) throw error;
      }
      if (!valid()) return;
      this.bpCompact = 'off';
      this.bpFallbackReason = null;
    });
    this.obsReconciliation = result.finally(() => {
      this.obsReconciliation = undefined;
      this.nextObsReconciliation = current() ? performance.now() + 5000 : 0;
    });
    return this.obsReconciliation;
  }

  automaticBlockedReason(id: ProgramSceneId): string | null {
    return this.blockedReason(id, true);
  }

  private blockedReason(id: ProgramSceneId, automatic = false): string | null {
    if (this.resourceActivationPending && id !== 'waiting')
      return '官方素材正在激活，请完成后再切换场景。';
    if (this.updatePending && id !== 'waiting')
      return 'Mizar 正在准备升级，请完成升级后再开始制作。';
    const { operator, program } = this.projections.getCurrent();
    const series = program.series;
    const fresh = operator.runtime.telemetryFreshness === 'fresh';
    const contextReady = operator.matchContext.freshness === 'fresh';
    const isRehearsal = operator.matchContext.origin === 'fixture';
    const bound = series?.bindingState === 'bound' || isRehearsal;
    const identitySafe = operator.identity.state !== 'mismatch';
    if (id === 'waiting') return null;
    if (id === 'gameplay')
      return !automatic || fresh || isRehearsal ? null : '比赛数据未就绪，当前播出场景保持不变。';
    if (id === 'bp') {
      return this.projections.getBpAssessment().readiness === 'ready' &&
        this.bpSession.get().projection !== null
        ? null
        : 'BP 数据尚未就绪，请先在 BP 制作中检查。';
    }
    if (!automatic && id === 'matchup' && program.match) return null;
    if (!contextReady) return '请先选择并保存比赛资料；资料过期时请刷新。';
    const completed = series?.maps.some((map) => map.status === 'completed' && map.finalScore);
    if (id === 'match_result')
      return !automatic || series?.status === 'completed' || isRehearsal
        ? null
        : '整场结果尚未确认。';
    if (id === 'map_result' || id === 'intermap') {
      if (!automatic && completed) return null;
      if (automatic) {
        if (id === 'intermap' && series?.status === 'completed' && !isRehearsal)
          return '整场比赛已结束。';
        if (
          !completed &&
          !isRehearsal &&
          !(id === 'intermap' && this.director?.hasObservedIntermap())
        )
          return '尚无已确认的单图结果。';
        return null;
      }
    }
    if (!identitySafe) return '当前游戏选手与所选比赛不一致，请切换比赛或核对名单。';
    if (!bound) return '当前游戏尚未对应到比赛地图，请在比赛资料中核对地图和双方名单。';
    if (id === 'matchup') return null;
    // Manual scene selection is presentation control, never result confirmation.
    // Missing snapshots render an explicit pending board; automatic cues keep their gates.
    if (!automatic) return null;
    if (id === 'halftime')
      return (fresh && settledRegulationBreak(program) !== null) || isRehearsal
        ? null
        : '尚无可信的半场阶段信息。';
    return null;
  }

  get() {
    const blocked = Object.fromEntries(
      PROGRAM_SCENES.flatMap((scene) => {
        const reason = this.blockedReason(scene.id);
        return reason === null ? [] : [[scene.id, reason]];
      }),
    );
    return programSceneStateSchema.parse({
      schemaVersion: 'mizar.program-scenes.v1',
      active: this.active,
      ...(this.obsSceneUnknown || !this.obsWritesAllowed()
        ? { observedActive: null }
        : { observedActive: this.active }),
      bpCompact: this.bpCompact,
      bpCompactTarget: this.bpCompactTarget,
      revision: this.revision,
      introRevision:
        this.preparing?.target === 'matchup' ? this.preparing.revision : this.introRevision,
      ...(this.preparing ? { preparing: this.preparing } : {}),
      ...(this.director
        ? {
            director: {
              ...this.director.get(),
              reason: this.bpFallbackReason ?? this.director.get().reason,
            },
          }
        : {}),
      available: PROGRAM_SCENES.filter((scene) => !(scene.id in blocked)).map((scene) => scene.id),
      blocked,
    });
  }

  forceScene(id: ProgramSceneId): void {
    this.holdAutomatic();
    if (this.resourceActivationPending) {
      this.deferredResourceScene = id;
      return;
    }
    if (this.bpCompact !== 'off' && id !== this.active) {
      this.bpSession.finishSceneExit();
      this.bpCompact = 'unknown';
      const cleanup = this.queue.then(async () => {
        try {
          if (this.bpCompactTarget === 'managed') {
            if (!this.obsWritesAllowed()) return;
            if (!this.switchBpCompact) throw new Error('OBS 状态待确认。');
            await this.switchBpCompact(false, this.obsWritesAllowed);
          }
          this.bpCompact = 'off';
        } catch {
          /* Keep the uncertain state until a confirmed close. */
        }
        this.revision = randomUUID();
      });
      this.queue = cleanup.catch(() => undefined);
    }
    if (id === 'matchup' && this.active !== id) this.introRevision = randomUUID();
    this.active = id;
    this.revision = randomUUID();
  }

  private enqueueSerial<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  select(id: ProgramSceneId, expectedRevision: string) {
    if (expectedRevision === this.revision) this.interruptAutomatic();
    const current = this.controlValid();
    return this.enqueueSerial(async () => {
      const result = await this.selectSerial(
        id,
        expectedRevision,
        undefined,
        false,
        false,
        current,
      );
      if (!result.ok || !current()) return result;
      this.director?.takeOver();
      return { ok: true as const, state: this.get() };
    });
  }

  compactDisconnected(preservePlayback = false): void {
    if (!this.compactPreparing && (this.bpCompactTarget !== 'managed' || this.bpCompact === 'off'))
      return;
    if (!preservePlayback || this.active !== 'bp') this.bpSession.finishSceneExit();
    this.bpCompact = 'unknown';
    this.bpFallbackReason = '紧凑 BP 状态待核对，请检查 OBS。';
    this.revision = randomUUID();
  }

  setCompact(
    visible: boolean,
    expectedRevision: string,
    target: 'managed' | 'external' = 'managed',
  ) {
    return this.enqueueSerial(async () => {
      if (expectedRevision !== this.revision)
        return { ok: false as const, message: '播出状态已变化，请核对后重试。' };
      const actualTarget = visible ? target : this.bpCompactTarget;
      if (visible && this.bpCompact !== 'off' && actualTarget !== this.bpCompactTarget)
        return { ok: false as const, message: '请先关闭当前底栏再切换输出。' };
      if (actualTarget === 'managed' && (!this.switchBpCompact || !this.obsWritesAllowed()))
        return { ok: false as const, message: 'OBS 未配置，无法确认底栏状态。' };
      if (
        visible &&
        (this.blockedReason('bp') !== null ||
          (actualTarget === 'managed' && this.active !== 'gameplay'))
      )
        return { ok: false as const, message: '请先准备完整 BP；比赛输出需要切到比赛画面。' };
      const bp = this.bpSession.get();
      if (visible && this.bpCompact !== 'on' && bp.state !== 'hidden')
        return { ok: false as const, message: 'BP 正在其他画面播放，请先关闭。' };
      try {
        this.compactPreparing = actualTarget === 'managed';
        if (actualTarget === 'managed') await this.switchBpCompact!(visible);
        if (
          expectedRevision !== this.revision ||
          (visible && actualTarget === 'managed' && this.active !== 'gameplay')
        ) {
          if (visible && actualTarget === 'managed') await this.switchBpCompact!(false);
          throw new Error('播出状态已变化，请核对后重试。');
        }
        if (
          visible &&
          bp.state === 'hidden' &&
          this.bpSession.command('play', bp.revision) === null
        ) {
          if (actualTarget === 'managed') await this.switchBpCompact!(false);
          throw new Error('BP 状态已变化，请重试。');
        }
        if (!visible && this.bpCompact !== 'off') this.bpSession.finishSceneExit();
        this.bpCompact = visible ? 'on' : 'off';
        if (visible) this.bpCompactTarget = actualTarget;
        this.revision = randomUUID();
        return { ok: true as const, state: this.get() };
      } catch (error) {
        if (visible) this.bpSession.finishSceneExit();
        this.bpCompact = actualTarget === 'managed' ? 'unknown' : 'off';
        this.revision = randomUUID();
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : '状态待确认。',
        };
      } finally {
        this.compactPreparing = false;
      }
    });
  }

  /** Exit has its own OBS safety proof; manual Takes still always verify OBS. */
  selectWaitingForExit(expectedRevision: string, current?: () => boolean) {
    if (!current) {
      this.holdAutomatic();
      current = this.controlValid();
    }
    return this.enqueueSerial(() =>
      this.selectSerial('waiting', expectedRevision, undefined, false, true, current),
    );
  }

  selectAutomatic(
    id: ProgramSceneId,
    expectedRevision: string,
    valid: () => boolean,
    replayBp = false,
  ) {
    const current = this.controlValid();
    return this.enqueueSerial(() =>
      this.selectSerial(id, expectedRevision, valid, replayBp, false, current),
    );
  }

  private async selectSerial(
    id: ProgramSceneId,
    expectedRevision: string,
    automaticValid?: () => boolean,
    replayBp = false,
    exiting = false,
    current: () => boolean = this.controlValid(),
  ) {
    const switchObs =
      exiting && this.switchObsForExit
        ? async (target: ProgramSceneId, options: ObsSceneSwitchOptions) =>
            target === 'waiting'
              ? this.switchObsForExit!(options)
              : this.switchObs?.(target, options)
        : this.switchObs;
    const valid = () => current() && (automaticValid?.() ?? true);
    if (!exiting && !this.obsWritesAllowed())
      return {
        ok: false as const,
        cancelled: automaticValid !== undefined,
        message: '请先在 OBS 切回「Mizar 制播」。',
      };
    if (!valid())
      return {
        ok: false as const,
        cancelled: automaticValid !== undefined,
        message: '自动编排请求已失效，保持当前场景。',
      };
    if (expectedRevision !== this.revision)
      return {
        ok: false as const,
        cancelled: automaticValid !== undefined,
        message: '播出场景已变化，请核对后重试。',
      };
    const reason = this.blockedReason(id, automaticValid !== undefined);
    if (reason !== null) return { ok: false as const, retryable: false as const, message: reason };
    if (this.active === id && (!automaticValid || this.automaticReassertNeeded() || replayBp)) {
      // A manual Take also restores OBS after an external scene change or reconnect.
      // Preserve presentation identity (including BP / matchup) on the same scene.
      const restoreCurrent = async () => {
        if (!current()) return;
        const target = this.active;
        const revision = this.revision;
        if (target !== id)
          await switchObs?.(target, {
            transition: programTransition(id, target, true),
            valid: () => current() && this.active === target && this.revision === revision,
          }).catch(() => undefined);
      };
      let restartedBp = false;
      try {
        let physical: ProgramSceneId = id;
        if (id === 'bp') {
          if (!switchObs) throw new Error('OBS 场景状态未确认。');
          // Observation loss ends the old presentation. Reconcile the old owner
          // before starting a fresh session; an uncertain close cannot be success.
          if (this.bpCompact === 'unknown') {
            if (!this.switchBpCompact) throw new Error('紧凑 BP 状态待确认。');
            await this.switchBpCompact(false, valid);
            this.bpCompact = 'off';
          }
          const wantsCompact = this.bpPresentationMode() === 'compact';
          const ready =
            wantsCompact &&
            !!switchObs &&
            !!this.switchBpCompact &&
            (await this.gameBackgroundReady());
          if (!ready && this.bpCompact === 'on') {
            if (!this.switchBpCompact) throw new Error('紧凑 BP 状态待确认。');
            await this.switchBpCompact(false, valid);
            this.bpCompact = 'off';
          }
          const bp = this.bpSession.get();
          if (!bp.projection) throw new Error('BP 资料待确认。');
          if (bp.state === 'hidden') restartedBp = true;
          else if (bp.state === 'hiding') {
            throw new Error('BP 正在关闭，请稍后重试。');
          }
          if (ready) physical = 'gameplay';
          this.bpFallbackReason =
            wantsCompact && !ready ? '游戏画面未就绪，本次使用全屏 BP。' : null;
        }
        const switchOptions: ObsSceneSwitchOptions = {
          transition: programTransition(id, id, true),
          valid: () =>
            valid() && expectedRevision === this.revision && this.blockedReason(id) === null,
        };
        if (physical === 'gameplay' && id === 'bp') {
          this.compactPreparing = true;
          try {
            await switchObs?.(physical, switchOptions);
            this.bpCompact = 'unknown';
            await this.switchBpCompact!(true, switchOptions.valid);
            if (!switchOptions.valid?.()) throw new Error('OBS 状态已变化。');
            this.bpCompact = 'on';
            this.bpCompactTarget = 'managed';
          } catch (error) {
            if (!switchOptions.valid?.()) throw error;
            this.bpFallbackReason = '游戏画面或底栏未确认，本次使用全屏 BP。';
            await switchObs?.('bp', switchOptions);
          } finally {
            this.compactPreparing = false;
          }
        } else await switchObs?.(physical, switchOptions);
        if (!valid() || expectedRevision !== this.revision || this.blockedReason(id) !== null) {
          if (restartedBp) this.bpSession.finishSceneExit();
          await restoreCurrent();
          return {
            ok: false as const,
            cancelled: automaticValid !== undefined && !valid(),
            message: '播出状态已变化，请核对后重试。',
          };
        }
        if (id === 'bp') {
          if (replayBp) this.bpSession.replay();
          else if (restartedBp) this.bpSession.command('play', this.bpSession.get().revision);
        }
        this.obsSceneUnknown = false;
        this.revision = randomUUID();
      } catch (error) {
        if (restartedBp) this.bpSession.finishSceneExit();
        await restoreCurrent();
        return {
          ok: false as const,
          cancelled: automaticValid !== undefined && !valid(),
          message:
            error instanceof ObsExitSafetyError
              ? error.message
              : 'OBS 场景恢复未完成，请检查连接后重试。',
        };
      }
    }
    if (this.active !== id && this.bpCompact !== 'off') {
      try {
        if (this.bpCompactTarget === 'managed') {
          if (!this.switchBpCompact) throw new Error('OBS 状态待确认。');
          await this.switchBpCompact(false, valid);
        }
        this.bpCompact = 'off';
        this.bpSession.finishSceneExit();
      } catch {
        this.bpCompact = 'unknown';
        if (id !== 'gameplay') {
          this.revision = randomUUID();
          return { ok: false as const, message: '紧凑 BP 关闭未确认，请检查 OBS 后重试。' };
        }
        this.bpSession.finishSceneExit();
      }
    }
    if (this.active !== id) {
      const abort = new AbortController();
      if (automaticValid) this.automaticSwitch = abort;
      const previous = this.active;
      const nextRevision = randomUUID();
      const rollback = async () => {
        if (!current()) {
          if (this.bpCompact !== 'off' || this.compactPreparing) this.bpCompact = 'unknown';
          return;
        }
        if (this.bpCompact === 'on') {
          try {
            await this.switchBpCompact?.(false, current);
            this.bpCompact = 'off';
          } catch {
            this.bpCompact = 'unknown';
          }
        }
        // A Cut is not delayed by the obsolete automatic transition or its signal.
        await switchObs?.(this.active, {
          transition: programTransition(id, this.active, true),
          valid: current,
        }).catch(() => undefined);
      };
      try {
        // Inspect the game before starting the shared reveal clock. A slow OBS
        // screenshot must not consume steps while the operator is still waiting.
        const wantsCompact = id === 'bp' && this.bpPresentationMode() === 'compact';
        const compactReady =
          wantsCompact &&
          !!switchObs &&
          !!this.switchBpCompact &&
          (await this.gameBackgroundReady());
        if (id === 'bp' && !this.bpSession.get().projection)
          return { ok: false as const, retryable: false as const, message: 'BP 资料待确认。' };
        const p = this.projections.getCurrent().program;
        const urgent =
          id === 'gameplay' &&
          (p.round?.phase === 'live' ||
            (p.clock?.phase === 'freezetime' && (p.clock.endsInSeconds ?? 0) <= 5));
        this.preparing = { target: id, revision: nextRevision };
        const options: ObsSceneSwitchOptions = {
          transition: programTransition(previous, id, !automaticValid || urgent),
          signal: abort.signal,
          valid: () =>
            valid() &&
            expectedRevision === this.revision &&
            this.blockedReason(id, automaticValid !== undefined) === null,
          ...(id === 'matchup' && this.matchupStarted
            ? {
                onStarted: () => {
                  if (this.preparing?.revision === nextRevision && options.valid?.()) {
                    this.matchupStarted?.(
                      nextRevision,
                      this.projections.getCurrent().program.map.name,
                    );
                  }
                },
              }
            : {}),
        };
        let compactTaken = false;
        this.bpFallbackReason = null;
        if (wantsCompact) {
          if (!compactReady || !switchObs || !this.switchBpCompact) {
            this.bpFallbackReason = '游戏画面未就绪，本次使用全屏 BP。';
          } else {
            try {
              await switchObs('gameplay', options);
              this.compactPreparing = true;
              await this.switchBpCompact(true, options.valid);
              this.bpCompact = 'on';
              this.bpCompactTarget = 'managed';
              compactTaken = true;
            } catch (error) {
              if (!current()) throw error;
              try {
                await this.switchBpCompact(false, current);
                this.bpCompact = 'off';
              } catch {
                this.bpCompact = 'unknown';
              }
              this.bpFallbackReason = '游戏画面或底栏未确认，本次使用全屏 BP。';
            } finally {
              this.compactPreparing = false;
            }
          }
        }
        if (!compactTaken) await switchObs?.(id, options);
        const stillBlocked = this.blockedReason(id, automaticValid !== undefined);
        if (
          stillBlocked !== null ||
          !valid() ||
          abort.signal.aborted ||
          expectedRevision !== this.revision
        ) {
          await rollback();
          return {
            ok: false as const,
            cancelled: abort.signal.aborted || !valid() || expectedRevision !== this.revision,
            retryable: false as const,
            message: stillBlocked ?? '自动编排请求已失效，保持当前场景。',
          };
        }
        if (id === 'bp') {
          if (replayBp) this.bpSession.replay();
          else if (this.bpSession.get().state === 'hidden')
            this.bpSession.command('play', this.bpSession.get().revision);
        }
        if (previous === 'bp') this.bpSession.finishSceneExit();
        if (id !== 'bp') this.bpFallbackReason = null;
        this.active = id;
        this.obsSceneUnknown = false;
        this.revision = nextRevision;
        if (id === 'matchup') this.introRevision = nextRevision;
      } catch (error) {
        await rollback();
        const structural =
          error instanceof ObsExitSafetyError ||
          error instanceof ObsVideoError ||
          error instanceof ObsActionError;
        return {
          ok: false as const,
          cancelled: abort.signal.aborted || !valid() || expectedRevision !== this.revision,
          retryable: !structural,
          message:
            error instanceof ObsExitSafetyError || error instanceof ObsVideoError
              ? error.message
              : 'OBS 场景切换未完成，当前播出场景保持不变。',
        };
      } finally {
        this.preparing = undefined;
        if (this.automaticSwitch === abort) this.automaticSwitch = undefined;
      }
    }
    return { ok: true as const, state: this.get() };
  }
}

export function registerProgramSceneRoutes(
  app: FastifyInstance,
  options: {
    readonly originPolicy: LocalWebOriginPolicy;
    readonly controller: ProgramSceneController;
    readonly canControl?: () => boolean;
    readonly productionActive?: () => boolean;
  },
) {
  app.get('/local/v1/program-scenes', (_request, reply) =>
    reply.header('cache-control', 'no-store').send({
      ...options.controller.get(),
      productionActive: options.productionActive?.() ?? false,
    }),
  );
  app.post('/operator/program-director', { bodyLimit: 1024 }, async (request, reply) => {
    if (
      options.originPolicy.mode !== 'loopback' ||
      !checkLocalWebOrigin(options.originPolicy, request.headers.origin).allowed
    )
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    if (options.canControl?.() === false)
      return reply.code(409).send({ message: '制作正在收尾，请等待结果。' });
    const body = request.body as Record<string, unknown> | null;
    if (typeof body?.expectedRevision !== 'string')
      return reply.code(400).send({ error: 'invalid_director_command' });
    let changed: boolean;
    if (body.action === 'warmup' && (body.scene === 'waiting' || body.scene === 'gameplay')) {
      try {
        const result = await options.controller.setWarmupScene(body.scene, body.expectedRevision);
        if (!result.ok) return reply.code(409).send({ message: result.message });
        changed = true;
      } catch (err) {
        request.log.warn({ err }, 'Saving warmup scene preference failed');
        return reply.code(503).send({ message: '热身画面未保存，请检查设置文件后重试。' });
      }
    } else if (body.action === 'manual') {
      changed = options.controller.setManual(body.expectedRevision);
    } else if (body.action === 'resume') {
      changed = options.controller.resumeAutomatic(body.expectedRevision);
    } else return reply.code(400).send({ error: 'invalid_director_command' });
    return changed
      ? options.controller.get()
      : reply.code(409).send({ message: '播出状态已变化，请核对后重试。' });
  });
  app.post('/operator/bp-compact', { bodyLimit: 1024 }, async (request, reply) => {
    if (
      options.originPolicy.mode !== 'loopback' ||
      !checkLocalWebOrigin(options.originPolicy, request.headers.origin).allowed
    )
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    if (options.canControl?.() === false)
      return reply.code(409).send({ message: '制作正在收尾，请等待结果。' });
    const body = request.body as Record<string, unknown> | null;
    if (typeof body?.visible !== 'boolean' || typeof body.expectedRevision !== 'string')
      return reply.code(400).send({ error: 'invalid_bp_compact_command' });
    if (body.target !== undefined && body.target !== 'managed' && body.target !== 'external')
      return reply.code(400).send({ error: 'invalid_bp_compact_target' });
    const result = await options.controller.setCompact(
      body.visible,
      body.expectedRevision,
      body.target,
    );
    return result.ok ? result.state : reply.code(409).send({ message: result.message });
  });
  app.post('/operator/program-scene', { bodyLimit: 2048 }, async (request, reply) => {
    if (
      options.originPolicy.mode !== 'loopback' ||
      !checkLocalWebOrigin(options.originPolicy, request.headers.origin).allowed
    )
      return reply.code(403).send({ error: 'operator_origin_forbidden' });
    if (options.canControl?.() === false)
      return reply.code(409).send({ message: '制作正在收尾，请等待结果。' });
    const body = request.body as Record<string, unknown> | null;
    const scene = programSceneIdSchema.safeParse(body?.sceneId);
    if (!scene.success || typeof body?.expectedRevision !== 'string')
      return reply.code(400).send({ error: 'invalid_program_scene_command' });
    const result = await options.controller.select(scene.data, body.expectedRevision);
    return result.ok
      ? result.state
      : reply.code(409).send({ error: 'program_scene_unavailable', message: result.message });
  });
}
