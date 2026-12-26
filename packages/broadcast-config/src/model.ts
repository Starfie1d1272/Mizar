import { canonicalJson, HUD_BROADCAST_STYLES } from '@mizar/hud-config';
import type {
  HudLayout,
  HudPreset,
  HudResolvedPreset,
  HudTheme,
  HudWidgetPlacement,
} from '@mizar/hud-config';
import type { MusicConfig, MusicGroup } from '@mizar/protocol/music';
import type { CameraMap } from '@mizar/protocol/orchestration';
import type { ProgramSceneId } from '@mizar/protocol/program-scenes';

/** Opaque concurrency token; equality is the only supported operation. */
export type Revision = string;
export interface ResourceRef {
  id: string;
  version: string;
  digest: string;
}
export interface AssetRef {
  resource: ResourceRef;
  fileId: string;
}
export const BUILTIN_MUSIC_MODULE_ID = 'fb81f5a0-9e35-4ae5-8f15-000000000008';
export type ModuleKind = 'hud' | 'program' | 'music' | 'camera';
export const MODULE_KINDS: readonly ModuleKind[] = ['hud', 'program', 'music', 'camera'];
export type VisualColor =
  { source: 'fixed'; value: string } | { source: 'event'; fallback: string };
export type PanelValue =
  string | number | boolean | null | { entity: 'player' | 'match'; binding: string };
export const HUD_PAUSE_VISUALS = ['legacy', 'current', ...HUD_BROADCAST_STYLES] as const;
export type HudPauseVisual = (typeof HUD_PAUSE_VISUALS)[number];
export function isSupportedHudPauseVisual(value: string): value is HudPauseVisual {
  return (HUD_PAUSE_VISUALS as readonly string[]).includes(value);
}

/** Capability validation is separate from the persistent structural codec. */
export function assertSupportedHudModule(module: ModuleRecord): void {
  if (
    module.kind === 'hud' &&
    'preset' in module.value &&
    !isSupportedHudPauseVisual(module.value.overlays.pause.visual)
  )
    throw new Error('capability_unsupported');
}

/** Preserve every other setting while adapting a historical native HUD for display. */
export function fallbackHudPauseVisual(hud: ResolvedHudModule): {
  hud: ResolvedHudModule;
  reason: 'unsupported_pause_visual' | null;
} {
  if (hud.renderer !== 'native' || isSupportedHudPauseVisual(hud.overlays.pause.visual))
    return { hud, reason: null };
  return {
    hud: {
      ...hud,
      overlays: { ...hud.overlays, pause: { ...hud.overlays.pause, visual: 'legacy' } },
    },
    reason: 'unsupported_pause_visual',
  };
}
export type HudModule =
  | {
      renderer: { kind: 'native'; id: 'mizar.hud'; apiVersion: 1 };
      preset: HudPreset;
      layout: HudLayout;
      theme: HudTheme;
      overlays: {
        pause: { enabled: boolean; visual: string };
        chat: { enabled: boolean; placement: 'auto' | HudWidgetPlacement };
      };
      accent: VisualColor;
    }
  | {
      renderer: {
        kind: 'web-hud';
        resource: ResourceRef;
        profile: 'lhm-cs2-v1';
        variant: string | null;
      };
      panelValues: Record<string, PanelValue>;
      panelAssets: Record<string, AssetRef>;
    };
export type SceneVisualRef =
  | { kind: 'builtin'; id: string; apiVersion: 1 }
  | { kind: 'declarative'; resource: ResourceRef; fileId: string; apiVersion: 1 };
export interface ProgramVisualConfigV1 {
  scenes: Record<Exclude<ProgramSceneId, 'gameplay'>, SceneVisualRef>;
  tokens: Record<string, string | number>;
  assets: Record<string, AssetRef>;
}
export interface PortableTrack {
  entryId: string;
  asset: AssetRef;
  name: string;
  startMs: number;
  endMs: number | null;
  gain?: number | undefined;
}
export interface PortableMusicConfigV1 {
  version: 1;
  automaticEnabled: boolean;
  groups: {
    [G in MusicGroup]: Omit<MusicConfig['groups'][G], 'tracks'> & { tracks: PortableTrack[] };
  };
}
export interface MulnxReleaseRef {
  repository: 'Co1Swet/MulNX_CS2';
  releaseId: number;
  assetId: number;
  tag: string;
  archiveSha256: string;
}
export type MulnxToolRef =
  | { kind: 'upstream'; release: MulnxReleaseRef }
  | { kind: 'developer-fork'; repository: string; revision: string; archiveSha256: string };
/** Content identity is independent of the release from which it was obtained. */
export interface CameraSourceRef {
  sourceName: string;
  treeSha256: string;
  converterVersion: 1;
  acquisition: MulnxToolRef;
}
export type CameraMapConfig = Omit<CameraMap, 'pack' | 'openingSound'> & {
  source: CameraSourceRef;
  openingSound: PortableTrack | null;
};
export interface CameraModuleV2 {
  format: 'mizar.camera-config';
  version: 2;
  name: string;
  automaticEnabled: boolean;
  maps: CameraMapConfig[];
}
export interface ModulePayloadMap {
  hud: HudModule;
  program: ProgramVisualConfigV1;
  music: PortableMusicConfigV1;
  camera: CameraModuleV2;
}
export type ModuleOrigin = { resource: ResourceRef; entryId: string } | null;
export type ModuleRecord<K extends ModuleKind = ModuleKind> = {
  [P in K]: {
    id: string;
    kind: P;
    schemaVersion: number;
    revision: Revision;
    name: string;
    value: ModulePayloadMap[P];
    origin: ModuleOrigin;
  };
}[K];
export type ModuleBinding<K extends ModuleKind = ModuleKind> =
  { kind: K; mode: 'use'; moduleId: string } | { kind: K; mode: 'off' };
