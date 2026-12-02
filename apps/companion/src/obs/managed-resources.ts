import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { renameObsJournal } from './atomic-rename.js';
import { AUDIO_KINDS } from './audio.js';
import { OBS_CAPTURE_INPUT, OBS_COLLECTION, obsDesiredScenes } from './desired-state.js';
import type { ObsRpc, ObsVisualProtection } from './reconcile.js';
import { assertNoVideoOutput, ObsVideoError } from './video-transaction.js';

type Row = Record<string, unknown>;
const identitySchema = z.object({ uuid: z.string().min(1), kind: z.string().min(1) });
const registrySchema = z.object({
  endpoint: z.string().url(),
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
const audioNames = new Set(['桌面声音', '麦克风', '游戏声音', '其他解说', '音乐', '音效']);

/** Single-record per-endpoint ownership for the dedicated Mizar OBS collection. */
export class ManagedObsResources {
  private queue: Promise<unknown> = Promise.resolve();
  private initialization: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) {}

  async hasPendingReturn(): Promise<boolean> {
    return Object.values(await this.load()).some((item) => item.returnTo !== undefined);
  }

  private async load(): Promise<Record<string, Registry>> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (Array.isArray(parsed)) {
        const migrated: Record<string, Registry> = {};
        for (const item of parsed) {
          const res = registrySchema.safeParse(item);
          if (res.success && !migrated[res.data.endpoint]) migrated[res.data.endpoint] = res.data;
        }
        return migrated;
      }
      return z.record(z.string(), registrySchema).parse(parsed);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  }

  private async save(registry: Registry): Promise<void> {
    const task = this.queue.then(async () => {
      const all = await this.load();
      all[registry.endpoint] = structuredClone(registry);
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify(all), { flag: 'wx', mode: 0o600, flush: true });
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
    let registry = (await this.load())[endpoint];
    const inventory = async () => ({
      inputs: rows((await raw.call('GetInputList')).inputs),
      scenes: rows((await raw.call('GetSceneList')).scenes),
    });
    const active = async () =>
      (await raw.call('GetSceneCollectionList')).currentSceneCollectionName === OBS_COLLECTION;
    const hasRegisteredIdentity = (item: Registry | undefined, inputs: Row[], scenes: Row[]) =>
      Boolean(
        item &&
        Object.values(item.roles).some((role) =>
          role.kind === 'scene'
            ? scenes.some((row) => row.sceneUuid === role.uuid)
            : inputs.some((row) => row.inputUuid === role.uuid && row.inputKind === role.kind),
        ),
      );
    const verify = async () => {
      if (!(await active())) throw unconfirmed();
    };
    const scanRoles = (inputs: Row[], scenes: Row[]): Registry['roles'] => {
      const roles: Registry['roles'] = {};
      for (const [name, kind] of specs) {
        if (kind === 'scene') {
          const scene = scenes.find(
            (row) => row.sceneName === name && typeof row.sceneUuid === 'string' && row.sceneUuid,
          );
          if (scene) roles[name] = { uuid: String(scene.sceneUuid), kind: 'scene' };
        } else {
          const input = inputs.find(
            (row) =>
              row.inputName === name &&
              typeof row.inputUuid === 'string' &&
              row.inputUuid &&
              (row.inputKind === kind ||
                (audioNames.has(name) &&
                  typeof row.inputKind === 'string' &&
                  AUDIO_KINDS.has(row.inputKind))),
          );
          if (input) roles[name] = { uuid: String(input.inputUuid), kind: String(input.inputKind) };
        }
      }
      return roles;
    };

    const prepare = async (
      allowChange: boolean,
      writer: ObsRpc,
      dispatch: ObsRpc['call'],
      guardVideoOutputs = true,
    ): Promise<void> => {
      const saved = (await this.load())[endpoint];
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
      if (guardVideoOutputs && (!exists || original !== OBS_COLLECTION))
        await assertNoVideoOutput(raw);

      let returnTo = saved?.returnTo;
      const saveReturn = allowChange && !returnTo && original !== OBS_COLLECTION;
      if (saveReturn) {
        const { currentProgramSceneUuid } = await raw.call('GetCurrentProgramScene');
        if (typeof currentProgramSceneUuid !== 'string' || !currentProgramSceneUuid)
          throw unconfirmed();
        returnTo = { collection: original, sceneUuid: currentProgramSceneUuid };
      }
      const base: Registry = { endpoint, roles: saved?.roles ?? {}, returnTo };
      let switched = false;
      try {
        if (!exists || original !== OBS_COLLECTION) {
          if (saveReturn) {
            await this.save(base);
            registry = base;
          }
          if (guardVideoOutputs) await assertNoVideoOutput(writer);
          await dispatch(
            exists ? 'SetCurrentSceneCollection' : 'CreateSceneCollection',
            { sceneCollectionName: OBS_COLLECTION },
            () => {
              switched = true;
            },
          );
        }
        if (!(await active())) throw unconfirmed();
        const { inputs, scenes } = await inventory();
        const updated: Registry = { ...base, roles: scanRoles(inputs, scenes) };
        await this.save(updated);
        registry = updated;
      } catch (cause) {
        if (switched || saveReturn) {
          try {
            const current = (await raw.call('GetSceneCollectionList')).currentSceneCollectionName;
            if (current !== original && switched && current === OBS_COLLECTION) {
              if (guardVideoOutputs) await assertNoVideoOutput(writer);
              await dispatch('SetCurrentSceneCollection', { sceneCollectionName: original });
            }
            if (
              (await raw.call('GetSceneCollectionList')).currentSceneCollectionName === original
            ) {
              if (saveReturn) await this.save({ ...base, returnTo: undefined });
            }
          } catch {
            // Preserve persisted returnTo on recovery failure so restoreManagedCollection can recover.
          }
        }
        throw cause;
      }
    };

    const visualName = (name: string) => specs.has(name) && !audioNames.has(name);
    const allowedItem = (id: string, name: string) => {
      const scene = desired.find((value) => value.id === id)!;
      return (
        scene.sources.includes(name) ||
        audioNames.has(name) ||
        (id === 'gameplay' && name === '禁选紧凑底栏')
      );
    };
    const retainsProtectedInput = (item: Row, sourceUuids: ReadonlySet<string>) =>
      sourceUuids.has(String(item.sourceUuid)) ||
      (sourceUuids.size > 0 &&
        (item.isGroup === true || item.sourceType === 'OBS_SOURCE_TYPE_SCENE'));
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

    const normalize = async (writer: ObsRpc) => {
      await verify();
      const globals = await globalInputs();
      for (const input of globals) {
        await writer.call('SetInputMute', { inputUuid: input.inputUuid, inputMuted: true });
        await writer.call('SetInputAudioMonitorType', {
          inputUuid: input.inputUuid,
          monitorType: 'OBS_MONITORING_TYPE_NONE',
        });
      }
      const blocked: string[] = [];
      const listed = await inventory();
      for (const [name] of specs) {
        const role = registry?.roles[name];
        const collision = [...listed.inputs, ...listed.scenes].find(
          (row) =>
            (row.inputName ?? row.sceneName) === name &&
            (row.inputUuid ?? row.sceneUuid) !== role?.uuid,
        );
        if (collision) blocked.push(name);
      }
      return blocked;
    };

    const prune = async (
      writer: ObsRpc,
      visualsOnly = false,
      protection: ObsVisualProtection = {},
    ) => {
      await verify();
      const protectedSources = new Set(protection.sourceUuids);
      const { inputs, scenes } = await inventory();
      const roles = registry?.roles ?? {};
      const managedRoleUuids = new Set(Object.values(roles).map((r) => r.uuid));
      const audioRoles = visualsOnly
        ? []
        : Object.values(roles).filter(
            ({ uuid, kind }) =>
              AUDIO_KINDS.has(kind) && inputs.some((input) => input.inputUuid === uuid),
          );
      if (audioRoles.length) {
        const sceneUuid = roles[desired[0]!.sceneName]?.uuid;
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
          (value) =>
            roles[value.sceneName]?.uuid === scene.sceneUuid || value.sceneName === scene.sceneName,
        );
        if (!wanted) continue;
        const seen = new Set<unknown>();
        for (const item of rows(
          (await raw.call('GetSceneItemList', { sceneUuid: scene.sceneUuid })).sceneItems,
        )) {
          const role = roles[String(item.sourceName)];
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
          const duplicateManaged =
            managedRoleUuids.has(String(item.sourceUuid)) && seen.has(item.sourceUuid);
          if (
            duplicateManaged ||
            (role &&
              role.uuid === item.sourceUuid &&
              !allowedItem(wanted.id, String(item.sourceName)))
          )
            await writer.call('RemoveSceneItem', {
              sceneUuid: scene.sceneUuid,
              sceneItemId: item.sceneItemId,
            });
          else {
            if (managedRoleUuids.has(String(item.sourceUuid))) seen.add(item.sourceUuid);
            if (
              item.sourceName === '禁选紧凑底栏' &&
              !protection.items?.some((ref) => ref.sceneName === wanted.sceneName)
            )
              await writer.call('SetSceneItemEnabled', {
                sceneUuid: scene.sceneUuid,
                sceneItemId: item.sceneItemId,
                sceneItemEnabled: false,
              });
          }
        }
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
        identityEndpoint: endpoint,
        withMutationGuard: (guard, customDispatch) =>
          scoped(() => {
            beforeMutation?.();
            guard();
          }, customDispatch ?? exclusive),
        observeManagedResources: async () => {
          if (!(await active())) return false;
          const { inputs, scenes } = await inventory();
          return hasRegisteredIdentity(registry, inputs, scenes);
        },
        prepareManagedCollection: (allowChange, writer, guardVideoOutputs) => {
          const task = this.initialization.then(() =>
            prepare(allowChange, writer, dispatch, guardVideoOutputs),
          );
          this.initialization = task.catch(() => undefined);
          return task;
        },
        resetManagedCollection: async (writer) => {
          await verify();
          const { scenes } = await inventory();
          const waiting = desired[0]!.sceneName;
          const kept = scenes.find((scene) => scene.sceneName === waiting);
          const sceneUuid =
            kept?.sceneUuid ?? (await writer.call('CreateScene', { sceneName: waiting })).sceneUuid;
          if (typeof sceneUuid !== 'string') throw unconfirmed();
          if ((await raw.call('GetCurrentProgramScene')).currentProgramSceneUuid !== sceneUuid)
            await writer.call('SetCurrentProgramScene', { sceneUuid });
          for (const scene of scenes)
            if (scene.sceneUuid !== sceneUuid)
              await writer.call('RemoveScene', { sceneUuid: scene.sceneUuid });
          for (const item of rows((await raw.call('GetSceneItemList', { sceneUuid })).sceneItems))
            await writer.call('RemoveSceneItem', { sceneUuid, sceneItemId: item.sceneItemId });
          for (const filter of rows(
            (await raw.call('GetSourceFilterList', { sourceUuid: sceneUuid })).filters,
          ))
            await writer.call('RemoveSourceFilter', {
              sourceUuid: sceneUuid,
              filterName: filter.filterName,
            });
          const globals = new Set(Object.values(await raw.call('GetSpecialInputs')));
          for (const input of rows((await raw.call('GetInputList')).inputs))
            if (!globals.has(input.inputName))
              await writer.call('RemoveInput', { inputUuid: input.inputUuid });
          const remaining = await inventory();
          registry = {
            endpoint,
            returnTo: registry?.returnTo,
            roles: scanRoles(remaining.inputs, remaining.scenes),
          };
          await this.save(registry);
        },
        activateManagedCollection: async () => {
          registry = (await this.load())[endpoint];
          if (!registry?.returnTo) throw unconfirmed();
          if (!(await active())) {
            await prepare(true, raw, dispatch);
            return;
          }
          await verify();
        },
        restoreManagedCollection: async () => {
          const currentRegistry = (await this.load())[endpoint];
          if (!currentRegistry?.returnTo) return;
          const target = currentRegistry.returnTo;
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
          const cleared: Registry = { ...currentRegistry };
          delete cleared.returnTo;
          await this.save(cleared);
          registry = cleared;
        },
        managedResourcesDrift: async () => {
          await verify();
          const { inputs, scenes } = await inventory();
          const roles = registry?.roles ?? {};
          const managedRoleUuids = new Set(Object.values(roles).map((r) => r.uuid));
          for (const [name, kind] of specs) {
            if (audioNames.has(name)) continue;
            const role = roles[name];
            const named = (kind === 'scene' ? scenes : inputs).find(
              (row) => (row.sceneName ?? row.inputName) === name,
            );
            if (named && (named.sceneUuid ?? named.inputUuid) !== role?.uuid) return true;
          }
          for (const spec of desired) {
            const scene = scenes.find((item) => item.sceneUuid === roles[spec.sceneName]?.uuid);
            if (!scene) continue;
            const seen = new Set<unknown>();
            for (const item of rows(
              (await raw.call('GetSceneItemList', { sceneUuid: scene.sceneUuid })).sceneItems,
            )) {
              if (!visualName(String(item.sourceName))) continue;
              const duplicateManaged =
                managedRoleUuids.has(String(item.sourceUuid)) && seen.has(item.sourceUuid);
              if (duplicateManaged || !allowedItem(spec.id, String(item.sourceName))) return true;
              if (managedRoleUuids.has(String(item.sourceUuid))) seen.add(item.sourceUuid);
            }
          }
          return false;
        },
        managedResourceConflicts: async () => {
          await verify();
          const { inputs, scenes } = await inventory();
          const roles = registry?.roles ?? {};
          return [...specs]
            .filter(([name, kind]) => {
              if (audioNames.has(name)) return false;
              const named = (kind === 'scene' ? scenes : inputs).find(
                (row) => (row.sceneName ?? row.inputName) === name,
              );
              return named && (named.sceneUuid ?? named.inputUuid) !== roles[name]?.uuid;
            })
            .map(([name]) => name);
        },
        pruneManagedResources: (writer, protection) => prune(writer, true, protection),
        reconcileManagedAudioResources: async (writer, protection) => {
          if ((await normalize(writer)).length)
            throw new ObsVideoError(
              'audio_resource_conflict',
              '音频恢复仍持有同名来源，请先核对并恢复该音频来源。',
            );
          await prune(writer, false, protection);
        },
        managedInputIdentity: async (name) => {
          await verify();
          const role = registry?.roles[name];
          return role ? { uuid: role.uuid, kind: role.kind } : null;
        },
        ownershipScope: async () => {
          await verify();
          return `${endpoint}|${OBS_COLLECTION}`;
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
          const result = await dispatch(type, data, onDispatch);
          if (type === 'CreateScene' || type === 'CreateInput') {
            const name = String(type === 'CreateScene' ? args?.sceneName : args?.inputName);
            const kind =
              type === 'CreateInput' && audioNames.has(name)
                ? String(data?.inputKind)
                : specs.get(name);
            const uuid = result[type === 'CreateScene' ? 'sceneUuid' : 'inputUuid'];
            if (kind && typeof uuid === 'string') {
              registry ??= { endpoint, roles: {} };
              registry.roles[name] = { uuid, kind };
              await this.save(registry);
            }
          }
          return result;
        },
      };
    };
    return scoped();
  }
}
