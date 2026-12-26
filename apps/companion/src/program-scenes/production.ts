import type { ProductionExitEvidence } from '@mizar/protocol/program-scenes';
import {
  cancellationResponseSchema,
  lifecycleErrors,
  productionViewSchema,
} from '../match-context/lifecycle-contract.js';
import { diagnosticValue } from '../infrastructure/logging/session-journal.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ProgramSceneController } from './controller.js';
import { checkLocalWebOrigin, type LocalWebOriginPolicy } from '../local-web/origin-policy.js';

import type { ObsAdapter } from '../obs/adapter.js';
import {
  finishOutputIntentSchema,
  stopSelectedOutputs,
  type FinishOutputIntent,
  type NativeExitResult,
} from './workspace-exit.js';
import type { CameraDirector } from '../orchestration/director.js';
import type { ObserverSettingsStore } from '../telemetry/observer-settings.js';
import type { DemoTestController } from '../demo-test/controller.js';
import type { MatchContextBinding } from '../match-context/index.js';
import { statsTarget, type RivalHubConnection } from '../match-context/rivalhub-connection.js';

export type ProductionDependencies = {
  scenes: Pick<
    ProgramSceneController,
    | 'holdAutomatic'
    | 'selectWaitingForExit'
    | 'controlValid'
    | 'get'
    | 'setResourceActivationPending'
  > &
    Partial<Pick<ProgramSceneController, 'resumeAutomatic'>>;
  obs?:
    | (Pick<
        ObsAdapter,
        | 'settleAutomatic'
        | 'restoreVideo'
        | 'restoreProgram'
        | 'pauseAutomatic'
        | 'resumeAutomatic'
        | 'startRecovery'
      > &
        Partial<Pick<ObsAdapter, 'clearOutputOwnership' | 'outputStatus' | 'outputCommand'>>)
    | undefined;
  camera: () => Pick<CameraDirector, 'beginProduction' | 'finishProduction'> | undefined;
  demo: () => Pick<DemoTestController, 'openFormalBoundary' | 'finish'> | undefined;
  observer: Pick<ObserverSettingsStore, 'endProduction'>;
  source?:
    | (Pick<RivalHubConnection, 'release' | 'clearStats'> & {
        stats: (
          target: Parameters<RivalHubConnection['stats']>[0],
        ) => ReturnType<RivalHubConnection['stats']> | undefined;
      })
    | undefined;
  binding: () => MatchContextBinding | undefined;
  waitForBroadcast: () => Promise<void>;
  obsExit: {
    previousUnconfirmed: boolean;
    record: (
      state: 'pending' | 'confirmed' | 'unconfirmed',
      valid?: () => boolean,
    ) => Promise<void>;
    wait: () => Promise<void>;
  };
  onModeChange?: (mode: 'preparation' | 'live' | 'hidden') => void;
  onResourceActivationAvailable?: () => void;
  warn: (details: object, message: string) => void;
  error: (details: object, message: string) => void;
};

type ProductionAction =
  'enter' | 'hide' | 'finish' | 'shutdown' | 'begin-exit' | 'cancel-exit' | 'invalid';
type ProductionCommand = {
  action: ProductionAction;
  expectedRevision: string | null;
  preparationId: string | null;
};

