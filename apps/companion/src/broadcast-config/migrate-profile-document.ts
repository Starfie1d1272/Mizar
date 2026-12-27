import { randomUUID } from 'node:crypto';
import { canonicalJson } from '@mizar/hud-config';
import { MUSIC_GROUPS } from '@mizar/protocol/music';
import {
  boundModules,
  MODULE_KINDS,
  parseBroadcastConfigDocument,
  parseBroadcastProfileDocument,
  parseLegacyBroadcastSnapshot,
  resourceRefSchema,
  type ActiveBroadcastSnapshot,
  type BroadcastConfigDocument,
  type BroadcastProfile,
  type BroadcastProfileDocument,
  type ModuleKind,
  type ResourceRef,
} from '@mizar/broadcast-config';
import { z } from 'zod';
import { createBuiltinModules } from './builtin-modules.js';
import { cameraCatalogSchema } from '../orchestration/store.js';
import { getBuiltinPreset } from '@mizar/hud-config';

export function collectBroadcastResources(
  config:
    | Pick<BroadcastProfile, 'hud' | 'program' | 'music' | 'camera'>
    | ActiveBroadcastSnapshot['resolved'],
): ResourceRef[] {
  const refs = new Map<string, ResourceRef>();
  const add = (ref: ResourceRef) => refs.set(canonicalJson(ref), ref);
  const hud = config.hud;
  if ('renderer' in hud && hud.renderer === 'web-hud') {
    add(hud.config.renderer.resource);
    for (const asset of Object.values(hud.config.panelAssets)) add(asset.resource);
  } else if (
    typeof hud.renderer === 'object' &&
    hud.renderer.kind === 'web-hud' &&
    'panelAssets' in hud
  ) {
    add(hud.renderer.resource);
    for (const asset of Object.values(hud.panelAssets)) add(asset.resource);
  }
  for (const scene of Object.values(config.program.scenes))
    if (scene.kind === 'declarative') add(scene.resource);
  for (const asset of Object.values(config.program.assets)) add(asset.resource);
  if (config.music)
    for (const group of MUSIC_GROUPS)
      for (const track of config.music.groups[group].tracks) add(track.asset.resource);
  if (config.camera)
    for (const map of config.camera.maps)
      if (map.openingSound) add(map.openingSound.asset.resource);
  return [...refs.values()];
}

const legacyRevision = z.string().min(1).max(200);
const legacyCapture = z.strictObject({
  revision: legacyRevision,
  moduleRevision: legacyRevision,
  sourceModuleId: z.uuid().nullable(),
  sourceModuleRevision: legacyRevision.nullable(),
  value: z.unknown(),
  lock: z.strictObject({ resources: z.array(resourceRefSchema), tools: z.array(z.unknown()) }),
});
const consumer = z.strictObject({
  applied: z.unknown(),
  rollback: z.unknown().optional(),
  error: z.string().nullable(),
  desired: z.string().optional(),
});
const legacyEnvelope = z.strictObject({
  version: z.literal(1),
  document: z.unknown(),
  // The discarded artifacts have no part in determining an applied value.
  receipts: z.record(z.string(), z.unknown()),
  pendingReceipt: z.unknown().optional(),
  receiptFormat: z.literal(2).optional(),
  imports: z.array(z.unknown()).optional(),
  consumers: z.partialRecord(z.enum(['hud', 'program', 'music', 'camera']), consumer).optional(),
  consumerFormat: z.literal(2).optional(),
  builtinsNormalized: z.boolean().optional(),
  pendingLegacyCamera: z
    .strictObject({
      catalog: cameraCatalogSchema,
      automaticEnabled: z.boolean(),
      reason: z.literal('camera_identity_unavailable'),
    })
    .optional(),
  restoredLegacyCamera: z.unknown().optional(),
});

