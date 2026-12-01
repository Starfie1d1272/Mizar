import { randomUUID } from 'node:crypto';
import { OBS_CAPTURE_INPUT, obsObjects, obsSceneName } from './desired-state.js';
import { assertNoVideoOutput } from './video-transaction.js';
import type { ObsRpc } from './reconcile.js';

const waiting = obsSceneName('waiting');
const transform = {
  boundsType: 'OBS_BOUNDS_NONE',
  scaleX: 0,
  scaleY: 0,
  positionX: -1,
  positionY: -1,
  rotation: 0,
} as const;
export class ObsCaptureWarmupError extends Error {
  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ObsCaptureWarmupError';
  }
}

const lost = () =>
  new ObsCaptureWarmupError('capture_warmup_changed', 'OBS 游戏画面检查已中断，请重新检查。');

function sceneItemId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

async function itemsFor(obs: ObsRpc, sceneUuid: string, sourceUuid: string) {
  const { sceneItems } = await obs.call('GetSceneItemList', { sceneUuid });
  if (!Array.isArray(sceneItems)) throw lost();
  return obsObjects(sceneItems)
    .filter((item) => item.sourceUuid === sourceUuid)
    .map(({ sceneItemId: id, sceneItemEnabled }) => {
      if (!sceneItemId(id) || typeof sceneItemEnabled !== 'boolean') throw lost();
      return { id, enabled: sceneItemEnabled };
    });
}

async function captureItems(obs: ObsRpc) {
  if (!(await obs.observeManagedResources?.())) return null;
  const scene = await obs.managedInputIdentity?.(waiting);
  const source = await obs.managedInputIdentity?.(OBS_CAPTURE_INPUT);
  if (scene?.kind !== 'scene' || source?.kind !== 'game_capture') return null;
  const { scenes, currentProgramSceneName, currentProgramSceneUuid } =
    await obs.call('GetSceneList');
  const found = obsObjects(scenes).find(({ sceneUuid }) => sceneUuid === scene.uuid);
  if (found?.sceneName !== waiting) return null;
  return {
    sceneUuid: scene.uuid,
    sourceUuid: source.uuid,
    onProgram:
      typeof currentProgramSceneUuid === 'string'
        ? currentProgramSceneUuid === scene.uuid
        : currentProgramSceneName === waiting,
    items: await itemsFor(obs, scene.uuid, source.uuid),
  };
}

async function audioDisabled(obs: ObsRpc, sourceUuid: string): Promise<void> {
  const result = await obs.call('GetInputSettings', { inputUuid: sourceUuid });
  const [settings] = obsObjects([result.inputSettings]);
  let value = settings?.capture_audio;
  if (settings && value === undefined) {
    const { defaultInputSettings } = await obs.call('GetInputDefaultSettings', {
      inputKind: 'game_capture',
    });
    value = (defaultInputSettings as Record<string, unknown> | undefined)?.capture_audio;
  }
  if (value !== false)
    throw new ObsCaptureWarmupError(
      value === true ? 'capture_audio_enabled' : 'capture_audio_unknown',
      value === true
        ? 'OBS 游戏来源启用了附带音频，无法安全预热采集。'
        : '无法确认 OBS 游戏来源的附带音频，请核对后重试。',
    );
}

async function isInvisible(obs: ObsRpc, sceneUuid: string, sceneItemId: number) {
  const { sceneItemTransform } = await obs.call('GetSceneItemTransform', {
    sceneUuid,
    sceneItemId,
  });
  const actual = sceneItemTransform as Record<string, unknown> | undefined;
  return (
    actual?.width === 0 &&
    actual.height === 0 &&
    Object.entries(transform).every(([key, value]) => actual[key] === value)
  );
}

function writeWithLease(obs: ObsRpc, valid: () => boolean): ObsRpc['call'] {
  const guard = () => {
    if (!valid()) throw lost();
  };
  return (type, data) => {
    guard();
    return obs.call(type, data, guard);
  };
}

/** Waiting intentionally excludes gameplay capture. Its registered capture items are temporary. */
export class ObsCaptureWarmup {
  private session: { transactionId: string; startedAt: number } | undefined;