export interface OpaqueModuleRef {
  module: string;
  schemaVersion: number;
  source: ResourceRef;
  entryId: string;
  presetEntryId: string;
  required: false;
}
export interface BroadcastPreset {
  schemaVersion: 1;
  id: string;
  revision: Revision;
  name: string;
  bindings: ModuleBinding[];
  origin: ModuleOrigin;
  opaqueModules: OpaqueModuleRef[];
}
export type ResolvedHudModule =
  | {
      renderer: 'native';
      config: HudResolvedPreset;
      overlays: {
        pause: { enabled: boolean; visual: string };
        chat: { enabled: boolean; placement: 'auto' | HudWidgetPlacement };
      };
      accent: VisualColor;
    }
  | { renderer: 'web-hud'; config: Extract<HudModule, { renderer: { kind: 'web-hud' } }> };
export interface ActiveBroadcastSnapshot {
  schemaVersion: 1;
  revision: Revision;
  sourcePreset: { id: string; revision: Revision } | null;
  adjusted: boolean;
  moduleRevisions: Record<ModuleKind, Revision>;
  sourceModuleIds?: Partial<Record<ModuleKind, string | null>>;
  sourceModuleRevisions?: Partial<Record<ModuleKind, Revision | null>>;
  resolved: {
    hud: ResolvedHudModule;
    program: ProgramVisualConfigV1;
    music: PortableMusicConfigV1 | null;
    camera: CameraModuleV2 | null;
  };
  lock: { resources: ResourceRef[]; tools: MulnxToolRef[] };
}
/** Public display projection; production audio and camera data remain private. */
export interface BroadcastDisplayConfig {
  activeRevision: Revision;
  hud: ResolvedHudModule;
  program: ProgramVisualConfigV1;
}
export function displayConfig(snapshot: ActiveBroadcastSnapshot): BroadcastDisplayConfig {
  return structuredClone({
    activeRevision: snapshot.revision,
    hud: snapshot.resolved.hud,
    program: snapshot.resolved.program,
  });
}
export interface BroadcastConfigDocument {
  schemaVersion: 1;
  modules: ModuleRecord[];
  presets: BroadcastPreset[];
  /** Legacy editor resources not currently bound to a preset. */
  unboundHudResources?: { layouts: HudLayout[]; themes: HudTheme[] };
  active: ActiveBroadcastSnapshot;
  previousActive: ActiveBroadcastSnapshot | null;
}
/** Validate the complete binding graph before cloning or using a preset. */
export function boundModules(
  preset: BroadcastPreset,
  modules: readonly ModuleRecord[],
): Map<ModuleKind, ModuleRecord | null> {
  const result = new Map<ModuleKind, ModuleRecord | null>();
  for (const binding of preset.bindings) {
    if (result.has(binding.kind)) throw new Error('duplicate_module_kind');
    if (binding.mode === 'off') {
      if (binding.kind === 'hud' || binding.kind === 'program')
        throw new Error('required_module_off');
      result.set(binding.kind, null);
    } else {
      const matches = modules.filter((module) => module.id === binding.moduleId);
      if (matches.length !== 1 || matches[0]!.kind !== binding.kind)
        throw new Error('module_missing');
      result.set(binding.kind, matches[0]!);
    }
  }
  if (MODULE_KINDS.some((kind) => !result.has(kind))) throw new Error('incomplete_preset');
  return result;
}

/** A resolver runs before committing and must not issue playback or device commands. */
export interface PresetResolver {
  resolve(
    modules: ReadonlyMap<ModuleKind, ModuleRecord | null>,
  ): Promise<Pick<ActiveBroadcastSnapshot, 'resolved' | 'lock'>>;
}

function effectiveModuleJson(
  kind: ModuleKind,
  value: ActiveBroadcastSnapshot['resolved'][ModuleKind],
): string {
  if (kind === 'hud' && value !== null) {
    const hud = value as ResolvedHudModule;
    if (hud.renderer === 'native') {
      const { schemaVersion, widgets } = hud.config.layout;
      const { brandColor, panelStyle, cornerStyle, recipe, semantic } = hud.config.theme;
      const layout = { schemaVersion, widgets };
      const theme = { brandColor, panelStyle, cornerStyle, recipe, semantic };
      return canonicalJson({
        renderer: hud.renderer,
        layout,
        theme,
        widgets: hud.config.widgets,
        overlays: hud.overlays,
        accent: hud.accent,
      });
    }
  }
  if (kind !== 'camera' || value === null) return canonicalJson(value);
  const camera = value as CameraModuleV2;
  return canonicalJson({
    format: camera.format,
    version: camera.version,
    automaticEnabled: camera.automaticEnabled,
    maps: camera.maps.map(({ source, ...map }) => ({
      ...map,
      source: { treeSha256: source.treeSha256, converterVersion: source.converterVersion },
    })),
  });
}

/** Compare effective output rather than editor identities and labels. */
export function sameEffectiveModule<K extends ModuleKind>(
  kind: K,
  left: ActiveBroadcastSnapshot['resolved'][K],
  right: ActiveBroadcastSnapshot['resolved'][K],
): boolean {
  return effectiveModuleJson(kind, left) === effectiveModuleJson(kind, right);
}