/** Owns presentation lifecycle, exclusion and exit recovery. */
export function createProduction(options: ProductionDependencies) {
  let statsActive = false;
  let mode: 'preparation' | 'live' | 'hidden' = 'preparation';
  let revision = randomUUID();
  let busy = false;
  let shuttingDown = false;
  let workspaceExitPending = false;
  let exitIntentGeneration = 0;
  let updatePending = false;
  let mulnxSelectionPending = false;
  let trialPending = false;
  let preparationGeneration = 0;
  // Scope cancellation to this Companion, not a global set shared by isolated
  // builds and tests. In-flight operations keep their revision fence.
  const cancelledPreparations = new Set<string>();
  const isPreparationCancelled = (id: string) => cancelledPreparations.has(id);
  let sessionGeneration = 0;
  let sessionId = randomUUID();
  let lastEnteredId: string | null = null;
  let lastFinish: { requestedRevision: string; committedRevision: string } | undefined;
  let obsExitState: ProductionExitEvidence['obsExitState'] = options.obsExit.previousUnconfirmed
    ? 'unconfirmed'
    : 'idle';
  let obsExitGeneration = 0;
  let exitFrozen = false;
  let obsExitStatusWrite: Promise<void> | undefined;
  let obsExitTask:
    | {
        generation: number;
        valid: () => boolean;
        sceneRequired: boolean;
        promise: Promise<void> | undefined;
        completed: boolean;
      }
    | undefined;
  function releaseSource() {
    return options.source
      ?.release()
      .catch((error: unknown) =>
        options.warn({ stage: 'production_release', err: error }, 'Source release unconfirmed'),
      );
  }

  async function selectObsWaitingForExit(valid: () => boolean) {
    const result = await options.scenes.selectWaitingForExit(options.scenes.get().revision, valid);
    if (!result.ok) throw new Error(result.message);
  }
  async function restoreObsExitSettings(valid: () => boolean, videoRestored?: () => void) {
    if (!valid()) throw new Error('OBS 播出状态已变化。');
    await options.obs?.restoreVideo(undefined, valid);
    videoRestored?.();
    await options.obs?.restoreProgram(valid);
    if (!valid()) throw new Error('OBS 播出状态已变化。');
  }
  function scheduleObsExit(controlValid: () => boolean, sceneRequired: boolean) {
    let task = obsExitTask;
    if (!task) {
      const generation = ++obsExitGeneration;
      task = {
        generation,
        valid: () => generation === obsExitGeneration && controlValid(),
        sceneRequired,
        promise: undefined,
        completed: false,
      };
      obsExitTask = task;
    }
    if (task.promise || task.completed) return;
    const { generation, valid } = task;
    sceneRequired = task.sceneRequired;
    if (sceneRequired) obsExitState = 'pending';
    const current = task;
    task.promise = (async () => {
      if (!valid()) throw new Error('OBS 播出状态已变化。');
      await options.obs?.settleAutomatic();
      if (!valid()) throw new Error('OBS 播出状态已变化。');
      if (sceneRequired) await selectObsWaitingForExit(valid);
      await restoreObsExitSettings(valid);
    })()
      .then(
        async () => {
          if (valid()) {
            try {
              if (sceneRequired) await options.obsExit.record('confirmed', valid);
              if (valid()) {
                current.completed = true;
                if (sceneRequired) obsExitState = 'confirmed';
              }
            } catch (error) {
              if (valid()) obsExitState = 'unconfirmed';
              options.warn({ err: error }, 'OBS exit status not saved');
            }
          }
        },
        async (error: unknown) => {
          if (generation === obsExitGeneration) {
            obsExitState = 'unconfirmed';
            if (sceneRequired)
              await options.obsExit
                .record('unconfirmed', () => generation === obsExitGeneration)
                .catch((error: unknown) =>
                  options.warn({ err: error }, 'OBS exit status not saved'),
                );
          }
          options.warn(
            { stage: 'production_safe_scene', err: error },
            'OBS exit state unconfirmed',
          );
        },
      )
      .finally(() => {
        current.promise = undefined;
        options.onResourceActivationAvailable?.();
      });
  }
  function invalidateObsExit() {
    const task = obsExitTask;
    if (
      !task ||
      task.completed ||
      task.valid() ||
      !task.sceneRequired ||
      obsExitState === 'unconfirmed'
    )
      return;
    obsExitState = 'unconfirmed';
    const pending = Promise.resolve(
      options.obsExit.record('unconfirmed', () => task.generation === obsExitGeneration),
    ).catch((error: unknown) => options.warn({ err: error }, 'OBS exit status not saved'));
    obsExitStatusWrite = pending;
  }
  const view = () => {
    invalidateObsExit();
    const current = {
      mode,
      revision,
      sessionId,
      obsExitState,
      canEnter: !trialPending && !workspaceExitPending && !shuttingDown && !updatePending,
    };
    productionViewSchema.parse(current);
    return current;
  };
  async function change(
    body: ProductionCommand,
    onShutdownCommit?: (cancel: () => Promise<unknown>) => void,
  ) {
    const obsOnlyRetry =
      body?.action === 'finish' && mode === 'preparation' && obsExitState === 'unconfirmed';
    const entryId = body.preparationId;
    if (entryId && isPreparationCancelled(entryId))
      return {
        ok: false as const,
        failure: 'preparationCancelled' as const,
        message: '准备已取消。',
      };
    // A lost response must not turn an already committed entry into a new entry.
    if (body?.action === 'enter' && entryId && lastEnteredId === entryId && mode !== 'preparation')
      return { ok: true as const, value: view() };
    if (body?.action === 'enter' && mode === 'preparation' && options.waitForBroadcast) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          options.waitForBroadcast(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('broadcast_sync_timeout')), 2500);
          }),
        ]);
      } catch (error) {
        options.warn(
          { stage: 'broadcast_owner_sync', err: error },
          '播出配置同步尚未完成，已允许先进入工作台',
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (entryId && isPreparationCancelled(entryId))
      return {
        ok: false as const,
        failure: 'preparationCancelled' as const,
        message: '准备已取消。',
      };
    if (
      body?.expectedRevision === revision &&
      !exitFrozen &&
      !obsOnlyRetry &&
      ['finish', 'shutdown', 'begin-exit'].includes(String(body.action))
    ) {
      exitFrozen = true;
      preparationGeneration++;
      sessionGeneration++;
      options.scenes.holdAutomatic();
      options.obs?.pauseAutomatic();
      options.camera()?.finishProduction();
      options.observer.endProduction();
    }
    if (body?.expectedRevision === revision && body.action === 'begin-exit') {
      exitIntentGeneration++;
      shuttingDown = true;
      void releaseSource();
      return { ok: true as const, value: view() };
    }
    if (body?.expectedRevision === revision && body.action === 'cancel-exit') {
      exitIntentGeneration++;
      shuttingDown = false;
      return { ok: true as const, value: view() };
    }
    if (
      busy ||
      (trialPending && !['finish', 'shutdown'].includes(String(body?.action))) ||
      (updatePending && body?.action !== 'shutdown') ||
      (shuttingDown && !['shutdown', 'finish'].includes(String(body?.action))) ||
      body?.expectedRevision !== revision
    )
      return {
        ok: false as const,
        failure: 'productionConflict' as const,
        message: '制作状态已变化，请刷新后重试。',
      };
    if (!['enter', 'hide', 'finish', 'shutdown'].includes(String(body?.action)))
      return {
        ok: false as const,
        failure: 'productionActionInvalid' as const,
        message: '制作操作无法识别。',
      };
    // Ordinary return is window presentation only, not a new production session.
    if (body.action === 'enter' && mode !== 'preparation') {
      mode = 'live';
      return { ok: true as const, value: view() };
    }
    busy = true;
    const shutdown = body?.action === 'shutdown';
    const shutdownIntent = shutdown ? ++exitIntentGeneration : null;
    if (shutdown) shuttingDown = true;
    let committed = false;
    const entering = body?.action === 'enter' && mode === 'preparation';
    let stage = 'production_context';
    const operationId = randomUUID();
    const controlValid = options.scenes.controlValid();
    try {
      if (body?.action === 'enter') {
        options.demo()?.openFormalBoundary();
        options.scenes.holdAutomatic();
        obsExitGeneration++;
        obsExitTask = undefined;
        exitFrozen = false;
        if (mode === 'preparation') {
          options.obs?.clearOutputOwnership?.();
          sessionId = randomUUID();
          options.obs?.resumeAutomatic();
          options.camera()?.beginProduction();
          statsActive = true;
          const binding = options.binding();
          if (
            binding?.origin === 'online' ||
            (binding?.origin === 'cache' && binding.cachedFrom === 'online')
          )
            void options.source?.stats(statsTarget(binding.context));
        }
        mode = 'live';
        options.onModeChange?.('live');
        if (entering) lastEnteredId = entryId;
      } else if (body?.action === 'hide') {
        if (mode === 'live') mode = 'hidden';
      } else {
        const release = obsOnlyRetry ? undefined : releaseSource();
        if (!trialPending && options.source) {
          if (obsExitTask && !obsExitTask.completed && !obsExitTask.valid()) {
            if (body?.action === 'finish') {
              const required = obsExitTask.sceneRequired;
              obsExitGeneration++;
              obsExitTask = undefined;
              if (required) obsExitState = 'unconfirmed';
            } else if (obsExitTask.sceneRequired) {
              invalidateObsExit();
            }
          }
          if (
            body?.action === 'finish' &&
            obsExitState === 'unconfirmed' &&
            obsExitTask?.completed &&
            !obsExitTask.sceneRequired
          ) {
            obsExitTask = undefined;
          }
          const sceneRequired =
            obsExitTask?.sceneRequired ??
            (mode !== 'preparation' ||
              (body?.action === 'finish' && obsExitState === 'unconfirmed'));
          if (sceneRequired && !obsExitTask?.promise && !obsExitTask?.completed) {
            const pendingSession = sessionId;
            try {
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                await Promise.race([
                  options.obsExit.record('pending', () => sessionId === pendingSession),
                  new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('OBS exit status timeout')), 2000);
                  }),
                ]);
              } finally {
                if (timer) clearTimeout(timer);
              }
            } catch (error) {
              options.warn({ err: error }, 'OBS exit status not saved');
            }
          }
          scheduleObsExit(controlValid, sceneRequired);
          options.obs?.clearOutputOwnership?.();
          mode = 'preparation';
          options.onModeChange?.('preparation');
          if (!obsOnlyRetry) {
            statsActive = false;
            options.source?.clearStats();
          }
        } else {
          // Local cleanup must continue if an OBS operation cannot be confirmed.
          // Shutdown keeps its synchronous contract because the service is about to stop.
          let safeScene = true;
          const sceneRequired = mode !== 'preparation';
          try {
            await options.obs?.settleAutomatic();
            if (!controlValid()) throw new Error('OBS 播出状态已变化。');
            if (trialPending) {
              stage = 'production_safe_scene';
              if ((await options.demo()?.finish()) === false) {
                if (shutdown) throw new Error('demo_waiting_scene_unconfirmed');
                safeScene = false;
              }
            }
            if (mode !== 'preparation') {
              stage = 'production_safe_scene';
              await selectObsWaitingForExit(controlValid);
            }
          } catch (error) {
            if (shutdown || trialPending) throw error;
            safeScene = false;
            options.warn({ stage, err: error }, 'OBS exit state unconfirmed');
          }
          obsExitState = safeScene ? (sceneRequired ? 'confirmed' : 'idle') : 'unconfirmed';
          if (safeScene) {
            stage = 'production_video_restore';
            try {
              await restoreObsExitSettings(controlValid, () => {
                stage = 'production_program_restore';
              });
            } catch (error) {
              obsExitState = 'unconfirmed';
              options.warn(
                {
                  event: 'production',
                  stage,
                  diagnostic: { operationId, error: diagnosticValue(error) },
                },
                'OBS restoration deferred',
              );
            }
          }
          options.obs?.clearOutputOwnership?.();
          mode = 'preparation';
          options.onModeChange?.('preparation');
          statsActive = false;
          options.source?.clearStats();
        }
        if (shutdown) await release;
      }
      committed = true;
      // Hiding the workspace while preparing changes no production state and
      // must not invalidate the preparation owner's in-flight operations.
      if (body?.action !== 'hide') revision = randomUUID();
      if (body.action === 'finish')
        lastFinish = { requestedRevision: body.expectedRevision, committedRevision: revision };
      if (entering) {
        sessionGeneration++;
        options.obs?.startRecovery(production.sessionValid());
        // A new production starts automatic; returning from hidden mode above
        // preserves an operator's existing manual hold.
        options.scenes.resumeAutomatic?.(options.scenes.get().revision);
      }
      if (shutdownIntent !== null && onShutdownCommit) {
        const completedRevision = revision;
        onShutdownCommit(() => {
          if (busy || revision !== completedRevision || exitIntentGeneration !== shutdownIntent)
            return Promise.resolve();
          return dispatchChange({
            action: 'cancel-exit',
            expectedRevision: completedRevision,
            preparationId: null,
          });
        });
      }
      return { ok: true as const, value: view() };
    } catch (error) {
      options.error(
        {
          event: 'production',
          stage,
          result: 'failure',
          action: body?.action,
          diagnostic: { operationId, error: diagnosticValue(error) },
        },
        'Production operation failed',
      );
      const message =
        error instanceof Error && error.message === 'camera_settings_saving'
          ? '运镜设置正在保存，请稍后重试。'
          : stage === 'production_release'
            ? '网站同步收尾未确认，请查看诊断并重试。'
            : stage === 'production_safe_scene'
              ? '切换等待画面失败，制作尚未结束。请查看诊断，处理记录的问题后再结束制作。'
              : '比赛状态读取失败，当前状态和具体原因未确认。请复制诊断信息后排查。';
      const failure =
        error instanceof Error && error.message === 'camera_settings_saving'
          ? ('cameraSettingsBusy' as const)
          : stage === 'production_release'
            ? ('releaseUnconfirmed' as const)
            : stage === 'production_safe_scene'
              ? ('safeSceneUnconfirmed' as const)
              : ('productionFailure' as const);
      return { ok: false as const, failure, message };
    } finally {
      if (shutdown && !committed && shutdownIntent === exitIntentGeneration) shuttingDown = false;
      busy = false;
      options.onResourceActivationAvailable?.();
    }
  }
  let activeExitChange:
    | { action: 'finish' | 'shutdown'; result: Promise<Awaited<ReturnType<typeof change>>> }
    | undefined;
  async function dispatchChange(
    body: Parameters<typeof change>[0],
    onShutdownCommit?: Parameters<typeof change>[1],
  ) {
    if (body.action !== 'finish' && body.action !== 'shutdown')
      return change(body, onShutdownCommit);
    if (
      body.action === 'finish' &&
      mode === 'preparation' &&
      lastFinish?.requestedRevision === body.expectedRevision &&
      lastFinish.committedRevision === revision
    )
      return { ok: true as const, value: view() };
    if (activeExitChange) {
      if (body?.expectedRevision !== revision) return change(body, onShutdownCommit);
      const originalSession = sessionId;
      const active = activeExitChange;
      const prior = await active.result;
      if (!prior.ok) return prior;
      if (sessionId !== originalSession)
        return {
          ok: false as const,
          failure: 'productionConflict' as const,
          message: '制作状态已变化，请刷新后重试。',
        };
      if (active.action === 'finish' && body.action === 'finish') return prior;
      return dispatchChange({ ...body, expectedRevision: revision }, onShutdownCommit);
    }
    const pending = { action: body.action, result: change(body, onShutdownCommit) };
    activeExitChange = pending;
    try {
      return await pending.result;
    } finally {
      if (activeExitChange === pending) activeExitChange = undefined;
    }
  }
  async function finishWorkspace(
    expectedRevision: string,
    outputIntent?: FinishOutputIntent,
    native?: () => Promise<NativeExitResult>,
  ) {
    const fail = (message: string) => ({ ok: false as const, message });
    if (
      workspaceExitPending ||
      activeExitChange ||
      shuttingDown ||
      busy ||
      updatePending ||
      expectedRevision !== revision ||
      (outputIntent && outputIntent.expectedRevision !== expectedRevision)
    )
      return fail('制作状态已变化，请刷新后重试。');
    workspaceExitPending = true;
    // Reserve before the first OBS query. New output starts/preparation/broadcast applies
    // cannot cross this decision; the pre-existing OBS output may still be externally changed.
    const generation = sessionGeneration;
    const valid = () =>
      generation === sessionGeneration && revision === expectedRevision && !busy && !shuttingDown;
    let frozen = false;
    try {
      if (outputIntent) {
        const adapter = options.obs;
        await stopSelectedOutputs(
          adapter?.outputStatus && adapter.outputCommand
            ? {
                outputStatus: (include) => adapter.outputStatus!(include),
                outputCommand: (command, isValid) => adapter.outputCommand!(command, isValid),
              }
            : undefined,
          outputIntent,
          valid,
        );
      }
      await options.waitForBroadcast();
      if (!valid()) return fail('制作状态已变化，请刷新后重试。');
      const begin = await change({ action: 'begin-exit', expectedRevision, preparationId: null });
      if (!begin.ok) return fail(begin.message);
      frozen = true;
      let local: NativeExitResult | undefined;
      if (native) {
        local = await native();
        if (!local.finishProduction) return fail(local.message ?? '本机退出操作尚未完成，请重试。');
      }
      // Demo cleanup can advance revision. It belongs to this reserved exit, not a new session.
      const result = await dispatchChange({
        action: 'finish',
        expectedRevision: revision,
        preparationId: null,
      });
      if (!result.ok) return fail([local?.message, result.message].filter(Boolean).join('\n'));
      if (local?.message) return fail(local.message);
      return { ok: true as const };
    } catch (error) {
      return fail(error instanceof Error ? error.message : '结束制作未完成，请重试。');
    } finally {
      if (frozen) {
        await change({ action: 'cancel-exit', expectedRevision: revision, preparationId: null });
      }
      workspaceExitPending = false;
      options.onResourceActivationAvailable?.();
    }
  }
  const production = {
    get: view,
    statsActive: () => statsActive,
    entered: (id: string) => lastEnteredId === id && mode !== 'preparation',
    isPreparationCancelled,
    cancelPreparation: (id: string) => {
      cancelledPreparations.add(id);
      return { entered: lastEnteredId === id && mode !== 'preparation' };
    },
    change: (body: ProductionCommand) =>
      workspaceExitPending
        ? Promise.resolve({
            ok: false as const,
            failure: 'productionConflict' as const,
            message: '制作状态正在收尾，请稍后重试。',
          })
        : dispatchChange(body),
    finishWorkspace,
    // Closing the service can join this task without making OBS a condition
    // for the Host's local game cleanup or for accepting the exit command.
    waitForObsExit: async () => {
      invalidateObsExit();
      await obsExitTask?.promise;
      await obsExitStatusWrite;
      await options.obsExit.wait();
      return obsExitState;
    },
    invalidateObsExit,
    sessionId: () => sessionId,
    sessionValid: () => {
      const generation = sessionGeneration;
      return () => generation === sessionGeneration && mode !== 'preparation' && !shuttingDown;
    },
    canControl: () => !busy && !shuttingDown && !workspaceExitPending,
    sessionAllowed: () => mode !== 'preparation' && !busy && !shuttingDown && !workspaceExitPending,
    presentationAllowed: () =>
      production.sessionAllowed() && !exitFrozen && !updatePending && !trialPending,
    // Session intent only. Scene, music and audio owners validate their own
    // current resources at the operation boundary, not a composite setup report.
    automaticAllowed: () => production.presentationAllowed(),
    preparationValid: (expectedRevision: unknown) => {
      const generation = preparationGeneration;
      return () =>
        expectedRevision === revision &&
        generation === preparationGeneration &&
        !busy &&
        !shuttingDown &&
        !updatePending &&
        !trialPending;
    },
    canPrepareMulnx: (task?: { id: string; revision: string }) =>
      !mulnxSelectionPending &&
      (task
        ? mode !== 'preparation' &&
          !busy &&
          !workspaceExitPending &&
          !shuttingDown &&
          !exitFrozen &&
          !updatePending &&
          !trialPending &&
          lastEnteredId === task.id &&
          revision === task.revision &&
          !isPreparationCancelled(task.id)
        : mode === 'preparation'),
    // Exit restores owned launch options before finishing the production state.
    canCleanupMulnx: () => mode === 'preparation' || (exitFrozen && shuttingDown),
    configureCameraSession: (expectedRevision: string, commit: () => void) => {
      if (
        expectedRevision !== revision ||
        busy ||
        workspaceExitPending ||
        shuttingDown ||
        updatePending ||
        trialPending ||
        options.scenes.get().preparing !== undefined
      )
        throw new Error('camera_production_changed');
      // Synchronous commit shares this lifecycle owner; no separate preparation authority.
      commit();
    },
    configureBroadcast: async <T>(commit: (canCommit: () => boolean) => Promise<T>): Promise<T> => {
      if (workspaceExitPending || shuttingDown || updatePending) throw new Error('production_busy');
      const generation = sessionGeneration;
      return commit(
        () =>
          generation === sessionGeneration &&
          !workspaceExitPending &&
          !shuttingDown &&
          !updatePending,
      );
    },
    isTrialPending: () => trialPending,
    reserveTrialOperation: (allowShutdownCleanup = false) => {
      if (
        !trialPending ||
        busy ||
        ((workspaceExitPending || shuttingDown || updatePending) && !allowShutdownCleanup)
      )
        return false;
      busy = true;
      return true;
    },
    releaseTrialOperation: () => {
      busy = false;
      options.onResourceActivationAvailable?.();
    },
    setTrialPlaying: () => {
      obsExitGeneration++;
      obsExitTask = undefined;
      exitFrozen = false;
      options.obs?.clearOutputOwnership?.();
      sessionId = randomUUID();
      mode = 'live';
      options.onModeChange?.('live');
      revision = randomUUID();
    },
    setTrialPreparation: () => {
      options.obs?.clearOutputOwnership?.();
      mode = 'preparation';
      options.onModeChange?.('preparation');
      revision = randomUUID();
    },
    deferTrialObsExit: async () => {
      obsExitState = 'unconfirmed';
      await options.obsExit.record('unconfirmed');
    },
    prepareTrial: async (commit: () => Promise<void>): Promise<boolean> => {
      if (
        mode !== 'preparation' ||
        busy ||
        workspaceExitPending ||
        shuttingDown ||
        updatePending ||
        trialPending ||
        options.scenes.get().preparing !== undefined
      )
        return false;
      trialPending = true;
      busy = true;
      try {
        await commit();
        return true;
      } finally {
        busy = false;
      }
    },
    setTrialPending: (value: boolean) => {
      trialPending = value;
      if (!value) options.onResourceActivationAvailable?.();
    },

    withMulnxSelection: async (commit: () => Promise<void>): Promise<boolean> => {
      if (
        mode !== 'preparation' ||
        trialPending ||
        workspaceExitPending ||
        shuttingDown ||
        updatePending ||
        mulnxSelectionPending
      )
        return false;
      mulnxSelectionPending = true;
      try {
        await commit();
        return true;
      } finally {
        mulnxSelectionPending = false;
      }
    },

    withResourceActivation: async (commit: () => Promise<void>): Promise<boolean> => {
      if (
        trialPending ||
        mode !== 'preparation' ||
        busy ||
        workspaceExitPending ||
        shuttingDown ||
        updatePending ||
        options.scenes.get().active !== 'waiting' ||
        options.scenes.get().preparing !== undefined
      )
        return false;
      // Share the same lifecycle exclusion as enter/hide/finish/shutdown and Host updates.
      busy = true;
      options.scenes.setResourceActivationPending(true);
      try {
        await commit();
        return true;
      } finally {
        options.scenes.setResourceActivationPending(false);
        busy = false;
      }
    },
    outputStartValidity: () => {
      const generation = sessionGeneration;
      return () =>
        generation === sessionGeneration &&
        !workspaceExitPending &&
        !busy &&
        !shuttingDown &&
        !updatePending;
    },
    reserveUpdate: (requirePreparationIdle = false) => {
      if (workspaceExitPending || shuttingDown || updatePending) return false;
      if (requirePreparationIdle && (mode !== 'preparation' || busy || trialPending)) return false;
      updatePending = true;
      return true;
    },
    releaseUpdate: () => {
      updatePending = false;
      options.onResourceActivationAvailable?.();
    },
    shutdown: async () => {
      if (workspaceExitPending)
        return {
          result: {
            ok: false as const,
            failure: 'productionConflict' as const,
            message: '制作状态正在收尾，请稍后重试。',
          },
          cancel: async () => {},
        };
      let cancel: () => Promise<unknown> = () => Promise.resolve();
      const result = await dispatchChange(
        { action: 'shutdown', expectedRevision: revision, preparationId: null },
        (rollback) => {
          cancel = rollback;
        },
      );
      return { result, cancel };
    },
  };
  return production;
}

