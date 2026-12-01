import type { ObsConnection } from './connection.js';
import {
  OBS_COLLECTION,
  OBS_HEIGHT,
  OBS_WIDTH,
  obsBrowserInputName,
  obsDesiredScenes,
  obsObjects as objects,
  obsSceneName,
} from './desired-state.js';
import { guardedObs } from './prepare-readiness.js';
import type { ObsRpc } from './reconcile.js';

const SCENE = obsSceneName('gameplay');
const HUD = obsBrowserInputName('gameplay');
const COMPACT = '禁选紧凑底栏';
const DEFAULT_TRANSFORM = {
  positionX: 0,
  positionY: 0,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  alignment: 5,
  boundsType: 'OBS_BOUNDS_NONE',
  cropToBounds: false,
  cropLeft: 0,
  cropRight: 0,
  cropTop: 0,
  cropBottom: 0,
};

type Intent = 'normal' | 'compactBp';
type Item = { id: number; uuid: string; enabled: boolean; index: unknown; transform: unknown };
type HudVisibility = {
  sceneUuid: string;
  hud: Pick<Item, 'id' | 'uuid' | 'enabled'>;
  compact: Pick<Item, 'id' | 'uuid'> | undefined;
  compactVisible: boolean;
  pendingHudVisibility: boolean | null;
  changed: boolean;
};

function sceneItem(items: Record<string, unknown>[], name: string): Item | undefined {
  const matches = items.filter((item) => item.sourceName === name);
  if (matches.length === 0) return undefined;
  const item = matches[0]!;
  if (
    matches.length !== 1 ||
    typeof item.sceneItemId !== 'number' ||
    typeof item.sourceUuid !== 'string' ||
    typeof item.sceneItemEnabled !== 'boolean'
  )
    throw new Error('紧凑 BP 场景项身份未确认。');
  return {
    id: item.sceneItemId,
    uuid: item.sourceUuid,
    enabled: item.sceneItemEnabled,
    index: item.sceneItemIndex,
    transform: item.sceneItemTransform,
  };
}

function defaultTransform(transform: unknown): boolean {
  return Object.entries(DEFAULT_TRANSFORM).every(
    ([field, value]) => (transform as Record<string, unknown> | undefined)?.[field] === value,
  );
}

export class BpOverlayOwner {
  private visibility: HudVisibility | undefined;
  private operation: AbortController | undefined;
  private disconnected: (() => void) | undefined;
  private readonly subscriptions: (() => void)[];

  constructor(private readonly connection: Pick<ObsConnection, 'epoch' | 'subscribe'>) {
    const invalidate = () => {
      this.operation?.abort();
      if (this.visibility) {
        this.visibility.compactVisible = false;
        this.visibility.pendingHudVisibility = null;
      }
      this.disconnected?.();
    };
    this.subscriptions = [
      connection.subscribe('ConnectionClosed', invalidate),
      connection.subscribe('CurrentSceneCollectionChanging', invalidate),
      connection.subscribe('SceneRemoved', ({ sceneUuid }) => {
        if (this.visibility?.sceneUuid !== sceneUuid) return;
        this.visibility = undefined;
        invalidate();
      }),
      connection.subscribe('SceneItemRemoved', ({ sceneUuid, sceneItemId }) => {
        const state = this.visibility;
        if (
          state?.sceneUuid === sceneUuid &&
          (state.hud.id === sceneItemId || state.compact?.id === sceneItemId)
        ) {
          if (state.hud.id === sceneItemId) this.visibility = undefined;
          invalidate();
        }
      }),
      connection.subscribe('SceneItemEnableStateChanged', (event) => {
        const state = this.visibility;
        if (!state || state.sceneUuid !== event.sceneUuid) return;
        if (state.hud.id === event.sceneItemId) {
          if (state.pendingHudVisibility === event.sceneItemEnabled) {
            state.pendingHudVisibility = null;
            return;
          }
          state.changed = true;
          this.disconnected?.();
        } else if (state.compact?.id === event.sceneItemId && !event.sceneItemEnabled) {
          if (!state.compactVisible) return;
          state.compactVisible = false;
          this.disconnected?.();
        }
      }),
    ];
  }

  onDisconnect(callback: () => void): void {
    this.disconnected = callback;
  }