/** Resolve pending historical camera identities before publishing the new document. */
export async function hydrateLegacyCamera(
  input: unknown,
  portable: (
    preset: import('@mizar/protocol/orchestration').OrchestrationPreset,
    automatic: boolean,
  ) => Promise<import('@mizar/broadcast-config').CameraModuleV2>,
  resolve: (
    camera: import('@mizar/broadcast-config').CameraModuleV2,
  ) => Promise<{ lock: ActiveBroadcastSnapshot['lock'] }>,
): Promise<unknown> {
  const envelope = legacyEnvelope.parse(input);
  if (!envelope.pendingLegacyCamera) return input;
  const pending = envelope.pendingLegacyCamera;
  const document = parseBroadcastConfigDocument(envelope.document);
  const modules = [...document.modules];
  for (const item of pending.catalog.presets) {
    const existing = modules.find((module) => module.id === item.id);
    if (existing && existing.kind !== 'camera') throw new Error('broadcast_config_invalid');
    if (!existing)
      modules.push({
        kind: 'camera',
        schemaVersion: 2,
        id: item.id,
        revision: randomUUID(),
        name: item.preset.name,
        origin: null,
        value: await portable(item.preset, pending.automaticEnabled),
      });
  }
  const value = await portable(pending.catalog.preset, pending.automaticEnabled);
  const { lock } = await resolve(value);
  const active = document.active;
  const references = new Map(
    [...active.lock.resources, ...lock.resources].map((ref) => [canonicalJson(ref), ref]),
  );
  const nextActive: ActiveBroadcastSnapshot = {
    ...active,
    adjusted: true,
    resolved: { ...active.resolved, camera: value },
    lock: { resources: [...references.values()], tools: lock.tools },
  };
  const { pendingLegacyCamera, ...rest } = envelope;
  if (!pendingLegacyCamera) return input;
  return {
    ...rest,
    document: { ...document, modules, active: nextActive },
    consumers: {
      ...envelope.consumers,
      camera: { applied: nextActive, error: null },
    },
  };
}

function readLegacyCapture(
  kind: ModuleKind,
  raw: unknown,
  active: ActiveBroadcastSnapshot,
): Pick<ActiveBroadcastSnapshot, 'resolved' | 'lock'> {
  if (typeof raw === 'object' && raw !== null && 'schemaVersion' in raw) {
    return parseLegacyBroadcastSnapshot(raw);
  }
  const capture = legacyCapture.parse(raw);
  return parseLegacyBroadcastSnapshot({
    ...active,
    resolved: { ...active.resolved, [kind]: capture.value },
    lock: capture.lock,
  });
}