export function productionHttpResponse(
  result: Awaited<ReturnType<ReturnType<typeof createProduction>['change']>>,
) {
  if (result.ok) return { code: 200, value: result.value };
  const failure = lifecycleErrors[result.failure];
  return {
    code: failure.status,
    value: { ...failure, message: result.message },
  };
}

export function registerProductionRoutes(
  app: FastifyInstance,
  options: { originPolicy: LocalWebOriginPolicy; production: ReturnType<typeof createProduction> },
) {
  const { production } = options;
  app.get('/local/v1/production', (_request, reply) =>
    reply.header('cache-control', 'no-store').send(production.get()),
  );
  app.get('/local/v1/preparation-status', (request, reply) => {
    const id = (request.query as { preparationId?: unknown }).preparationId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(id))
      return reply
        .code(lifecycleErrors.preparationIdInvalid.status)
        .send(lifecycleErrors.preparationIdInvalid);
    return reply.header('cache-control', 'no-store').send(
      cancellationResponseSchema.parse({
        entered: production.entered(id),
      }),
    );
  });
  app.post('/operator/preparation-cancel', { bodyLimit: 1024 }, async (request, reply) => {
    if (
      options.originPolicy.mode !== 'loopback' ||
      !checkLocalWebOrigin(options.originPolicy, request.headers.origin).allowed
    )
      return reply
        .code(lifecycleErrors.operatorForbidden.status)
        .send(lifecycleErrors.operatorForbidden);
    const id = (request.body as { preparationId?: unknown } | null)?.preparationId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(id))
      return reply
        .code(lifecycleErrors.preparationIdInvalid.status)
        .send({ ...lifecycleErrors.preparationIdInvalid, message: '启动事务标识无效。' });
    return reply.send(cancellationResponseSchema.parse(production.cancelPreparation(id)));
  });
  app.post('/operator/production', { bodyLimit: 1024 }, async (request, reply) => {
    if (
      options.originPolicy.mode !== 'loopback' ||
      !checkLocalWebOrigin(options.originPolicy, request.headers.origin).allowed
    )
      return reply
        .code(lifecycleErrors.operatorForbidden.status)
        .send(lifecycleErrors.operatorForbidden);
    const body = request.body as {
      outputIntent?: unknown;
      action?: unknown;
      expectedRevision?: unknown;
      preparationId?: unknown;
    } | null;
    const action = body?.action;
    const validAction =
      action === 'enter' ||
      action === 'hide' ||
      action === 'finish' ||
      action === 'shutdown' ||
      action === 'begin-exit' ||
      action === 'cancel-exit';
    if (action === 'finish' && body?.outputIntent !== undefined) {
      const intent = finishOutputIntentSchema.safeParse(body.outputIntent);
      if (!intent.success || typeof body.expectedRevision !== 'string')
        return reply.code(400).send({ message: 'OBS 操作格式有误。' });
      const result = await production.finishWorkspace(body.expectedRevision, intent.data);
      return reply.code(result.ok ? 200 : 409).send(result.ok ? production.get() : result);
    }
    // Keep conflict and cancellation precedence for malformed actions.
    const result = await production.change({
      action: validAction ? action : 'invalid',
      expectedRevision: typeof body?.expectedRevision === 'string' ? body.expectedRevision : null,
      preparationId: typeof body?.preparationId === 'string' ? body.preparationId : null,
    });
    const response = productionHttpResponse(result);
    return reply.code(response.code).send(response.value);
  });
}