  close(): void {
    this.operation?.abort();
    this.visibility = undefined;
    for (const unsubscribe of this.subscriptions) unsubscribe();
  }

  async hiddenHud(obs: ObsRpc, baseUrl: string) {
    const state = this.visibility;
    const expectedCompact = state?.compact;
    if (!state?.compactVisible || !expectedCompact || !state.hud.enabled || state.changed)
      return null;
    const [items, settings] = await Promise.all([
      this.items(obs, state.sceneUuid),
      obs.call('GetInputSettings', { inputUuid: expectedCompact.uuid }),
    ]);
    const hud = sceneItem(items, HUD);
    const compact = sceneItem(items, COMPACT);
    const source = settings.inputSettings as Record<string, unknown> | undefined;
    return this.visibility === state &&
      !state.changed &&
      state.compactVisible &&
      hud?.id === state.hud.id &&
      hud.uuid === state.hud.uuid &&
      !hud.enabled &&
      compact?.id === expectedCompact.id &&
      compact.uuid === expectedCompact.uuid &&
      compact.enabled &&
      compact.index === items.length - 1 &&
      defaultTransform(compact.transform) &&
      source?.url === new URL('/program/bp-compact', baseUrl).toString() &&
      source.width === OBS_WIDTH &&
      source.height === OBS_HEIGHT
      ? { sceneUuid: state.sceneUuid, inputUuid: hud.uuid, itemId: hud.id }
      : null;
  }

  private async items(obs: ObsRpc, sceneUuid: string) {
    return objects((await obs.call('GetSceneItemList', { sceneUuid })).sceneItems);
  }

  private async verifyRole(obs: ObsRpc, name: string, uuid: string, kind: string) {
    if (!obs.managedInputIdentity) return;
    const role = await obs.managedInputIdentity(name);
    if (role?.uuid !== uuid || role.kind !== kind) throw new Error('紧凑 BP 来源身份未确认。');
  }

  async set(
    rpc: ObsRpc,
    baseUrl: string,
    intent: Intent,
    valid: () => boolean = () => true,
  ): Promise<void> {
    const operation = new AbortController();
    this.operation?.abort();
    this.operation = operation;
    const epoch = this.connection.epoch;
    const current = () => !operation.signal.aborted && epoch === this.connection.epoch && valid();
    const obs = guardedObs(rpc, current);
    try {
      await this.apply(obs, baseUrl, intent);
      if (!current()) throw new Error('OBS 切场请求已失效。');
      if (intent === 'normal') this.visibility = undefined;
    } finally {
      if (this.operation === operation) this.operation = undefined;
    }
  }