  pending(id: string): boolean {
    return this.session?.transactionId === id;
  }

  matches(id: string, since: number): boolean {
    return this.pending(id) && this.session?.startedAt === since;
  }

  async status(obs: ObsRpc, activeAllowed = true): Promise<'checking' | 'cleanup_pending' | null> {
    const capture = await captureItems(obs);
    if (!capture?.items.length) return null;
    return this.session && activeAllowed && capture.onProgram ? 'checking' : 'cleanup_pending';
  }

  async confirm(obs: ObsRpc, id: string): Promise<boolean> {
    if (!this.pending(id)) return false;
    await assertNoVideoOutput(obs);
    const capture = await captureItems(obs);
    if (!capture?.onProgram || capture.items.length !== 1 || !capture.items[0]?.enabled)
      return false;
    await audioDisabled(obs, capture.sourceUuid);
    return (await isInvisible(obs, capture.sceneUuid, capture.items[0].id)) && this.pending(id);
  }

  async begin(obs: ObsRpc, valid: () => boolean, lease: () => boolean) {
    const inputGeneration = obs.observationContext?.().inputGeneration;
    const current = () =>
      valid() && lease() && inputGeneration === obs.observationContext?.().inputGeneration;
    if (!current()) throw lost();
    await assertNoVideoOutput(obs);
    const capture = await captureItems(obs);
    if (!capture?.onProgram) throw lost();
    const { sceneUuid, sourceUuid, items } = capture;
    await audioDisabled(obs, sourceUuid);
    const write = writeWithLease(obs, current);
    this.session = undefined;
    try {
      const [existing, ...duplicates] = items;
      for (const { id } of duplicates)
        await write('RemoveSceneItem', { sceneUuid, sceneItemId: id });
      const id =
        existing?.id ??
        (await write('CreateSceneItem', { sceneUuid, sourceUuid, sceneItemEnabled: false }))
          .sceneItemId;
      if (!sceneItemId(id)) throw lost();
      const item = { sceneUuid, sceneItemId: id };
      if (existing?.enabled)
        await write('SetSceneItemEnabled', { ...item, sceneItemEnabled: false });
      await write('SetSceneItemTransform', { ...item, sceneItemTransform: transform });
      if (!(await isInvisible(obs, sceneUuid, id))) throw lost();
      await assertNoVideoOutput(obs);
      await audioDisabled(obs, sourceUuid);
      const [disabled, ...extra] = await itemsFor(obs, sceneUuid, sourceUuid);
      if (disabled?.id !== id || disabled.enabled || extra.length) throw lost();
      const startedAt = Date.now();
      await write('SetSceneItemEnabled', { ...item, sceneItemEnabled: true });
      const session = { transactionId: randomUUID(), startedAt };
      this.session = session;
      if (!(await this.confirm(obs, session.transactionId)) || !current()) throw lost();
      return session;
    } catch (cause) {
      this.session = undefined;
      try {
        if (lease()) await this.recoverCurrentCollection(obs, lease);
      } catch (error) {
        throw new ObsCaptureWarmupError(
          'capture_warmup_pending',
          'OBS 游戏画面检查未完成，请在输出停止后重新检查。',
          { cause: new AggregateError([cause, error], 'Capture warmup and cleanup failed') },
        );
      }
      throw cause;
    }
  }

  async release(
    obs: ObsRpc,
    id: string,
    acquireLease: () => Promise<() => boolean>,
  ): Promise<void> {
    if (this.session && !this.pending(id)) return;
    if (await this.status(obs)) await this.recoverCurrentCollection(obs, await acquireLease());
    else this.session = undefined;
  }

  async recoverCurrentCollection(obs: ObsRpc, lease: () => boolean): Promise<void> {
    const capture = await captureItems(obs);
    if (!capture) return;
    const { sceneUuid, sourceUuid, items } = capture;
    const write = writeWithLease(obs, lease);
    for (const { id } of items) {
      await assertNoVideoOutput(obs);
      await write('RemoveSceneItem', { sceneUuid, sceneItemId: id });
    }
    if (items.length && ((await itemsFor(obs, sceneUuid, sourceUuid)).length || !lease()))
      throw lost();
    this.session = undefined;
  }
}
