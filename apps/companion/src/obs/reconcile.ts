import {
  OBS_CAPTURE_INPUT,
  OBS_COLLECTION,
  OBS_HEIGHT,
  OBS_WIDTH,
  isCs2Window,
  obsDesiredScenes,
  obsObjects as objects,
  obsSceneName,
} from './desired-state.js';
import type { ProgramSceneId, ProgramTransition } from '@mizar/protocol/program-scenes';
import {
  obsRecordArray,
  type ObsInputRow,
  type ObsInventorySnapshot,
  type SceneItemRow,
} from './audio.js';
import {
  assertNoVideoOutput,
  ObsPreparationWriteBlocked,
  ObsVideoError,
} from './video-transaction.js';

export interface ObsSceneItemRef {
  readonly sceneName: string;
  readonly sceneItemId: number;
  readonly sourceUuid: string;
}

/** Field ownership and source lifetime are distinct responsibilities. */
export interface ObsVisualProtection {
  readonly items?: readonly ObsSceneItemRef[];
  readonly sourceUuids?: readonly string[];
}

export interface ObsRpc {
  /** The call forwards onDispatch to the transport after all asynchronous guards. */
  readonly reportsDispatch?: true;
  /** Original identity key after a registered OBS instance proves a changed connection address. */
  readonly identityEndpoint?: string;
  /** Compose lease checks and an optional dispatch queue after all identity reads. */
  withMutationGuard?(
    guard: () => void,
    dispatch?: (send: () => Promise<Record<string, unknown>>) => Promise<Record<string, unknown>>,
  ): ObsRpc;
  /** Global OBS instance plus locally registered UUID graph; never a profile identity. */
  ownershipScope?(): Promise<string>;
  /** Read socket generations, not proof of a native process or historical log identity. */
  observationContext?(): {
    connectionId: string;
    collectionGeneration: number;
    inputGeneration: number;
  };
  managedInputIdentity?(name: string): Promise<{ uuid: string; kind: string } | null>;
  observeManagedResources?(): Promise<boolean>;
  prepareManagedCollection?(allowChange: boolean, writer: ObsRpc): Promise<void>;
  activateManagedCollection?(): Promise<void>;
  restoreManagedCollection?(): Promise<void>;
  managedResourcesDrift?(): Promise<boolean>;
  managedResourceConflicts?(): Promise<readonly string[]>;
  normalizeManagedResources?(
    writer: ObsRpc,
    protection?: ObsVisualProtection,
  ): Promise<readonly string[] | void>;
  pruneManagedResources?(
    writer: ObsRpc,
    protection?: ObsVisualProtection,
    sceneName?: string,
  ): Promise<void>;
  /** Prepare the dedicated collection while preserving selected audio source identities. */
  reconcileManagedAudioResources?(writer: ObsRpc, protection?: ObsVisualProtection): Promise<void>;
  call(
    type: string,
    data?: Record<string, unknown>,
    onDispatch?: () => void,
  ): Promise<Record<string, unknown>>;
  onTransitionVideoEnded?(listener: (transitionName: string) => void): () => void;
}

/** Only these fixed, actionable exit messages may cross the scene-control boundary. */
export class ObsExitSafetyError extends Error {}

export interface ObsSceneSwitchOptions {
  /** Reassert the prepared collection after an external OBS change during production. */
  readonly reconcileCollection?: boolean;
  readonly transition: ProgramTransition;
  readonly onStarted?: () => void;
  readonly onCompleted?: () => void;
  readonly signal?: AbortSignal;
  readonly valid?: () => boolean;
}

export interface ObsFinding {
  readonly code: string;
  readonly scene?: string;
  readonly message: string;
}

function names(value: unknown, key: string): string[] {
  return objects(value)
    .map((item) => item[key])
    .filter((name): name is string => typeof name === 'string');
}

const CS2_WINDOW_FALLBACK = 'Counter-Strike 2:SDL_app:cs2.exe';

async function cs2CaptureWindow(obs: ObsRpc) {
  const properties = await obs.call('GetInputPropertiesListPropertyItems', {
    inputName: OBS_CAPTURE_INPUT,
    propertyName: 'window',
  });
  const windows = objects(properties.propertyItems).filter(
    (item) => item.itemEnabled !== false && isCs2Window(item.itemValue),
  );
  return {
    source: windows.length === 1 ? ('enumerated' as const) : ('unresolved' as const),
    candidateCount: windows.length,
    window: windows.length === 1 ? (windows[0]!.itemValue as string) : null,
  };
}

