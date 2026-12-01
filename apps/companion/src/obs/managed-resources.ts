import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { renameObsJournal } from './atomic-rename.js';
import { AUDIO_KINDS } from './audio.js';
import {
  OBS_CAPTURE_INPUT,
  OBS_COLLECTION,
  OBS_HEIGHT,
  OBS_WIDTH,
  obsDesiredScenes,
} from './desired-state.js';
import type {
  CollectionAdoptionMode,
  CollectionAdoptionPreview,
  ObsRpc,
  ObsVisualProtection,
} from './reconcile.js';
import { assertNoVideoOutput, ObsVideoError } from './video-transaction.js';

type Row = Record<string, unknown>;
const identitySchema = z.object({ uuid: z.string().min(1), kind: z.string().min(1) });
const registrySchema = z.object({
  endpoint: z.string().url(),
  instance: z.string().uuid(),
  collectionIdentity: z.string().uuid(),
  roles: z.record(z.string(), identitySchema),
  returnTo: z
    .object({ collection: z.string().min(1), sceneUuid: z.string().min(1) })
    .strict()
    .optional(),
});
type Registry = z.infer<typeof registrySchema>;
const rows = (value: unknown): Row[] => {
  if (!Array.isArray(value)) throw new Error('OBS 来源列表未确认。');
  return value as Row[];
};
const unconfirmed = (message = '无法确认 OBS 专用集合状态，请重试。') => new Error(message);

export class ObsOwnershipError extends ObsVideoError {
  constructor(
    message: string,
    readonly preview: CollectionAdoptionPreview,
  ) {
    super('collection_ownership_unconfirmed', message);
    this.name = 'ObsOwnershipError';
  }
}
const markerArgs = {
  realm: 'OBS_WEBSOCKET_DATA_REALM_GLOBAL',
  slotName: 'mizar.dedicated-collection.v1',
};