  private async apply(obs: ObsRpc, baseUrl: string, intent: Intent) {
    if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
      throw new Error('OBS 场景集合已改变，请核对比赛 HUD。');
    const scenes = await obs.call('GetSceneList');
    const sceneUuid = objects(scenes.scenes).find((item) => item.sceneName === SCENE)?.sceneUuid;
    if (typeof sceneUuid !== 'string') throw new Error('无法确认比赛场景身份。');
    await this.verifyRole(obs, SCENE, sceneUuid, 'scene');
    if (intent === 'compactBp' && scenes.currentProgramSceneName !== SCENE)
      throw new Error('请先将比赛画面切到播出。');
    const hudUrl = obsDesiredScenes(baseUrl).find((scene) => scene.id === 'gameplay')!.browserUrl;
    const url = new URL('/program/bp-compact', baseUrl).toString();
    const readItems = () => this.items(obs, sceneUuid);
    const items = await readItems();
    const hud = sceneItem(items, HUD);
    let compact = sceneItem(items, COMPACT);
    const setEnabled = (
      item: Pick<Item, 'id'>,
      enabled: boolean,
      writer = obs,
      onDispatch?: () => void,
    ) =>
      writer.call(
        'SetSceneItemEnabled',
        { sceneUuid, sceneItemId: item.id, sceneItemEnabled: enabled },
        onDispatch,
      );
    const inputs = objects((await obs.call('GetInputList')).inputs);
    const browser = async (name: string, item: Item | undefined, expectedUrl?: string) => {
      const input = inputs.find((row) => row.inputName === name);
      if (!input && !item) return undefined;
      const uuid = input?.inputUuid;
      if (
        typeof uuid !== 'string' ||
        input?.inputKind !== 'browser_source' ||
        (item && item.uuid !== uuid)
      )
        throw new Error('紧凑 BP 浏览器来源身份未确认。');
      await this.verifyRole(obs, name, uuid, 'browser_source');
      if (expectedUrl === undefined) return uuid;
      const settings = (await obs.call('GetInputSettings', { inputUuid: uuid })).inputSettings as
        Record<string, unknown> | undefined;
      if (
        settings?.url !== expectedUrl ||
        (name === COMPACT && (settings.width !== OBS_WIDTH || settings.height !== OBS_HEIGHT))
      )
        throw new Error('紧凑 BP 浏览器来源配置不匹配，请检查 OBS。');
      return uuid;
    };
    const changeHud = (state: HudVisibility, enabled: boolean) => {
      const writer = guardedObs(obs, () => this.visibility === state && !state.changed);
      const dispatched = () => {
        state.pendingHudVisibility = enabled;
      };
      if (!writer.reportsDispatch) dispatched();
      return setEnabled(state.hud, enabled, writer, dispatched);
    };

    if (intent === 'normal') {
      const state = this.visibility;
      if (state) state.compactVisible = false;
      if (compact?.enabled) {
        await browser(COMPACT, compact);
        await setEnabled(compact, false);
      }
      if (
        state?.sceneUuid === sceneUuid &&
        state.hud.enabled &&
        !state.changed &&
        hud?.id === state.hud.id &&
        hud.uuid === state.hud.uuid &&
        !hud.enabled
      ) {
        await browser(HUD, hud, hudUrl);
        if (!state.changed) await changeHud(state, true);
      }
      return;
    }

    if (!hud || !(await browser(HUD, hud, hudUrl))) throw new Error('无法确认比赛 HUD 身份。');
    const compactUuid = await browser(COMPACT, compact, url);
    const state = (this.visibility ??= {
      sceneUuid,
      hud: { id: hud.id, uuid: hud.uuid, enabled: hud.enabled },
      compact: undefined,
      compactVisible: false,
      pendingHudVisibility: null,
      changed: false,
    });
    const assertHud = () => {
      if (
        state.sceneUuid !== sceneUuid ||
        state.hud.id !== hud.id ||
        state.hud.uuid !== hud.uuid ||
        state.changed
      )
        throw new Error('比赛 HUD 已变化，请先关闭底栏。');
    };
    assertHud();
    state.compact = compact && { id: compact.id, uuid: compact.uuid };
    if (hud.enabled) await changeHud(state, false);
    if (!compact) {
      if (compactUuid)
        await obs.call('CreateSceneItem', {
          sceneUuid,
          sourceUuid: compactUuid,
          sceneItemEnabled: false,
        });
      else
        await obs.call('CreateInput', {
          sceneUuid,
          inputName: COMPACT,
          inputKind: 'browser_source',
          inputSettings: { url, width: OBS_WIDTH, height: OBS_HEIGHT },
          sceneItemEnabled: false,
        });
    }
    const currentItems = await readItems();
    const currentHud = sceneItem(currentItems, HUD);
    compact = sceneItem(currentItems, COMPACT);
    assertHud();
    if (currentHud?.id !== hud.id || currentHud.uuid !== hud.uuid || currentHud.enabled)
      throw new Error('比赛 HUD 隐藏未确认。');
    if (!compact || (compactUuid && compact.uuid !== compactUuid))
      throw new Error('紧凑 BP 场景项未确认。');
    await this.verifyRole(obs, COMPACT, compact.uuid, 'browser_source');
    state.compact = { id: compact.id, uuid: compact.uuid };
    const target = { sceneUuid, sceneItemId: compact.id };
    if (!defaultTransform(compact.transform))
      await obs.call('SetSceneItemTransform', { ...target, sceneItemTransform: DEFAULT_TRANSFORM });
    if (compact.index !== currentItems.length - 1)
      await obs.call('SetSceneItemIndex', { ...target, sceneItemIndex: currentItems.length - 1 });
    assertHud();
    state.compactVisible = true;
    try {
      if (!compact.enabled)
        await setEnabled(
          compact,
          true,
          guardedObs(obs, () => state.compactVisible && !state.changed),
        );
      assertHud();
      if (!state.compactVisible) throw new Error('紧凑 BP 来源已关闭，请检查 OBS。');
    } catch (error) {
      state.compactVisible = false;
      throw error;
    }
  }
}