/** Recheck only the managed capture target after CS2 starts, before creating a warmup item. */
export async function prepareCaptureWindow(obs: ObsRpc): Promise<boolean> {
  const changed = () =>
    new ObsVideoError(
      'capture_target_changed',
      'OBS 游戏采集目标已变化，请停止输出后检查并修复 Mizar 场景，再重试准备。',
    );
  const identity = async () => {
    if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
      throw changed();
    if ((await obs.call('GetSceneList')).currentProgramSceneName !== obsSceneName('waiting'))
      throw changed();
    const inputs = objects((await obs.call('GetInputList')).inputs).filter(
      (item) => item.inputName === OBS_CAPTURE_INPUT,
    );
    if (
      inputs.length !== 1 ||
      inputs[0]?.inputKind !== 'game_capture' ||
      typeof inputs[0]?.inputUuid !== 'string'
    )
      throw changed();
    return inputs[0].inputUuid;
  };
  const uuid = await identity();
  const read = async () =>
    (await obs.call('GetInputSettings', { inputUuid: uuid })).inputSettings as
      Record<string, unknown> | undefined;
  const before = await read();
  if (before?.capture_mode !== 'window') throw changed();
  const target = await cs2CaptureWindow(obs);
  if (target.candidateCount > 1)
    throw new ObsVideoError(
      'capture_target_ambiguous',
      'OBS 检测到多个 CS2 窗口，未自动选择。请关闭多余游戏窗口，再重试准备。',
    );
  if (target.source !== 'enumerated') return false;
  if (before.window === target.window) return true;
  await assertNoVideoOutput(obs);
  const current = await read();
  const latest = await cs2CaptureWindow(obs);
  if (
    current?.capture_mode !== before.capture_mode ||
    current.window !== before.window ||
    latest.source !== 'enumerated' ||
    latest.window !== target.window ||
    (await identity()) !== uuid
  )
    throw changed();
  await guardedPreparationWrites(obs).call('SetInputSettings', {
    inputUuid: uuid,
    inputSettings: { window: target.window },
    overlay: true,
  });
  const confirmed = await read();
  const actual = await cs2CaptureWindow(obs);
  if (
    confirmed?.capture_mode !== 'window' ||
    confirmed.window !== target.window ||
    actual.source !== 'enumerated' ||
    actual.window !== target.window ||
    (await identity()) !== uuid
  )
    throw changed();
  return true;
}

