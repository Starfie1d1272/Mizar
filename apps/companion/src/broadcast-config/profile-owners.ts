import { createHash, randomUUID } from 'node:crypto';
import {
  BUILTIN_PRESET_IDS,
  canonicalJson,
  getBuiltinLayouts,
  getBuiltinThemes,
  getBuiltinPresets,
  parseHudConfigDocument,
  resolveActiveHudPreset,
  resolveHudPreset,
  type HudConfigDocument,
} from '@mizar/hud-config';
import { defaultMusicConfig, musicConfigSchema, MUSIC_GROUPS } from '@mizar/protocol/music';
import { emptyOrchestrationPreset, orchestrationPresetSchema } from '@mizar/protocol/orchestration';
import type {
  AssetRef,
  BroadcastActiveSnapshot,
  BroadcastProfile,
  CameraModuleV2,
} from '@mizar/broadcast-config';
import type { HudConfigPersistence } from '../hud-config/store.js';
import type { MusicConfigPersistence, MusicStore } from '../music/store.js';
import type { CameraConfigPersistence } from '../orchestration/store.js';
import type { CameraFacadeDependencies } from './runtime.js';
import type { BroadcastProfileStore, ProfileStoreOptions } from './profile-store.js';
import { portableMusicConfig } from './music-assets.js';
import { legacyOverlays } from './builtin-modules.js';

type Live = BroadcastActiveSnapshot['resolved'];
type Resolver = ProfileStoreOptions['resolve'];
type HudInput = Extract<BroadcastProfile['hud'], { preset: unknown }>;