/** Pure conversion: preserve desired profiles separately from the exact historically effective state. */
export function migrateProfileDocument(
  value: unknown,
  newId: () => string = randomUUID,
  options: { preservePendingLegacyCamera?: boolean } = {},
): BroadcastProfileDocument {
  const envelope = legacyEnvelope.parse(value);
  if (envelope.pendingLegacyCamera !== undefined && !options.preservePendingLegacyCamera)
    throw new Error('camera_identity_unavailable');
  const legacy: BroadcastConfigDocument = parseBroadcastConfigDocument(envelope.document);
  const { active, previousActive, modules } = legacy;
  const applied = structuredClone(active);
  const locks = new Map(active.lock.resources.map((ref) => [canonicalJson(ref), ref]));
  let changed = false;
  for (const kind of MODULE_KINDS) {
    const state = envelope.consumers?.[kind];
    // An interrupted commit persisted the desired snapshot before the consumers ran.
    // Without a receipt, previousActive is the only available confirmed baseline.
    const recorded = state?.applied ?? state?.rollback;
    const prior = recorded == null ? previousActive : readLegacyCapture(kind, recorded, active);
    if (!prior) {
      if (state?.error) throw new Error('broadcast_legacy_effective_state_unknown');
      continue;
    }
    const resolved = prior.resolved[kind];
    changed ||= canonicalJson(resolved) !== canonicalJson(active.resolved[kind]);
    (applied.resolved as Record<ModuleKind, unknown>)[kind] = structuredClone(resolved);
    for (const ref of prior.lock.resources) locks.set(canonicalJson(ref), ref);
    if (kind === 'camera') applied.lock.tools = structuredClone(prior.lock.tools);
  }
  applied.lock.resources = collectBroadcastResources(applied.resolved).map((ref) => {
    const verified = locks.get(canonicalJson(ref));
    if (!verified) throw new Error('broadcast_legacy_effective_state_unknown');
    return verified;
  });

  const profiles = legacy.presets.map<BroadcastProfile>((preset) => {
    if (preset.opaqueModules.length > 0)
      throw new Error('broadcast_legacy_opaque_module_unsupported');
    const bound = boundModules(preset, modules);
    const hud = bound.get('hud');
    const program = bound.get('program');
    const music = bound.get('music');
    const camera = bound.get('camera');
    if (hud?.kind !== 'hud' || program?.kind !== 'program')
      throw new Error('broadcast_config_invalid');
    return structuredClone({
      id: preset.id,
      revision: preset.revision,
      name: preset.name,
      hud: hud.value,
      program: program.value,
      music: music?.kind === 'music' ? music.value : null,
      camera: camera?.kind === 'camera' ? camera.value : null,
    });
  });
  const used = new Set(
    legacy.presets.flatMap((preset) =>
      preset.bindings.flatMap((binding) => (binding.mode === 'use' ? [binding.moduleId] : [])),
    ),
  );
  const builtins = createBuiltinModules();
  const defaultHud = builtins.find(
    (module) =>
      module.kind === 'hud' &&
      'preset' in module.value &&
      module.value.preset.id === getBuiltinPreset().id,
  );
  const defaultProgram = builtins.find((module) => module.kind === 'program');
  if (defaultHud?.kind !== 'hud' || defaultProgram?.kind !== 'program')
    throw new Error('broadcast_config_invalid');
  const recovery = (name: string): BroadcastProfile =>
    structuredClone({
      id: newId(),
      revision: newId(),
      name: name.slice(0, 120),
      hud: defaultHud.value,
      program: defaultProgram.value,
      music: null,
      camera: null,
    });
  for (const module of modules) {
    if (
      used.has(module.id) ||
      builtins.some(
        (builtin) => builtin.id === module.id && canonicalJson(builtin) === canonicalJson(module),
      )
    )
      continue;
    profiles.push({
      ...recovery(`恢复 · ${module.name}`),
      [module.kind]: structuredClone(module.value),
    });
  }
  // Older HUD editors could save a layout/theme independently of any HUD module.
  // Recovery preserves both kinds by embedding each in a valid unactivated profile.
  for (const layout of legacy.unboundHudResources?.layouts ?? []) {
    const profile = recovery(`恢复 · ${layout.name}`);
    if (!('preset' in profile.hud)) throw new Error('broadcast_config_invalid');
    profile.hud = {
      ...profile.hud,
      layout: structuredClone(layout),
      preset: { ...profile.hud.preset, layoutId: layout.id },
    };
    profiles.push(profile);
  }
  for (const theme of legacy.unboundHudResources?.themes ?? []) {
    const profile = recovery(`恢复 · ${theme.name}`);
    if (!('preset' in profile.hud)) throw new Error('broadcast_config_invalid');
    profile.hud = {
      ...profile.hud,
      theme: structuredClone(theme),
      preset: { ...profile.hud.preset, themeId: theme.id },
    };
    profiles.push(profile);
  }
  // Built-ins are local templates. A default profile exists even if a legacy user
  // removed every preset; never replace their independently captured active values.
  if (!profiles.length) profiles.push(recovery('默认制播方案'));
  return parseBroadcastProfileDocument({
    schemaVersion: 2,
    revision: newId(),
    profiles,
    activeSnapshot: {
      revision: active.revision,
      sourceProfile: active.adjusted || changed ? null : active.sourcePreset,
      resolved: applied.resolved,
      lock: applied.lock,
    },
  });
}