// OBS WebSocket returns collection names as strings, unlike scene/input lists.
function collectionNames(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** Reload only exact Mizar program URLs, without changing scenes or user settings. */
export async function refreshObsBrowserSources(
  obs: ObsRpc,
  baseUrl: string,
  refreshed: Set<string>,
  buildId = 'development',
): Promise<boolean> {
  if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
    return false;
  const scope = (await obs.ownershipScope?.()) ?? OBS_COLLECTION;
  const inputs = objects((await obs.call('GetInputList')).inputs);
  const desired = obsDesiredScenes(baseUrl);
  for (const scene of desired) {
    const input = inputs.find(
      (item) => item.inputName === scene.browserInput && item.inputKind === 'browser_source',
    );
    const uuid = typeof input?.inputUuid === 'string' ? input.inputUuid : undefined;
    if (!uuid) continue;
    const key = `${scope}|${baseUrl}|${buildId}|${uuid}`;
    if (refreshed.has(key)) continue;
    const identity = { inputUuid: uuid };
    const settings = (await obs.call('GetInputSettings', identity)).inputSettings as
      Record<string, unknown> | undefined;
    if (settings?.url !== scene.browserUrl) continue;
    if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
      return false;
    await assertNoVideoOutput(obs);
    const press = obs.call('PressInputPropertiesButton', {
      ...identity,
      propertyName: 'refreshnocache',
    });
    // A lost reply cannot prove that OBS did not refresh. Do not replay it.
    refreshed.add(key);
    await press;
  }
  return desired.every((scene) => {
    const input = inputs.find(
      (item) => item.inputName === scene.browserInput && item.inputKind === 'browser_source',
    );
    return (
      typeof input?.inputUuid === 'string' &&
      refreshed.has(`${scope}|${baseUrl}|${buildId}|${input.inputUuid}`)
    );
  });
}

const BROWSER_TRANSFORM = {
  positionX: 0,
  positionY: 0,
  rotation: 0,
  scaleX: 1,
  scaleY: 1,
  boundsType: 'OBS_BOUNDS_NONE',
  cropLeft: 0,
  cropRight: 0,
  cropTop: 0,
  cropBottom: 0,
};
const CAPTURE_TRANSFORM = {
  positionX: 0,
  positionY: 0,
  rotation: 0,
  boundsType: 'OBS_BOUNDS_STRETCH',
  boundsWidth: OBS_WIDTH,
  boundsHeight: OBS_HEIGHT,
  cropLeft: 0,
  cropRight: 0,
  cropTop: 0,
  cropBottom: 0,
};

function transformMatches(
  actual: Record<string, unknown> | undefined,
  desired: Record<string, unknown>,
): boolean {
  return Object.entries(desired).every(([key, value]) => actual?.[key] === value);
}

function sceneTransforms(
  scene: ReturnType<typeof obsDesiredScenes>[number],
): [string, Record<string, unknown>][] {
  return scene.composition === 'gameplay_overlay'
    ? [
        [scene.browserInput, BROWSER_TRANSFORM],
        [OBS_CAPTURE_INPUT, CAPTURE_TRANSFORM],
      ]
    : [[scene.browserInput, BROWSER_TRANSFORM]];
}

export function guardedPreparationWrites(obs: ObsRpc): ObsRpc {
  return {
    ...obs,
    call: async (type, data, onDispatch) => {
      if (/^(Create|Set|Remove)/.test(type)) {
        try {
          await assertNoVideoOutput(obs);
        } catch (error) {
          throw new ObsPreparationWriteBlocked(error);
        }
      }
      return obs.call(type, data, onDispatch);
    },
  };
}

/** The visual contract is identical for a preparation report and a single scene Take. */
async function checkSceneVisual(
  obs: ObsRpc,
  scene: ReturnType<typeof obsDesiredScenes>[number],
  scenes: Record<string, unknown>,
  inputs: Record<string, unknown>,
  conflicts: ReadonlySet<string> = new Set(),
  hiddenHud: { sceneUuid: string; inputUuid: string; itemId: number } | null = null,
  snapshot?: ObsInventorySnapshot,
): Promise<ObsFinding[]> {
  const findings: ObsFinding[] = [];
  const sceneNames = names(scenes.scenes, 'sceneName');
  const inputKinds = new Map(
    objects(inputs.inputs).map((item) => [String(item.inputName), String(item.inputKind)]),
  );
  if (
    scene.composition === 'gameplay_overlay' &&
    inputKinds.has(OBS_CAPTURE_INPUT) &&
    inputKinds.get(OBS_CAPTURE_INPUT) !== 'game_capture'
  )
    findings.push({ code: 'source_kind_conflict', message: 'Mizar 游戏采集来源名称冲突。' });
  if (
    scene.composition === 'gameplay_overlay' &&
    inputKinds.get(OBS_CAPTURE_INPUT) === 'game_capture' &&
    !conflicts.has(OBS_CAPTURE_INPUT)
  ) {
    const capture = await obs.call('GetInputSettings', { inputName: OBS_CAPTURE_INPUT });
    const settings = capture.inputSettings as Record<string, unknown> | undefined;
    const currentWindow = await cs2CaptureWindow(obs);
    if (
      settings?.capture_mode !== 'window' ||
      !isCs2Window(settings.window) ||
      (currentWindow.source === 'enumerated' && settings.window !== currentWindow.window) ||
      settings.priority !== 2
    )
      findings.push({
        code: 'capture_drift',
        message: 'Mizar 游戏采集目标已失效，请停止输出后修复场景。',
      });
  }
  if (!sceneNames.includes(scene.sceneName)) {
    findings.push({
      code: 'scene_missing',
      scene: scene.sceneName,
      message: `${scene.sceneName} 场景缺失。`,
    });
    return findings;
  }
  const identity = await obs.managedInputIdentity?.(scene.sceneName);
  if (
    conflicts.has(scene.sceneName) ||
    (obs.managedInputIdentity &&
      (!identity ||
        !objects(scenes.scenes).some(
          (item) => item.sceneName === scene.sceneName && item.sceneUuid === identity.uuid,
        )))
  ) {
    findings.push({
      code: 'source_identity_conflict',
      scene: scene.sceneName,
      message: `${scene.sceneName} 的场景身份冲突，已保留相关来源，请先恢复音频责任或核对来源。`,
    });
    return findings;
  }
  const items = obsRecordArray(
    (await obs.call('GetSceneItemList', { sceneName: scene.sceneName })).sceneItems,
  );
  snapshot?.desiredSceneItems?.set(scene.sceneName, items as SceneItemRow[]);
  for (const item of items.filter(
    (item) => ['音乐', '音效'].includes(String(item.sourceName)) && item.sceneItemEnabled !== false,
  )) {
    const identity = await obs.managedInputIdentity?.(String(item.sourceName));
    const transform = (
      await obs.call('GetSceneItemTransform', {
        sceneName: scene.sceneName,
        sceneItemId: item.sceneItemId,
      })
    ).sceneItemTransform as Record<string, unknown> | undefined;
    if (
      !identity ||
      identity.uuid !== item.sourceUuid ||
      identity.kind !== 'ffmpeg_source' ||
      transform?.boundsType !== 'OBS_BOUNDS_NONE' ||
      transform.scaleX !== 0 ||
      transform.scaleY !== 0
    )
      findings.push({
        code: 'scene_music_layout_unconfirmed',
        scene: scene.sceneName,
        message: '目标场景的音乐纯音频布局未确认，请核对该场景。',
      });
  }
  for (const source of scene.sources) {
    if (conflicts.has(source)) {
      findings.push({
        code: 'source_identity_conflict',
        scene: scene.sceneName,
        message: `${scene.sceneName} 的「${source}」身份冲突，已保留相关来源，请先恢复音频责任或核对来源。`,
      });
      continue;
    }
    const matches = items.filter((item) => item.sourceName === source);
    const identity = await obs.managedInputIdentity?.(source);
    if (
      matches.length !== 1 ||
      (obs.managedInputIdentity && (!identity || matches[0]?.sourceUuid !== identity.uuid)) ||
      !objects(inputs.inputs).some(
        (item) =>
          item.inputName === source &&
          item.inputUuid === matches[0]?.sourceUuid &&
          item.inputKind === (source === OBS_CAPTURE_INPUT ? 'game_capture' : 'browser_source'),
      )
    )
      findings.push({
        code: 'source_missing',
        scene: scene.sceneName,
        message: `${scene.sceneName} 缺少制播来源。`,
      });
    else if (
      matches[0]?.sceneItemEnabled !== true &&
      !(
        hiddenHud &&
        scene.id === 'gameplay' &&
        source === scene.browserInput &&
        objects(scenes.scenes).some(
          (item) => item.sceneName === scene.sceneName && item.sceneUuid === hiddenHud.sceneUuid,
        ) &&
        objects(inputs.inputs).some(
          (item) => item.inputName === source && item.inputUuid === hiddenHud.inputUuid,
        ) &&
        items.find((item) => item.sourceName === source)?.sceneItemId === hiddenHud.itemId
      )
    )
      findings.push({
        code: 'source_disabled',
        scene: scene.sceneName,
        message: `${scene.sceneName} 的制播来源已关闭。`,
      });
  }
  if (scene.composition === 'gameplay_overlay') {
    const capture = items.find((item) => item.sourceName === OBS_CAPTURE_INPUT);
    const browser = items.find((item) => item.sourceName === scene.browserInput);
    if (capture && browser && !(Number(browser.sceneItemIndex) > Number(capture.sceneItemIndex)))
      findings.push({
        code: 'order_drift',
        scene: scene.sceneName,
        message: `${scene.sceneName} 图层顺序需要修复。`,
      });
  }
  for (const [source, expected] of sceneTransforms(scene)) {
    const item = items.find((candidate) => candidate.sourceName === source);
    if (!item || typeof item.sceneItemId !== 'number') continue;
    const measured = await obs.call('GetSceneItemTransform', {
      sceneName: scene.sceneName,
      sceneItemId: item.sceneItemId,
    });
    const transform = measured.sceneItemTransform as Record<string, unknown> | undefined;
    if (!transformMatches(transform, expected))
      findings.push({
        code: 'transform_drift',
        scene: scene.sceneName,
        message: `${scene.sceneName} 的来源位置或尺寸需要修复。`,
      });
  }
  if (!inputKinds.has(scene.browserInput) || conflicts.has(scene.browserInput)) return findings;
  if (inputKinds.get(scene.browserInput) !== 'browser_source') {
    findings.push({
      code: 'source_kind_conflict',
      scene: scene.sceneName,
      message: `${scene.sceneName} 来源名称与用户来源冲突。`,
    });
    return findings;
  }
  const actual = await obs.call('GetInputSettings', { inputName: scene.browserInput });
  const settings = actual.inputSettings as Record<string, unknown> | undefined;
  if (
    settings?.url !== scene.browserUrl ||
    settings.width !== OBS_WIDTH ||
    settings.height !== OBS_HEIGHT
  )
    findings.push({
      code: 'url_drift',
      scene: scene.sceneName,
      message: `${scene.sceneName} 浏览器源地址或画布尺寸需要修复。`,
    });

  return findings;
}

export async function checkObsConfiguration(
  obs: ObsRpc,
  baseUrl: string,
  hiddenHud: { sceneUuid: string; inputUuid: string; itemId: number } | null = null,
  observeInputs?: (inputs: unknown) => void,
  snapshot?: ObsInventorySnapshot,
): Promise<ObsFinding[]> {
  const desired = obsDesiredScenes(baseUrl);
  const findings: ObsFinding[] = [];
  const collections = await obs.call('GetSceneCollectionList');
  if (snapshot && typeof collections.currentSceneCollectionName === 'string')
    snapshot.collectionName = collections.currentSceneCollectionName;
  if (!collectionNames(collections.sceneCollections).includes(OBS_COLLECTION)) {
    findings.push({ code: 'collection_missing', message: '「Mizar 制播」场景集合尚未创建。' });
    return findings;
  }
  if (collections.currentSceneCollectionName !== OBS_COLLECTION) {
    findings.push({
      code: 'collection_inactive',
      message: '当前未使用 「Mizar 制播」场景集合。',
    });
    return findings;
  }
  if (obs.observeManagedResources && !(await obs.observeManagedResources()))
    return [
      {
        code: 'resource_identity_missing',
        message: '「Mizar 制播」集合尚未绑定本地记录，请执行自动配置以接管并补齐场景。',
      },
    ];
  if (obs.managedResourcesDrift && (await obs.managedResourcesDrift()))
    findings.push({
      code: 'managed_collection_drift',
      message: '专用场景集合需要核对或整理；待恢复的音频来源保持不变。',
    });
  const transitionKinds = new Set(
    objects((await obs.call('GetSceneTransitionList')).transitions).map(
      (item) => item.transitionKind,
    ),
  );
  if (!transitionKinds.has('fade_transition') || !transitionKinds.has('cut_transition'))
    findings.push({
      code: 'transition_missing',
      message: '「Mizar 制播」场景集合缺少淡化或直接切换转场，请在 OBS 中补齐。',
    });
  const video = await obs.call('GetVideoSettings');
  const fps = Number(video.fpsNumerator) / Number(video.fpsDenominator);
  if (
    video.baseWidth !== OBS_WIDTH ||
    video.baseHeight !== OBS_HEIGHT ||
    video.outputWidth !== OBS_WIDTH ||
    video.outputHeight !== OBS_HEIGHT ||
    Math.abs(fps - 60) > 0.01
  )
    findings.push({
      code: 'video_settings',
      message: 'OBS 画布、输出分辨率或帧率与 1920×1080 / 60fps 不一致；请手动检查视频设置。',
    });
  const scenes = await obs.call('GetSceneList');
  const inputs = await obs.call('GetInputList');
  if (snapshot) {
    if (Array.isArray(scenes.scenes)) snapshot.scenes = scenes.scenes as Record<string, unknown>[];
    if (Array.isArray(inputs.inputs)) snapshot.inputs = inputs.inputs as ObsInputRow[];
    snapshot.desiredSceneItems ??= new Map();
  }
  observeInputs?.(inputs.inputs);
  const conflicts = new Set((await obs.managedResourceConflicts?.()) ?? []);
  for (const scene of desired)
    findings.push(
      ...(await checkSceneVisual(obs, scene, scenes, inputs, conflicts, hiddenHud, snapshot)),
    );
  return findings;
}

export async function repairObsConfiguration(
  obs: ObsRpc,
  baseUrl: string,
  protection: ObsVisualProtection = {},
  options: {
    switchToWaiting?: boolean;
    hiddenHud?: { sceneUuid: string; inputUuid: string; itemId: number } | null;
    valid?: () => boolean;
  } = {},
): Promise<ObsFinding[]> {
  const desired = obsDesiredScenes(baseUrl);
  if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
    throw new Error('OBS 场景集合已改变，请在 OBS 中选择「Mizar 制播」后重新检查。');

  const live = options.switchToWaiting === true;
  const hiddenHud = options.hiddenHud ?? null;
  const waitingScene = desired[0]!;
  const [initialScenes, initialInputs, currentProgramRes, conflictsList, drift] = await Promise.all(
    [
      obs.call('GetSceneList'),
      obs.call('GetInputList'),
      obs.call('GetCurrentProgramScene'),
      obs.managedResourceConflicts?.() ?? Promise.resolve([]),
      live ? (obs.managedResourcesDrift?.() ?? Promise.resolve(false)) : Promise.resolve(false),
    ],
  );
  const conflicts = new Set(conflictsList);
  const perSceneFindings = new Map<string, ObsFinding[]>();
  if (live) {
    for (const scene of desired) {
      perSceneFindings.set(
        scene.id,
        await checkSceneVisual(obs, scene, initialScenes, initialInputs, conflicts, hiddenHud),
      );
    }
    const targetCount = desired.filter(
      (scene) => (perSceneFindings.get(scene.id)?.length ?? 0) > 0,
    ).length;
    if (targetCount === 0 && !drift) return checkObsConfiguration(obs, baseUrl, hiddenHud);
  }

  const blocked = new Set(
    live ? [] : ((await obs.normalizeManagedResources?.(obs, protection)) ?? []),
  );
  const scenes = live ? initialScenes : await obs.call('GetSceneList');
  const sceneNames = new Set(names(scenes.scenes, 'sceneName'));
  const inputs = live ? initialInputs : await obs.call('GetInputList');
  const inputKinds = new Map(
    objects(inputs.inputs).map((item) => [String(item.inputName), String(item.inputKind)]),
  );
  if (inputKinds.has(OBS_CAPTURE_INPUT) && inputKinds.get(OBS_CAPTURE_INPUT) !== 'game_capture')
    blocked.add(OBS_CAPTURE_INPUT);
  for (const scene of desired) {
    if (
      inputKinds.has(scene.browserInput) &&
      inputKinds.get(scene.browserInput) !== 'browser_source'
    )
      blocked.add(scene.browserInput);
  }

  let captureSynced = false;
  const syncCaptureSettings = async () => {
    if (
      captureSynced ||
      blocked.has(OBS_CAPTURE_INPUT) ||
      inputKinds.get(OBS_CAPTURE_INPUT) !== 'game_capture'
    )
      return;
    captureSynced = true;
    const [capture, target] = await Promise.all([
      obs.call('GetInputSettings', { inputName: OBS_CAPTURE_INPUT }),
      cs2CaptureWindow(obs),
    ]);
    const settings = capture.inputSettings as Record<string, unknown> | undefined;
    const windowMismatch = target.source === 'enumerated' && settings?.window !== target.window;
    if (settings?.capture_mode === 'window' && settings?.priority === 2 && !windowMismatch) return;
    await obs.call('SetInputSettings', {
      inputName: OBS_CAPTURE_INPUT,
      inputSettings: {
        capture_mode: 'window',
        ...(target.source === 'enumerated' ? { window: target.window } : {}),
        priority: 2,
        capture_cursor: false,
      },
      overlay: true,
    });
  };

  const repairSingleScene = async (scene: (typeof desired)[number]) => {
    if (blocked.has(scene.sceneName)) return;
    if (!sceneNames.has(scene.sceneName)) {
      await obs.call('CreateScene', { sceneName: scene.sceneName });
      sceneNames.add(scene.sceneName);
    }
    if (
      scene.composition === 'gameplay_overlay' &&
      !blocked.has(OBS_CAPTURE_INPUT) &&
      !inputKinds.has(OBS_CAPTURE_INPUT)
    ) {
      await obs.call('CreateInput', {
        sceneName: scene.sceneName,
        inputName: OBS_CAPTURE_INPUT,
        inputKind: 'game_capture',
        inputSettings: {
          capture_mode: 'window',
          window: CS2_WINDOW_FALLBACK,
          priority: 2,
          capture_cursor: false,
          capture_audio: false,
        },
        sceneItemEnabled: true,
      });
      inputKinds.set(OBS_CAPTURE_INPUT, 'game_capture');
      const target = await cs2CaptureWindow(obs);
      if (target.source === 'enumerated' && target.window !== CS2_WINDOW_FALLBACK)
        await obs.call('SetInputSettings', {
          inputName: OBS_CAPTURE_INPUT,
          inputSettings: { window: target.window },
          overlay: true,
        });
    }
    if (!blocked.has(scene.browserInput)) {
      if (!inputKinds.has(scene.browserInput)) {
        await obs.call('CreateInput', {
          sceneName: scene.sceneName,
          inputName: scene.browserInput,
          inputKind: 'browser_source',
          inputSettings: { url: scene.browserUrl, width: OBS_WIDTH, height: OBS_HEIGHT },
          sceneItemEnabled: true,
        });
        inputKinds.set(scene.browserInput, 'browser_source');
      } else {
        const settings = (await obs.call('GetInputSettings', { inputName: scene.browserInput }))
          .inputSettings as Record<string, unknown> | undefined;
        if (
          settings?.url !== scene.browserUrl ||
          settings.width !== OBS_WIDTH ||
          settings.height !== OBS_HEIGHT
        ) {
          await obs.call('SetInputSettings', {
            inputName: scene.browserInput,
            inputSettings: { url: scene.browserUrl, width: OBS_WIDTH, height: OBS_HEIGHT },
            overlay: false,
          });
        }
      }
    }
    let items = objects(
      (await obs.call('GetSceneItemList', { sceneName: scene.sceneName })).sceneItems,
    );
    let createdAny = false;
    for (const source of scene.sources) {
      if (blocked.has(source) || items.some((item) => item.sourceName === source)) continue;
      await obs.call('CreateSceneItem', {
        sceneName: scene.sceneName,
        sourceName: source,
        sceneItemEnabled: true,
      });
      createdAny = true;
    }
    if (createdAny)
      items = objects(
        (await obs.call('GetSceneItemList', { sceneName: scene.sceneName })).sceneItems,
      );
    for (const [source, transform] of sceneTransforms(scene)) {
      if (blocked.has(source)) continue;
      const item = items.find((candidate) => candidate.sourceName === source);
      if (!item) continue;
      const isProtected = Boolean(
        protection?.items?.some(
          (ref) =>
            ref.sceneName === scene.sceneName &&
            ref.sceneItemId === item.sceneItemId &&
            ref.sourceUuid === item.sourceUuid,
        ),
      );
      if (item.sceneItemEnabled === false && !isProtected)
        await obs.call('SetSceneItemEnabled', {
          sceneName: scene.sceneName,
          sceneItemId: item.sceneItemId,
          sceneItemEnabled: true,
        });
      const measured = (
        await obs.call('GetSceneItemTransform', {
          sceneName: scene.sceneName,
          sceneItemId: item.sceneItemId,
        })
      ).sceneItemTransform as Record<string, unknown> | undefined;
      if (!transformMatches(measured, transform))
        await obs.call('SetSceneItemTransform', {
          sceneName: scene.sceneName,
          sceneItemId: item.sceneItemId,
          sceneItemTransform: transform,
        });
      if (
        source === scene.browserInput &&
        scene.composition === 'gameplay_overlay' &&
        !isProtected
      ) {
        const captureItem = items.find((candidate) => candidate.sourceName === OBS_CAPTURE_INPUT);
        if (captureItem && !(Number(item.sceneItemIndex) > Number(captureItem.sceneItemIndex)))
          await obs.call('SetSceneItemIndex', {
            sceneName: scene.sceneName,
            sceneItemId: item.sceneItemId,
            sceneItemIndex: items.length - 1,
          });
      }
    }
  };

  if (live) {
    const targetScenes = desired.filter(
      (scene) => (perSceneFindings.get(scene.id)?.length ?? 0) > 0,
    );
    const allFindings = targetScenes.flatMap((scene) => perSceneFindings.get(scene.id) ?? []);
    const captureInputMissing = !inputKinds.has(OBS_CAPTURE_INPUT);
    const needsCaptureSettings =
      captureInputMissing || allFindings.some((f) => f.code === 'capture_drift');
    const currentProgramName =
      typeof currentProgramRes.currentProgramSceneName === 'string'
        ? currentProgramRes.currentProgramSceneName
        : undefined;
    const currentProgramUuid =
      typeof currentProgramRes.currentProgramSceneUuid === 'string'
        ? currentProgramRes.currentProgramSceneUuid
        : undefined;
    const currentDesired = currentProgramName
      ? desired.find((scene) => scene.sceneName === currentProgramName)
      : undefined;
    const currentNeedsRepair =
      currentDesired !== undefined && targetScenes.some((scene) => scene.id === currentDesired.id);
    const currentTouchesCapture =
      needsCaptureSettings && currentDesired?.composition === 'gameplay_overlay';
    const borrowWaiting =
      currentDesired !== undefined &&
      currentDesired.sceneName !== waitingScene.sceneName &&
      (currentNeedsRepair || drift || currentTouchesCapture) &&
      (perSceneFindings.get(waitingScene.id)?.length ?? 0) === 0;

    if (borrowWaiting) {
      await obs.call('SetCurrentProgramScene', { sceneName: waitingScene.sceneName });
      try {
        if (needsCaptureSettings) await syncCaptureSettings();
        if (currentNeedsRepair || currentTouchesCapture) await repairSingleScene(currentDesired);
        if (drift) await obs.pruneManagedResources?.(obs, protection, currentDesired.sceneName);
      } finally {
        if (options.valid?.() !== false) {
          const nowProgram = (await obs.call('GetCurrentProgramScene')).currentProgramSceneName;
          if (nowProgram === waitingScene.sceneName) {
            await obs.call(
              'SetCurrentProgramScene',
              currentProgramUuid
                ? { sceneUuid: currentProgramUuid }
                : { sceneName: currentProgramName! },
            );
          }
        }
      }
    }

    if (needsCaptureSettings) await syncCaptureSettings();
    for (const scene of targetScenes) {
      if (borrowWaiting && scene.id === currentDesired?.id) continue;
      await repairSingleScene(scene);
    }
    if (drift) await obs.pruneManagedResources?.(obs, protection);
  } else {
    await syncCaptureSettings();
    for (const scene of desired) await repairSingleScene(scene);
    await obs.pruneManagedResources?.(obs, protection);
  }

  return checkObsConfiguration(obs, baseUrl, hiddenHud);
}

export async function switchObsScene(
  obs: ObsRpc,
  sceneId: ProgramSceneId,
  baseUrl: string,
  options: ObsSceneSwitchOptions = { transition: { kind: 'cut', durationMs: 0 } },
) {
  const assertCurrent = () => {
    options.signal?.throwIfAborted();
    if (options.valid && !options.valid()) throw new Error('场景切换请求已失效。');
  };
  assertCurrent();
  const name = obsSceneName(sceneId);
  const collections = await obs.call('GetSceneCollectionList');
  if (collections.currentSceneCollectionName !== OBS_COLLECTION)
    throw new ObsVideoError('collection_inactive', '请先检查并修复 「Mizar 制播」场景集合。');
  const sceneList = await obs.call('GetSceneList');
  const desired = obsDesiredScenes(baseUrl).find((scene) => scene.id === sceneId)!;
  const findings = await checkSceneVisual(obs, desired, sceneList, await obs.call('GetInputList'));
  if (findings.length) throw new ObsVideoError('scene_target_unavailable', findings[0]!.message);
  // OBS emits no transition event when the requested scene is already on air.
  if (sceneList.currentProgramSceneName === name) {
    const progress = await obs.call('GetCurrentSceneTransitionCursor');
    assertCurrent();
    if (progress.transitionCursor === 1) return;
  }
  const transitions = objects((await obs.call('GetSceneTransitionList')).transitions);
  const transition = transitions.find(
    (item) => item.transitionKind === `${options.transition.kind}_transition`,
  );
  if (typeof transition?.transitionName !== 'string')
    throw new ObsVideoError(
      'scene_transition_missing',
      'OBS 缺少所需的切换或淡化转场，请检查场景集合。',
    );
  assertCurrent();
  await obs.call('SetSceneSceneTransitionOverride', {
    sceneName: name,
    transitionName: transition.transitionName,
    transitionDuration: options.transition.kind === 'fade' ? options.transition.durationMs : null,
  });
  assertCurrent();
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    let finished: Promise<void> | undefined;
    if (options.transition.kind === 'fade') {
      if (!obs.onTransitionVideoEnded) throw new Error('无法确认 OBS 转场完成。');
      finished = new Promise<void>((resolve) => {
        unsubscribe = obs.onTransitionVideoEnded!((transitionName) => {
          if (transitionName === transition.transitionName) resolve();
        });
        cancel = resolve;
        options.signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    await obs.call('SetCurrentProgramScene', { sceneName: name });
    assertCurrent();
    options.onStarted?.();
    let verifiedScene = false;
    if (finished) {
      const waitMs = Math.max(1500, options.transition.durationMs + 1000);
      const completed = await Promise.race([
        finished.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), waitMs);
        }),
      ]);
      if (!completed) {
        assertCurrent();
        const [sceneNow, cursorNow] = await Promise.all([
          obs.call('GetCurrentProgramScene'),
          obs.call('GetCurrentSceneTransitionCursor'),
        ]);
        assertCurrent();
        if (sceneNow.currentProgramSceneName !== name || cursorNow.transitionCursor !== 1)
          throw new Error('OBS 转场完成确认超时。');
        verifiedScene = true;
      }
    }
    if (!verifiedScene) {
      assertCurrent();
      const current = await obs.call('GetCurrentProgramScene');
      assertCurrent();
      if (current.currentProgramSceneName !== name) throw new Error('OBS 未切入目标场景。');
    }
    options.onCompleted?.();
  } finally {
    unsubscribe?.();
    if (timer) clearTimeout(timer);
    if (cancel) options.signal?.removeEventListener('abort', cancel);
  }
}

/** Align the explicit preparation target only while its original scene and lease remain valid. */
export async function alignPreparationScene(
  obs: ObsRpc,
  activeScene: () => ProgramSceneId,
  baseUrl: string,
  valid: () => boolean,
): Promise<void> {
  const target = activeScene();
  const initial = (await obs.call('GetCurrentProgramScene')).currentProgramSceneName;
  if (typeof initial !== 'string') throw new Error('OBS 当前场景状态未确认。');
  if (!valid() || activeScene() !== target) throw new Error('OBS 准备请求已失效，请重试。');
  if (initial === obsSceneName(target)) return;
  const stable: ObsRpc = {
    ...obs,
    call: async (type, data, onDispatch) => {
      if (type === 'SetCurrentProgramScene') {
        const current = (await obs.call('GetCurrentProgramScene')).currentProgramSceneName;
        if (current !== initial) throw new Error('OBS 当前场景已变化，请重试。');
      }
      if (!valid() || activeScene() !== target) throw new Error('OBS 准备请求已失效，请重试。');
      return obs.call(type, data, onDispatch);
    },
  };
  await switchObsScene(stable, target, baseUrl, {
    transition: { kind: 'cut', durationMs: 0 },
    valid,
  });
}