function stableId(value: unknown) {
  const digest = createHash('sha256').update(canonicalJson(value)).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function profileHudDocument(
  profiles: BroadcastProfile[],
  active: Live['hud'],
): HudConfigDocument {
  if (active.renderer !== 'native') throw new Error('hud_renderer_unsupported');
  const input = active.config;
  const saved = profiles.flatMap((profile) => {
    if (!('preset' in profile.hud)) return [];
    const hud = profile.hud;
    return [
      {
        ...hud,
        preset: {
          ...hud.preset,
          id: profile.id,
          layoutId: profile.id,
          themeId: profile.id,
          name: profile.name,
        },
        layout: { ...hud.layout, id: profile.id },
        theme: { ...hud.theme, id: profile.id },
      },
    ];
  });
  const matching = saved.find((item, i) => {
    const actual = profiles.find((p) => p.id === saved[i]!.preset.id)!.hud;
    return (
      'preset' in actual &&
      canonicalJson(resolveHudPreset(actual.preset, actual.layout, actual.theme)) ===
        canonicalJson(input) &&
      canonicalJson(actual.overlays) === canonicalJson(active.overlays) &&
      canonicalJson(actual.accent) === canonicalJson(active.accent) &&
      item.preset.id
    );
  });
  const activeId = matching?.preset.id ?? stableId(active);
  if (!matching)
    saved.push({
      renderer: { kind: 'native', id: 'mizar.hud', apiVersion: 1 },
      overlays: active.overlays,
      accent: active.accent,
      preset: {
        ...input.preset,
        schemaVersion: 1,
        id: activeId,
        layoutId: activeId,
        themeId: activeId,
        widgets: input.widgets,
      },
      layout: { ...input.layout, id: activeId },
      theme: { ...input.theme, id: activeId },
    });
  return parseHudConfigDocument({
    schemaVersion: 1,
    customPresets: saved.map((item) => item.preset),
    customLayouts: saved.map((item) => item.layout),
    customThemes: saved.map((item) => item.theme),
    activePreset: {
      kind: 'custom',
      sourceId: activeId,
      snapshot: { ...input, preset: { ...input.preset, id: activeId } },
    },
  });
}

export function createProfileHudPersistence(
  store: BroadcastProfileStore,
  defaultProfile: () => BroadcastProfile,
  resolve: Resolver,
): HudConfigPersistence {
  const read = () => profileHudDocument(store.view.profiles, store.view.live.resolved.hud);
  return {
    read: async () => read(),
    readDraft: read,
    readApplied: async () => read(),
    async commit(candidate, previous, command) {
      if (store.isApplying) throw new Error('production_busy');
      const view = store.view;
      const source = candidate.activePreset.sourceId;
      const target = view.profiles.find((profile) => profile.id === (command.resourceId ?? source));
      const layouts = [...getBuiltinLayouts(), ...candidate.customLayouts];
      const themes = [...getBuiltinThemes(), ...candidate.customThemes];
      const toHud = (id: string): HudInput => {
        const preset = [...getBuiltinPresets(), ...candidate.customPresets].find(
          (item) => item.id === id,
        );
        if (!preset) throw new Error('hud_resource_missing');
        const layout = layouts.find((item) => item.id === preset.layoutId);
        const theme = themes.find((item) => item.id === preset.themeId);
        if (!layout || !theme) throw new Error('hud_resource_missing');
        const template = target?.hud && 'preset' in target.hud ? target.hud : undefined;
        return {
          renderer: { kind: 'native', id: 'mizar.hud', apiVersion: 1 },
          preset,
          layout,
          theme,
          overlays: template?.overlays ?? legacyOverlays(layout, preset.widgets),
          accent: template?.accent ?? { source: 'fixed', value: theme.brandColor },
        };
      };
      if (command.kind === 'activate-preset') {
        if (canonicalJson(candidate.activePreset) === canonicalJson(previous.activePreset)) return;
        const value = target ? target.hud : toHud(source);
        const resolved = await resolve('hud', value);
        if (resolved.value.renderer === 'native') {
          const config = resolveActiveHudPreset(candidate);
          // A displayed profile alias has different identity; persist its original payload.
          if (
            !target &&
            !BUILTIN_PRESET_IDS.includes(source as (typeof BUILTIN_PRESET_IDS)[number])
          )
            resolved.value.config = config;
        }
        await store.commitOwner('hud', view.live.revision, view.revision, resolved);
        return;
      }
      const resourceId = command.resourceId;
      if (!resourceId) throw new Error('hud_resource_missing');
      const existingPreset = candidate.customPresets.find((item) => item.id === resourceId);
      let nextHud: HudInput;
      if (existingPreset) nextHud = toHud(resourceId);
      else {
        const original = target?.hud && 'preset' in target.hud ? target.hud : undefined;
        const existing = original ?? toHud(source);
        nextHud = { ...existing };
        if (command.resource === 'layout') {
          const layout = layouts.find((item) => item.id === resourceId);
          if (!layout) throw new Error('hud_resource_missing');
          nextHud = { ...nextHud, layout, preset: { ...nextHud.preset, layoutId: layout.id } };
        } else if (command.resource === 'theme') {
          const theme = themes.find((item) => item.id === resourceId);
          if (!theme) throw new Error('hud_resource_missing');
          nextHud = { ...nextHud, theme, preset: { ...nextHud.preset, themeId: theme.id } };
        } else throw new Error('hud_resource_missing');
      }
      const base = target ?? defaultProfile();
      const saved = {
        ...base,
        id: target?.id ?? resourceId,
        revision: randomUUID(),
        hud: nextHud,
        name:
          target?.name ??
          existingPreset?.name ??
          (command.resource === 'layout' ? nextHud.layout.name : nextHud.theme.name),
      };
      await store.commitOwner('hud', view.live.revision, view.revision, undefined, (profiles) =>
        target ? profiles.map((p) => (p.id === saved.id ? saved : p)) : [...profiles, saved],
      );
    },
  };
}

export function createProfileMusicPersistence(
  store: BroadcastProfileStore,
  music: MusicStore,
  getValue: () => Live['music'],
  resolve: Resolver,
  localTrackId: (ref: AssetRef) => Promise<string>,
): MusicConfigPersistence {
  async function read(value = getValue()) {
    const config = defaultMusicConfig();
    for (const group of MUSIC_GROUPS) {
      if (!value) config.groups[group].enabled = false;
      else {
        const { tracks, ...settings } = value.groups[group];
        config.groups[group] = {
          ...settings,
          tracks: await Promise.all(
            tracks.map(async ({ asset, ...track }) => {
              return { ...track, id: await localTrackId(asset) };
            }),
          ),
        };
      }
    }
    return {
      config: musicConfigSchema.parse(config),
      revision: stableId(value),
      automaticEnabled: value?.automaticEnabled ?? false,
    };
  }
  return {
    read: () => read(),
    readApplied: () => read(store.view.live.resolved.music),
    async commit(config, previous) {
      if (store.isApplying) throw new Error('production_busy');
      const view = store.view;
      if (canonicalJson((await read(view.live.resolved.music)).config) !== canonicalJson(previous))
        throw new Error('revision_conflict');
      const value = await portableMusicConfig(
        music,
        config,
        view.live.resolved.music?.automaticEnabled ?? false,
      );
      await store.commitOwner(
        'music',
        view.live.revision,
        view.revision,
        await resolve('music', value),
      );
      return read(value);
    },
  };
}

const disabledId = '00000000-0000-4000-8000-000000000000';
const disabledPreset = { ...emptyOrchestrationPreset(), name: '已关闭' };

export function createProfileCameraPersistence(
  store: BroadcastProfileStore,
  inUse: () => Live['camera'],
  dependencies: CameraFacadeDependencies,
  canChange: () => boolean,
  resolve: Resolver,
  defaultProfile: () => BroadcastProfile,
): CameraConfigPersistence {
  async function toLocal(value: CameraModuleV2) {
    return orchestrationPresetSchema.parse({
      format: 'mizar.orchestration',
      version: 1,
      name: value.name,
      maps: await Promise.all(
        value.maps.map(async ({ source, openingSound, ...map }) => {
          let opening = null;
          if (openingSound) {
            const { asset, ...track } = openingSound;
            opening = { ...track, id: await dependencies.localTrackId(asset) };
          }
          return { ...map, pack: await dependencies.localPack(source), openingSound: opening };
        }),
      ),
    });
  }
  async function read(active = inUse()) {
    const profiles = store.view.profiles.filter(({ camera }) => camera !== null);
    const candidate = profiles.find(
      (profile) =>
        profile.id === store.view.live.sourceProfile?.id &&
        canonicalJson(profile.camera) === canonicalJson(active),
    );
    const activeId = active ? (candidate?.id ?? stableId(active)) : disabledId;
    const preset = active ? await toLocal(active) : disabledPreset;
    const drafts = await Promise.all(
      profiles
        .filter((profile) => profile.id !== activeId)
        .slice(0, 30)
        .map(async (profile) => {
          try {
            return { id: profile.id, preset: await toLocal(profile.camera!) };
          } catch {
            return null;
          }
        }),
    );
    const presets = [{ id: activeId, preset }, ...drafts.filter((draft) => draft !== null)];
    if (activeId !== disabledId) presets.push({ id: disabledId, preset: disabledPreset });
    return {
      catalog: { activePresetId: activeId, preset, presets },
      revision: stableId(active),
      automaticEnabled: active?.automaticEnabled ?? false,
    };
  }
  return {
    canChange: () => !store.isApplying && canChange(),
    read: () => read(),
    readApplied: () => read(store.view.live.resolved.camera),
    async commit(catalog, automaticEnabled, previous, previousAutomaticEnabled) {
      if (store.isApplying || !canChange()) throw new Error('camera_busy');
      const view = store.view;
      const current = await read(view.live.resolved.camera);
      if (
        canonicalJson(current.catalog) !== canonicalJson(previous) ||
        current.automaticEnabled !== previousAutomaticEnabled
      )
        throw new Error('revision_conflict');
      const activeChanged =
        catalog.activePresetId !== previous.activePresetId ||
        canonicalJson(catalog.preset) !== canonicalJson(previous.preset) ||
        automaticEnabled !== previousAutomaticEnabled;
      const drafts = new Map<string, CameraModuleV2>();
      for (const item of catalog.presets) {
        if (
          item.id === disabledId ||
          (item.id === previous.activePresetId && !view.profiles.some((p) => p.id === item.id))
        )
          continue;
        const saved = previous.presets.find((entry) => entry.id === item.id);
        if (saved && canonicalJson(saved.preset) === canonicalJson(item.preset)) continue;
        drafts.set(item.id, await dependencies.portable(item.preset, automaticEnabled));
      }
      const next =
        activeChanged && catalog.activePresetId !== disabledId
          ? await dependencies.portable(catalog.preset, automaticEnabled)
          : null;
      await store.commitOwner(
        'camera',
        view.live.revision,
        view.revision,
        activeChanged ? await resolve('camera', next) : undefined,
        (profiles) => {
          for (const [id, value] of drafts) {
            const one = profiles.find((profile) => profile.id === id);
            if (one) {
              one.camera = value;
              one.revision = randomUUID();
            } else profiles.push({ ...defaultProfile(), id, name: value.name, camera: value });
          }
          return profiles;
        },
      );
      return read();
    },
  };
}