/** The collection is the ownership boundary. Roles only keep stable identities and fixed names. */
export class ManagedObsResources {
  private queue: Promise<unknown> = Promise.resolve();
  private initialization: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) {}
  async hasPendingReturn(): Promise<boolean> {
    return (await this.load()).some((item) => item.returnTo !== undefined);
  }
  private async load(): Promise<Registry[]> {
    try {
      return z.array(registrySchema).parse(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  private async save(
    registry: Registry,
    returnTo: 'preserve' | 'replace' = 'preserve',
    expectedIdentity = registry.collectionIdentity,
  ): Promise<void> {
    const task = this.queue.then(async () => {
      const all = await this.load();
      const previous = all.find((item) => item.endpoint === registry.endpoint);
      if (previous && previous.collectionIdentity !== expectedIdentity) throw unconfirmed();
      if (previous?.collectionIdentity === registry.collectionIdentity)
        registry.roles = { ...previous.roles, ...registry.roles };
      if (returnTo === 'preserve') registry.returnTo = previous?.returnTo;
      const next = all.filter((item) => item.endpoint !== registry.endpoint);
      next.push(structuredClone(registry));
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
        await renameObsJournal(temp, this.path);
      } finally {
        await rm(temp, { force: true });
      }
    });
    this.queue = task.catch(() => undefined);
    await task;
  }

  async bind(raw: ObsRpc, endpoint: string, baseUrl: string): Promise<ObsRpc> {
    const desired = obsDesiredScenes(baseUrl);
    const specs = new Map<string, string>([
      ...desired.flatMap((scene): [string, string][] => [
        [scene.sceneName, 'scene'],
        [scene.browserInput, 'browser_source'],
      ]),
      [OBS_CAPTURE_INPUT, 'game_capture'],
      ['禁选紧凑底栏', 'browser_source'],
      ['桌面声音', 'wasapi_output_capture'],
      ['麦克风', 'wasapi_input_capture'],
      ['游戏声音', 'wasapi_process_output_capture'],
      ['其他解说', 'wasapi_process_output_capture'],
      ['音乐', 'ffmpeg_source'],
      ['音效', 'ffmpeg_source'],
    ]);
    const saved = await this.load();
    let registry = saved.find((item) => item.endpoint === endpoint);
    const inventory = async () => ({
      inputs: rows((await raw.call('GetInputList')).inputs),
      scenes: rows((await raw.call('GetSceneList')).scenes),
    });
    const active = async () =>
      (await raw.call('GetSceneCollectionList')).currentSceneCollectionName === OBS_COLLECTION;
    const hasRegisteredIdentity = (item: Registry, inputs: Row[], scenes: Row[]) =>
      Object.values(item.roles).some((role) =>
        role.kind === 'scene'
          ? scenes.some((row) => row.sceneUuid === role.uuid)
          : inputs.some((row) => row.inputUuid === role.uuid && row.inputKind === role.kind),
      );
    // An address change can find the instance marker. The active UUID graph
    // still establishes collection ownership before any scoped write.
    if (!registry && saved.length) {
      const marker = (await raw.call('GetPersistentData', markerArgs)).slotValue;
      let matches = saved.filter((item) => item.instance === marker);
      if (matches.length && (await active())) {
        const { inputs, scenes } = await inventory();
        matches = matches.filter((item) => hasRegisteredIdentity(item, inputs, scenes));
      }
      registry = matches[0];
    }
    const identityEndpoint = registry?.endpoint ?? endpoint;
    const collectionGeneration = () => raw.observationContext?.().collectionGeneration;
    let proof: { registry: Registry; generation: number | undefined } | undefined;
    const confirmed = () =>
      proof !== undefined &&
      proof.registry === registry &&
      proof.generation === collectionGeneration();
    const confirm = (item: Registry, generation: number | undefined) => {
      if (generation !== collectionGeneration()) throw unconfirmed();
      proof = { registry: item, generation };
    };
    const inspect = async () => {
      if (proof) {
        if (!confirmed()) throw unconfirmed();
        return true;
      }
      const candidate = registry;
      if (!candidate) return false;
      const generation = collectionGeneration();
      if (!(await active())) return false;
      const marker = (await raw.call('GetPersistentData', markerArgs)).slotValue;
      if (!marker || marker !== candidate.instance) return false;
      const { inputs, scenes } = await inventory();
      if (!hasRegisteredIdentity(candidate, inputs, scenes)) return false;
      confirm(candidate, generation);
      return true;
    };
    let inspecting: Promise<boolean> | undefined;
    const observe = () =>
      (inspecting ??= inspect().finally(() => {
        inspecting = undefined;
      }));
    const verify = async () => {
      if (!(await observe())) throw unconfirmed();
    };
    const prepare = async (
      allowChange: boolean,
      writer: ObsRpc,
      dispatch: ObsRpc['call'],
      options?: { allowVideoOutput?: boolean; adopt?: CollectionAdoptionMode },
    ): Promise<{ registerOnly?: boolean }> => {
      registry = (await this.load()).find((item) => item.endpoint === identityEndpoint);
      proof = undefined;
      const allowVideoOutput = options?.allowVideoOutput === true;
      const adopt = options?.adopt;
      const originalGeneration = collectionGeneration();
      const collection = await raw.call('GetSceneCollectionList');
      if (
        typeof collection.currentSceneCollectionName !== 'string' ||
        !Array.isArray(collection.sceneCollections) ||
        !collection.sceneCollections.every((name) => typeof name === 'string')
      )
        throw unconfirmed();
      const original = collection.currentSceneCollectionName;
      const exists = collection.sceneCollections.includes(OBS_COLLECTION);
      if (!allowChange && (!exists || original !== OBS_COLLECTION)) throw unconfirmed();
      if (!allowVideoOutput || !exists || original !== OBS_COLLECTION)
        await assertNoVideoOutput(raw);
      const marker = (await raw.call('GetPersistentData', markerArgs)).slotValue;
      const validMarker =
        typeof marker === 'string' && z.string().uuid().safeParse(marker).success
          ? marker
          : undefined;
      let returnTo = registry?.returnTo;
      const saveReturn = allowChange && !returnTo && original !== OBS_COLLECTION;
      if (saveReturn) {
        const { currentProgramSceneUuid } = await raw.call('GetCurrentProgramScene');
        if (typeof currentProgramSceneUuid !== 'string' || !currentProgramSceneUuid)
          throw unconfirmed();
        returnTo = { collection: original, sceneUuid: currentProgramSceneUuid };
      }
      let switched = false;
      let savedReturn: Registry | undefined;
      const markSwitch = () => {
        if (originalGeneration !== collectionGeneration()) throw unconfirmed();
        switched = original !== OBS_COLLECTION;
      };
      try {
        if (!exists) {
          const previous = registry;
          const created: Registry = {
            endpoint: identityEndpoint,
            instance: previous?.instance ?? validMarker ?? randomUUID(),
            collectionIdentity: randomUUID(),
            roles: {},
            returnTo,
          };
          if (marker !== created.instance) {
            await assertNoVideoOutput(writer);
            await dispatch(
              'SetPersistentData',
              { ...markerArgs, slotValue: created.instance },
              () => {
                if (originalGeneration !== collectionGeneration()) throw unconfirmed();
              },
            );
          }
          await this.save(created, 'replace', previous?.collectionIdentity);
          registry = created;
          if (saveReturn) savedReturn = created;
          await assertNoVideoOutput(writer);
          await dispatch(
            'CreateSceneCollection',
            { sceneCollectionName: OBS_COLLECTION },
            markSwitch,
          );
          const generation = collectionGeneration();
          if (!(await active())) throw unconfirmed();
          const scenes = rows((await raw.call('GetSceneList')).scenes);
          const roles: Registry['roles'] = {};
          for (const [index, scene] of scenes.entries()) {
            if (typeof scene.sceneUuid !== 'string' || !scene.sceneUuid) throw unconfirmed();
            roles[`bootstrap:${index}`] = { uuid: scene.sceneUuid, kind: 'scene' };
          }
          if (!scenes.length || generation !== collectionGeneration()) throw unconfirmed();
          if ((await raw.call('GetPersistentData', markerArgs)).slotValue !== created.instance)
            throw unconfirmed();
          const registered = { ...created, roles };
          await this.save(registered, 'preserve');
          registry = registered;
          confirm(registered, generation);
          return {};
        }
        const previous = registry;
        if (
          original !== OBS_COLLECTION &&
          (!previous || previous.instance !== validMarker) &&
          !adopt
        ) {
          throw new ObsOwnershipError(
            'OBS 中已存在「Mizar 制播」场景集合，但无法核验归属（可能为个人集合或本地记录缺失）。请先确认接管范围后再继续。',
            {
              collectionName: OBS_COLLECTION,
              canInspectWithoutSwitch: false,
              canRegisterOnly: false,
              matchedRoles: [],
              missingRoles: [],
              conflicts: [],
              scenesToRemove: [],
              inputsToRemove: [],
            },
          );
        }
        const targetInstance = previous?.instance ?? validMarker ?? randomUUID();
        const baseRegistry: Registry = previous ?? {
          endpoint: identityEndpoint,
          instance: targetInstance,
          collectionIdentity: randomUUID(),
          roles: {},
        };
        if (original !== OBS_COLLECTION) {
          if (marker !== targetInstance) {
            await assertNoVideoOutput(writer);
            await dispatch(
              'SetPersistentData',
              { ...markerArgs, slotValue: targetInstance },
              () => {
                if (originalGeneration !== collectionGeneration()) throw unconfirmed();
              },
            );
          }
          if (saveReturn) {
            const withReturn: Registry = { ...baseRegistry, instance: targetInstance, returnTo };
            await this.save(withReturn, 'replace', previous?.collectionIdentity);
            registry = withReturn;
            savedReturn = withReturn;
          }
          await assertNoVideoOutput(writer);
          await dispatch(
            'SetCurrentSceneCollection',
            { sceneCollectionName: OBS_COLLECTION },
            markSwitch,
          );
        }
        const generation = collectionGeneration();
        if (!(await active())) throw unconfirmed();
        const { inputs, scenes } = await inventory();
        const verified = Boolean(
          previous &&
          previous.instance === validMarker &&
          hasRegisteredIdentity(previous, inputs, scenes),
        );
        const buildAdoptionPreview = (globals: Row[]): CollectionAdoptionPreview => {
          const matchedRoles: string[] = [];
          const conflicts: string[] = [];
          for (const [name, kind] of specs) {
            if (kind === 'scene') {
              if (
                scenes.some(
                  (row) =>
                    row.sceneName === name && typeof row.sceneUuid === 'string' && row.sceneUuid,
                )
              )
                matchedRoles.push(name);
              else if (inputs.some((row) => row.inputName === name)) conflicts.push(name);
            } else {
              const matched = inputs.some(
                (row) =>
                  row.inputName === name &&
                  typeof row.inputUuid === 'string' &&
                  row.inputUuid &&
                  (row.inputKind === kind ||
                    (audio.has(name) &&
                      typeof row.inputKind === 'string' &&
                      AUDIO_KINDS.has(row.inputKind))),
              );
              if (matched) matchedRoles.push(name);
              else if (
                inputs.some((row) => row.inputName === name) ||
                scenes.some((row) => row.sceneName === name)
              )
                conflicts.push(name);
            }
          }
          const requiredVisuals = new Set<string>([
            ...desired.flatMap((scene) => [scene.sceneName, scene.browserInput]),
            OBS_CAPTURE_INPUT,
          ]);
          const missingRoles = [...requiredVisuals].filter(
            (name) => !matchedRoles.includes(name) && !conflicts.includes(name),
          );
          const desiredSceneNames = new Set(desired.map((scene) => scene.sceneName));
          const scenesToRemove = scenes
            .map((row) => String(row.sceneName ?? ''))
            .filter((name) => name && !desiredSceneNames.has(name));
          const inputsToRemove = inputs
            .filter(
              (row) =>
                !globals.some((global) => global.inputUuid === row.inputUuid) &&
                !specs.has(String(row.inputName ?? '')),
            )
            .map((row) => String(row.inputName ?? ''))
            .filter(Boolean);
          return {
            collectionName: OBS_COLLECTION,
            canInspectWithoutSwitch: true,
            canRegisterOnly: missingRoles.length === 0 && conflicts.length === 0,
            matchedRoles,
            missingRoles,
            conflicts,
            scenesToRemove,
            inputsToRemove,
          };
        };
        if (!verified && !adopt) {
          const globals = await globalInputs().catch(() => []);
          const preview = buildAdoptionPreview(globals);
          throw new ObsOwnershipError(
            preview.canRegisterOnly
              ? '检测到「Mizar 制播」场景配置完整但缺少本地登记，请确认恢复登记或接管清理范围。'
              : 'OBS 中已存在同名「Mizar 制播」场景集合且无法核验归属，请先确认接管与清理范围，避免误删个人场景。',
            preview,
          );
        }
        if (!verified && adopt === 'register') {
          const globals = await globalInputs().catch(() => []);
          const preview = buildAdoptionPreview(globals);
          if (!preview.canRegisterOnly) {
            throw new ObsOwnershipError(
              '当前「Mizar 制播」缺少部分制播场景或来源，无法仅恢复登记，请确认接管并补齐或检查个人场景。',
              preview,
            );
          }
        }
        const nextRoles: Registry['roles'] = {};
        if (verified && previous) {
          for (const [name, role] of Object.entries(previous.roles)) {
            const alive =
              role.kind === 'scene'
                ? scenes.some((row) => row.sceneUuid === role.uuid)
                : inputs.some((row) => row.inputUuid === role.uuid && row.inputKind === role.kind);
            if (alive) nextRoles[name] = role;
          }
        }
        let matchedAny = false;
        for (const [name, kind] of specs) {
          if (kind === 'scene') {
            const scene = scenes.find(
              (row) => row.sceneName === name && typeof row.sceneUuid === 'string' && row.sceneUuid,
            );
            if (scene) {
              nextRoles[name] = { uuid: String(scene.sceneUuid), kind: 'scene' };
              matchedAny = true;
            }
          } else {
            const input = inputs.find(
              (row) =>
                row.inputName === name &&
                typeof row.inputUuid === 'string' &&
                row.inputUuid &&
                (row.inputKind === kind ||
                  (audio.has(name) &&
                    typeof row.inputKind === 'string' &&
                    AUDIO_KINDS.has(row.inputKind))),
            );
            if (input) {
              nextRoles[name] = { uuid: String(input.inputUuid), kind: String(input.inputKind) };
              matchedAny = true;
            }
          }
        }
        if (
          !verified &&
          adopt === 'takeover' &&
          !matchedAny &&
          Object.keys(nextRoles).length === 0
        ) {
          for (const [index, scene] of scenes.entries()) {
            if (typeof scene.sceneUuid !== 'string' || !scene.sceneUuid) throw unconfirmed();
            nextRoles[`bootstrap:${index}`] = { uuid: scene.sceneUuid, kind: 'scene' };
          }
        }
        if (original === OBS_COLLECTION && marker !== targetInstance) {
          await dispatch('SetPersistentData', { ...markerArgs, slotValue: targetInstance }, () => {
            if (generation !== collectionGeneration()) throw unconfirmed();
          });
        }
        const updated: Registry = {
          ...baseRegistry,
          instance: targetInstance,
          roles: nextRoles,
          returnTo: returnTo ?? previous?.returnTo,
        };
        await this.save(
          updated,
          saveReturn ? 'replace' : 'preserve',
          registry?.collectionIdentity ?? previous?.collectionIdentity,
        );
        registry = updated;
        confirm(updated, generation);
        return { registerOnly: !verified && adopt === 'register' };
      } catch (cause) {
        proof = undefined;
        if (switched || savedReturn) {
          try {
            const current = (await raw.call('GetSceneCollectionList')).currentSceneCollectionName;
            if (current !== original) {
              if (!switched || current !== OBS_COLLECTION) throw unconfirmed();
              await assertNoVideoOutput(writer);
              await dispatch('SetCurrentSceneCollection', { sceneCollectionName: original });
              if (
                (await raw.call('GetSceneCollectionList')).currentSceneCollectionName !== original
              )
                throw unconfirmed();
            }
            if (savedReturn) await this.save({ ...savedReturn, returnTo: undefined }, 'replace');
          } catch (recovery) {
            throw new AggregateError([cause], 'OBS 专用集合核验失败，无法安全返回原集合。', {
              cause: recovery,
            });
          }
        }
        throw cause;
      }
    };
    const globalInputs = async () => {
      const specials = await raw.call('GetSpecialInputs');
      const inputs = rows((await raw.call('GetInputList')).inputs);
      return Object.entries(specials)
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1])
        .map(([slot, name]) => {
          const input = inputs.find((row) => row.inputName === name);
          if (!input || typeof input.inputUuid !== 'string')
            throw new Error('OBS 全局音频身份未确认。');
          return { ...input, slot, inputName: String(input.inputName), inputUuid: input.inputUuid };
        });
    };
    const drift = async () => {
      await verify();
      const { inputs, scenes } = await inventory();
      for (const [name, kind] of specs) {
        if (audio.has(name)) continue;
        const role = registry!.roles[name];
        const row = (kind === 'scene' ? scenes : inputs).find(
          (item) => (item.sceneUuid ?? item.inputUuid) === role?.uuid,
        );
        const named = (kind === 'scene' ? scenes : inputs).find(
          (item) => (item.sceneName ?? item.inputName) === name,
        );
        if (
          (named && (named.sceneUuid ?? named.inputUuid) !== role?.uuid) ||
          (row &&
            ((row.sceneName ?? row.inputName) !== name ||
              (kind !== 'scene' && row.inputKind !== kind)))
        )
          return true;
      }
      for (const spec of desired) {
        const scene = scenes.find(
          (item) => item.sceneUuid === registry!.roles[spec.sceneName]?.uuid,
        );
        if (!scene) continue;
        const seen = new Set<unknown>();
        for (const item of rows(
          (await raw.call('GetSceneItemList', { sceneUuid: scene.sceneUuid })).sceneItems,
        )) {
          if (!visualName(String(item.sourceName))) continue;
          if (seen.has(item.sourceUuid) || !allowedItem(spec.id, String(item.sourceName)))
            return true;
          seen.add(item.sourceUuid);
        }
      }
      return false;
    };
    const audio = new Set(['桌面声音', '麦克风', '游戏声音', '其他解说', '音乐', '音效']);
    const visualName = (name: string) => specs.has(name) && !audio.has(name);
    const allowedItem = (id: string, name: string) => {
      const scene = desired.find((value) => value.id === id)!;
      return (
        scene.sources.includes(name) ||
        audio.has(name) ||
        (id === 'gameplay' && name === '禁选紧凑底栏')
      );
    };
    const retainsProtectedInput = (item: Row, sourceUuids: ReadonlySet<string>) =>
      sourceUuids.has(String(item.sourceUuid)) ||
      // A nested reference can be the last owner of a selected audio input.
      (sourceUuids.size > 0 &&
        (item.isGroup === true || item.sourceType === 'OBS_SOURCE_TYPE_SCENE'));
    const normalize = async (
      writer: ObsRpc,
      visualsOnly = false,
      protection: ObsVisualProtection = {},
      options: { allowVideoOutput?: boolean } = {},
    ) => {
      if (!options.allowVideoOutput) await assertNoVideoOutput(raw);
      await verify();
      const protectedSources = new Set(protection.sourceUuids);
      const globals = visualsOnly ? [] : await globalInputs();
      // OBS has no SetSpecialInputs request. Silence collection-local globals
      // and monitoring, then verify rather than claiming RemoveInput detached them.
      for (const input of visualsOnly ? [] : globals) {
        const names: Record<string, string> = {
          desktop1: '全局桌面主路（已停用）',
          desktop2: '全局桌面辅路（已停用）',
          mic1: '全局麦克风主路（已停用）',
          mic2: '全局麦克风辅路（已停用）',
          mic3: '全局麦克风备用（已停用）',
          mic4: '全局麦克风扩展（已停用）',
        };
        const name = names[input.slot];
        if (!name) throw new Error('OBS 全局音频通道未确认。');
        const collision = rows((await raw.call('GetInputList')).inputs).find(
          (row) => row.inputName === name && row.inputUuid !== input.inputUuid,
        );
        if (collision && protectedSources.has(String(collision.inputUuid)))
          throw new ObsVideoError(
            'audio_resource_conflict',
            '音频恢复仍持有同名来源，请先核对并恢复该音频来源。',
          );
        if (collision) await writer.call('RemoveInput', { inputUuid: collision.inputUuid });
        if (input.inputName !== name)
          await writer.call('SetInputName', { inputUuid: input.inputUuid, newInputName: name });
        await writer.call('SetInputMute', { inputUuid: input.inputUuid, inputMuted: true });
        await writer.call('SetInputAudioMonitorType', {
          inputUuid: input.inputUuid,
          monitorType: 'OBS_MONITORING_TYPE_NONE',
        });
      }
      // Keep an initial scene until the real scenes exist, so there is always a
      // durable identity anchor and OBS never has to remove its final scene.
      const blocked: string[] = [];
      let listed = await inventory();
      for (const [name, kind] of specs) {
        if (visualsOnly && audio.has(name)) continue;
        const role = registry!.roles[name];
        const candidates = kind === 'scene' ? listed.scenes : listed.inputs;
        const found =
          role &&
          candidates.find(
            (row) => (kind === 'scene' ? row.sceneUuid : row.inputUuid) === role.uuid,
          );
        const collision = [...listed.inputs, ...listed.scenes].find(
          (row) =>
            (row.inputName ?? row.sceneName) === name &&
            (row.inputUuid ?? row.sceneUuid) !== role?.uuid,
        );
        if (
          collision &&
          (protectedSources.has(String(collision.inputUuid ?? collision.sceneUuid)) ||
            (visualsOnly &&
              (collision.sceneUuid ||
                !['browser_source', 'game_capture'].includes(String(collision.inputKind)))) ||
            (collision.sceneUuid &&
              protectedSources.size > 0 &&
              rows(
                (await raw.call('GetSceneItemList', { sceneUuid: collision.sceneUuid })).sceneItems,
              ).some((item) => retainsProtectedInput(item, protectedSources))))
        ) {
          blocked.push(name);
          continue;
        }
        const removeCollision =
          collision && !globals.some((input) => input.inputUuid === collision.inputUuid);
        if (removeCollision)
          await writer.call(
            collision.sceneUuid ? 'RemoveScene' : 'RemoveInput',
            collision.sceneUuid
              ? { sceneUuid: collision.sceneUuid }
              : { inputUuid: collision.inputUuid },
          );
        const nameField = kind === 'scene' ? 'sceneName' : 'inputName';
        const renameRole = found && found[nameField] !== name;
        if (renameRole)
          await writer.call(
            kind === 'scene' ? 'SetSceneName' : 'SetInputName',
            kind === 'scene'
              ? { sceneUuid: role!.uuid, newSceneName: name }
              : { inputUuid: role!.uuid, newInputName: name },
          );
        if (found && name === '禁选紧凑底栏')
          await writer.call('SetInputSettings', {
            inputUuid: role!.uuid,
            inputSettings: {
              url: new URL('/program/bp-compact', baseUrl).toString(),
              width: OBS_WIDTH,
              height: OBS_HEIGHT,
            },
            overlay: false,
          });
        if (found && (kind === 'browser_source' || (!visualsOnly && kind === 'game_capture'))) {
          const filters = rows(
            (await raw.call('GetSourceFilterList', { sourceUuid: role!.uuid })).filters,
          );
          for (const filter of filters)
            await writer.call('RemoveSourceFilter', {
              sourceUuid: role!.uuid,
              filterName: filter.filterName,
            });
        }
        if (removeCollision || renameRole) listed = await inventory();
      }
      return blocked;
    };
    const prune = async (
      writer: ObsRpc,
      visualsOnly = false,
      protection: ObsVisualProtection = {},
      options: { allowVideoOutput?: boolean } = {},
    ) => {
      if (!options.allowVideoOutput) await assertNoVideoOutput(raw);
      await verify();
      const protectedSources = new Set(protection.sourceUuids);
      const globals = visualsOnly ? [] : await globalInputs();
      const { inputs, scenes } = await inventory();
      const audioRoles = visualsOnly
        ? []
        : Object.values(registry!.roles).filter(
            ({ uuid, kind }) =>
              AUDIO_KINDS.has(kind) && inputs.some((input) => input.inputUuid === uuid),
          );
      if (audioRoles.length) {
        const sceneUuid = registry!.roles[desired[0]!.sceneName]?.uuid;
        if (!sceneUuid) throw unconfirmed();
        const waiting = rows((await raw.call('GetSceneItemList', { sceneUuid })).sceneItems);
        for (const { uuid } of audioRoles)
          if (!waiting.some((item) => item.sourceUuid === uuid))
            await writer.call('CreateSceneItem', {
              sceneUuid,
              sourceUuid: uuid,
              sceneItemEnabled: false,
            });
      }
      for (const scene of scenes) {
        const wanted = desired.find(
          (value) => registry!.roles[value.sceneName]?.uuid === scene.sceneUuid,
        );
        if (!wanted) {
          if (visualsOnly) continue;
          const items = rows(
            (await raw.call('GetSceneItemList', { sceneUuid: scene.sceneUuid })).sceneItems,
          );
          if (
            protectedSources.has(String(scene.sceneUuid)) ||
            items.some((item) => retainsProtectedInput(item, protectedSources))
          )
            continue;
          if (
            (await raw.call('GetCurrentProgramScene')).currentProgramSceneUuid === scene.sceneUuid
          ) {
            // OBS would choose its own replacement and report an unexpected program change.
            const waiting = registry!.roles[desired[0]!.sceneName]?.uuid;
            if (!waiting || !scenes.some((item) => item.sceneUuid === waiting)) throw unconfirmed();
            await writer.call('SetCurrentProgramScene', { sceneUuid: waiting });
            if ((await raw.call('GetCurrentProgramScene')).currentProgramSceneUuid !== waiting)
              throw unconfirmed();
          }
          await writer.call('RemoveScene', { sceneUuid: scene.sceneUuid });
          continue;
        }
        const seen = new Set<unknown>();
        for (const item of rows(
          (await raw.call('GetSceneItemList', { sceneUuid: scene.sceneUuid })).sceneItems,
        )) {
          // Layout belongs to the visual target even when audio recovery still owns
          // enable/monitor/source lifetime. Never repair an unregistered namesake.
          const role = registry!.roles[String(item.sourceName)];
          if (
            ['音乐', '音效'].includes(String(item.sourceName)) &&
            role?.kind === 'ffmpeg_source' &&
            role.uuid === item.sourceUuid
          )
            await writer.call('SetSceneItemTransform', {
              sceneUuid: scene.sceneUuid,
              sceneItemId: item.sceneItemId,
              sceneItemTransform: { boundsType: 'OBS_BOUNDS_NONE', scaleX: 0, scaleY: 0 },
            });
          if (visualsOnly && !visualName(String(item.sourceName))) continue;
          if (
            retainsProtectedInput(item, protectedSources) ||
            protection.items?.some(
              (ref) =>
                ref.sceneName === wanted.sceneName &&
                ref.sceneItemId === item.sceneItemId &&
                ref.sourceUuid === item.sourceUuid,
            )
          )
            continue;
          if (
            seen.has(item.sourceUuid) ||
            !allowedItem(wanted.id, String(item.sourceName)) ||
            globals.some((input) => input.inputUuid === item.sourceUuid)
          )
            await writer.call('RemoveSceneItem', {
              sceneUuid: scene.sceneUuid,
              sceneItemId: item.sceneItemId,
            });
          else {
            seen.add(item.sourceUuid);
            if (item.sourceName === '禁选紧凑底栏')
              await writer.call('SetSceneItemEnabled', {
                sceneUuid: scene.sceneUuid,
                sceneItemId: item.sceneItemId,
                sceneItemEnabled: false,
              });
          }
        }
      }
      // Removing a final scene reference may already destroy its input.
      for (const input of visualsOnly ? [] : (await inventory()).inputs) {
        if (
          globals.some((global) => global.inputUuid === input.inputUuid) ||
          protectedSources.has(String(input.inputUuid))
        )
          continue;
        if (
          ![...specs].some(
            ([name, kind]) => kind !== 'scene' && registry!.roles[name]?.uuid === input.inputUuid,
          )
        )
          await writer.call('RemoveInput', { inputUuid: input.inputUuid });
      }
    };
    const scoped = (
      beforeMutation?: () => void,
      exclusive?: (send: () => Promise<Row>) => Promise<Row>,
    ): ObsRpc => {
      const dispatch: ObsRpc['call'] = (type, data, onDispatch) => {
        const mutating = /^(Create|Set|Remove|Press|Trigger)/.test(type);
        const send = () => {
          if (mutating) beforeMutation?.();
          if (!raw.reportsDispatch) onDispatch?.();
          return raw.call(type, data, onDispatch);
        };
        return mutating && exclusive ? exclusive(send) : send();
      };
      return {
        ...raw,
        reportsDispatch: true,
        identityEndpoint,
        withMutationGuard: (guard, dispatch) =>
          scoped(() => {
            beforeMutation?.();
            guard();
          }, dispatch ?? exclusive),
        observeManagedResources: observe,
        prepareManagedCollection: (allowChange, writer, options) => {
          const task = this.initialization.then(() =>
            prepare(allowChange, writer, dispatch, options),
          );
          this.initialization = task.catch(() => undefined);
          return task;
        },
        activateManagedCollection: async () => {
          registry = (await this.load()).find((item) => item.endpoint === identityEndpoint);
          proof = undefined;
          if (!registry?.returnTo) throw unconfirmed();
          if (!(await active())) {
            // Reuse the prepared collection's verification and rollback boundary.
            await prepare(true, raw, dispatch);
            return;
          }
          await verify();
        },
        restoreManagedCollection: async () => {
          proof = undefined;
          registry = (await this.load()).find((item) => item.endpoint === identityEndpoint);
          const target = registry?.returnTo;
          if (!registry || !target) return;
          const marker = (await raw.call('GetPersistentData', markerArgs)).slotValue;
          if (!marker || marker !== registry.instance)
            throw new Error(
              '当前连接的 OBS 实例与恢复记录不匹配，恢复记录已保留，未切换场景集合。',
            );
          const collection = await raw.call('GetSceneCollectionList');
          if (
            !Array.isArray(collection.sceneCollections) ||
            !collection.sceneCollections.includes(target.collection)
          )
            throw new Error('OBS 原场景集合已不存在，恢复记录已保留。');
          if (collection.currentSceneCollectionName !== target.collection) {
            await assertNoVideoOutput(raw);
            await dispatch('SetCurrentSceneCollection', { sceneCollectionName: target.collection });
          }
          if (
            (await raw.call('GetSceneCollectionList')).currentSceneCollectionName !==
            target.collection
          )
            throw unconfirmed();
          const scenes = rows((await raw.call('GetSceneList')).scenes);
          if (!scenes.some((scene) => scene.sceneUuid === target.sceneUuid))
            throw new Error('OBS 原节目场景已不存在，恢复记录已保留。');
          if (
            (await raw.call('GetCurrentProgramScene')).currentProgramSceneUuid !== target.sceneUuid
          )
            await dispatch('SetCurrentProgramScene', { sceneUuid: target.sceneUuid });
          if (
            (await raw.call('GetSceneCollectionList')).currentSceneCollectionName !==
              target.collection ||
            (await raw.call('GetCurrentProgramScene')).currentProgramSceneUuid !== target.sceneUuid
          )
            throw new Error('OBS 原节目场景恢复未确认。');
          beforeMutation?.();
          delete registry.returnTo;
          await this.save(registry, 'replace');
        },
        managedResourcesDrift: drift,
        managedResourceConflicts: async () => {
          await verify();
          const { inputs, scenes } = await inventory();
          return [...specs]
            .filter(([name, kind]) => {
              if (audio.has(name)) return false;
              const named = (kind === 'scene' ? scenes : inputs).find(
                (row) => (row.sceneName ?? row.inputName) === name,
              );
              return named && (named.sceneUuid ?? named.inputUuid) !== registry!.roles[name]?.uuid;
            })
            .map(([name]) => name);
        },
        normalizeManagedResources: (writer, protection, options) =>
          normalize(writer, true, protection, options),
        pruneManagedResources: (writer, protection, options) =>
          prune(writer, true, protection, options),
        reconcileManagedAudioResources: async (writer, protection, options) => {
          if ((await normalize(writer, false, protection, options)).length)
            throw new ObsVideoError(
              'audio_resource_conflict',
              '音频恢复仍持有同名来源，请先核对并恢复该音频来源。',
            );
          await prune(writer, false, protection, options);
        },
        managedInputIdentity: async (name) => {
          await verify();
          const role = registry!.roles[name];
          return role ? { uuid: role.uuid, kind: role.kind } : null;
        },
        ownershipScope: async () => {
          await verify();
          return `${identityEndpoint}|${OBS_COLLECTION}|${registry!.instance}|${registry!.collectionIdentity}`;
        },
        call: async (type, args, onDispatch) => {
          const mutating = /^(Create|Set|Remove|Press|Trigger)/.test(type);
          if (!/Scene|Input|Source|Filter/.test(type) || type === 'GetSceneCollectionList') {
            return dispatch(type, args, onDispatch);
          }
          if (mutating) await verify();
          let data = args;
          if (mutating) {
            data = { ...data };
            for (const prefix of ['scene', 'input', 'source']) {
              if (
                (prefix === 'input' && ['CreateInput', 'SetInputName'].includes(type)) ||
                (prefix === 'scene' && ['CreateScene', 'SetSceneName'].includes(type))
              )
                continue;
              const key = `${prefix}Name`;
              const role =
                typeof data[key] === 'string' ? registry?.roles[data[key] as string] : undefined;
              if (role) {
                data[`${prefix}Uuid`] = role.uuid;
                delete data[key];
              }
            }
          }
          const result = await dispatch(type, data, () => {
            if (mutating && !confirmed()) throw unconfirmed();
            onDispatch?.();
          });
          if (type === 'CreateScene' || type === 'CreateInput') {
            const name = String(type === 'CreateScene' ? args?.sceneName : args?.inputName);
            const kind =
              type === 'CreateInput' && audio.has(name) ? String(data?.inputKind) : specs.get(name);
            const uuid = result[type === 'CreateScene' ? 'sceneUuid' : 'inputUuid'];
            if (!kind || typeof uuid !== 'string' || !confirmed()) throw unconfirmed();
            registry!.roles[name] = { uuid, kind };
            await this.save(registry!);
          }
          return result;
        },
      };
    };
    return scoped();
  }
}
