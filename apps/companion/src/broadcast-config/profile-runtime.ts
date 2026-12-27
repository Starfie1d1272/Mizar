import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BUILTIN_MUSIC_MODULE_ID,
  sameEffectiveModule,
  type BroadcastActiveSnapshot,
  type BroadcastProfile,
  type BroadcastProfileDocument,
  type ModuleKind,
  type ModuleRecord,
} from '@mizar/broadcast-config';
import { getBuiltinPreset } from '@mizar/hud-config';
import type { HudConfigStore } from '../hud-config/store.js';
import type { MusicStore } from '../music/store.js';
import type { OrchestrationStore } from '../orchestration/store.js';
import type { MusicPackResources } from './music-pack-resources.js';
import { backupLegacyConfig, removeRetainedLegacyBackup } from './legacy-backup.js';
import { prepareLegacyMigration } from './prepare-migration.js';
import { createBuiltinModules } from './builtin-modules.js';
import { portableMusicDraft } from './music-assets.js';
import {
  collectBroadcastResources,
  hydrateLegacyCamera,
  migrateProfileDocument,
} from './migrate-profile-document.js';
import { createBroadcastResolver } from './resolver.js';
import type { BroadcastRuntimeDependencies } from './runtime.js';
import type { BroadcastMigrationStatus } from './migration-status.js';
import { BroadcastProfileStore, type ProfileStoreOptions } from './profile-store.js';
import {
  createProfileCameraPersistence,
  createProfileHudPersistence,
  createProfileMusicPersistence,
  profileHudDocument,
} from './profile-owners.js';

type Snapshot = BroadcastActiveSnapshot;
export function createProfileRuntime(input: {
  hud: HudConfigStore;
  music: MusicStore;
  camera: OrchestrationStore;
  dependencies: BroadcastRuntimeDependencies;
  deferMigration?: boolean;
  legacyMusicPacks?: MusicPackResources;
  withApplyGuard: ProfileStoreOptions['withApplyGuard'];
  canApplyCamera(): boolean;
  diagnostic(error: unknown): void;
}) {
  const { hud, music, camera, dependencies: deps } = input;
  const resolver = createBroadcastResolver(deps.resolve);
  let ready = false;
  let startupFailure: BroadcastMigrationStatus = {
    state: 'pending',
    reason: 'broadcast_config_unavailable',
  };
  let readyMusic = false;
  let readyCamera = false;
  let programUnavailable = false;
  let builtinMusic: BroadcastProfile | undefined;
  let musicCandidate: Snapshot['resolved']['music'] | undefined;
  let cameraCandidate: Snapshot['resolved']['camera'] | undefined;
  const templates = createBuiltinModules();
  const hudTemplate = templates.find(
    (item) =>
      item.kind === 'hud' &&
      'preset' in item.value &&
      item.value.preset.id === getBuiltinPreset().id,
  );
  const programTemplate = templates.find((item) => item.kind === 'program');
  if (hudTemplate?.kind !== 'hud' || programTemplate?.kind !== 'program')
    throw new Error('broadcast_config_invalid');
  const defaultProfile = (): BroadcastProfile => ({
    id: randomUUID(),
    revision: randomUUID(),
    name: '制播方案',
    hud: structuredClone(hudTemplate.value),
    program: structuredClone(programTemplate.value),
    music: null,
    camera: null,
  });
  const resolve: ProfileStoreOptions['resolve'] = async <K extends ModuleKind>(
    kind: K,
    value: BroadcastProfile[K],
  ) => {
    if (value === null)
      return { value: null as Snapshot['resolved'][K], lock: { resources: [], tools: [] } };
    const module = { kind, value } as ModuleRecord;
    const part = await resolver.resolveModule(module);
    return { ...part, value: part.value as Snapshot['resolved'][K] };
  };

  const splitSources = [
    ...(deps.hudPath ? [[deps.hudPath, 16 * 1024 * 1024] as const] : []),
    [join(music.directory, 'state.json'), 512 * 1024] as const,
    [join(camera.directory, 'presets.json'), 9 * 1024 * 1024] as const,
    [join(camera.directory, 'settings.json'), 1024] as const,
  ];
  const splitBackups = new Map<string, string>();
  async function backupSplit(path: string, maxBytes: number) {
    const digest = await backupLegacyConfig(path, maxBytes);
    if (digest) splitBackups.set(path, digest);
  }
  async function finishSplitBackups() {
    if (!store.view.writable || store.view.migrationBlocked) return;
    for (const [path, digest] of splitBackups) {
      try {
        await unlink(`${path}.backup-${digest}`);
        splitBackups.delete(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') splitBackups.delete(path);
        else input.diagnostic(error);
      }
    }
    for (const [path, limit] of splitSources)
      await removeRetainedLegacyBackup(path, limit).catch(input.diagnostic);
  }
  const store = new BroadcastProfileStore({
    path: deps.path,
    ...(input.legacyMusicPacks
      ? { migrateAssets: (document) => input.legacyMusicPacks!.migrateDocument(document, music) }
      : {}),
    prepareLegacy: (value) =>
      hydrateLegacyCamera(value, deps.camera.portable, (camera) => resolve('camera', camera)),
    ...(input.deferMigration ? { deferMigration: true } : {}),
    initial: async (): Promise<BroadcastProfileDocument> => {
      await music.load(
        music.builtinPack
          ? () =>
              music.prepareBuiltin().catch((error) => {
                input.diagnostic(error);
                return undefined;
              })
          : undefined,
      );
      if (!hud.isLoaded) await hud.load();
      if (!hud.canMigrate || !camera.ready) throw new Error('broadcast_config_unavailable');
      const legacy = await prepareLegacyMigration({
        hud: hud.getState(),
        music,
        camera,
        musicAutomaticEnabled: deps.musicAutomaticEnabled,
        cameraConfig: deps.camera.portable,
        lock: deps.lockForActive,
      });
      if (legacy.state !== 'ready') throw new Error(legacy.reason);
      if (legacy.pendingLegacyCamera) throw new Error('camera_identity_unavailable');
      const converted = migrateProfileDocument({
        version: 1,
        receipts: {},
        document: legacy.document,
      });
      for (const [path, limit] of splitSources) await backupSplit(path, limit);
      await music.prepareRuntimeMigration();
      return converted;
    },
    withReferenceGuard: (op) => deps.references.run(op),
    isDeleting: deps.isDeleting,
    withApplyGuard: input.withApplyGuard,
    resolve,
    async reconcile(kind, next, previous) {
      if (kind === 'hud') {
        const value = next as Snapshot['resolved']['hud'];
        await hud.synchronizeFromPersistence(
          profileHudDocument(store.view.profiles, value),
          () => true,
          async () => {},
        );
      } else if (kind === 'music') {
        if (
          readyMusic &&
          sameEffectiveModule(
            'music',
            next as Snapshot['resolved']['music'],
            previous as Snapshot['resolved']['music'],
          )
        )
          return;
        musicCandidate = next as Snapshot['resolved']['music'];
        try {
          await music.synchronizeFromPersistence(
            () => true,
            async () => {},
          );
          readyMusic = true;
        } finally {
          musicCandidate = undefined;
        }
      } else if (kind === 'camera') {
        if (
          readyCamera &&
          sameEffectiveModule(
            'camera',
            next as Snapshot['resolved']['camera'],
            previous as Snapshot['resolved']['camera'],
          )
        )
          return;
        if (!input.canApplyCamera()) throw new Error('camera_busy');
        cameraCandidate = next as Snapshot['resolved']['camera'];
        try {
          await camera.synchronizeFromPersistence(input.canApplyCamera, async () => {});
          readyCamera = true;
        } finally {
          cameraCandidate = undefined;
        }
      } else programUnavailable = false;
    },
    diagnostic: input.diagnostic,
  });

  const hudPersistence = createProfileHudPersistence(store, defaultProfile, resolve);
  const musicPersistence = createProfileMusicPersistence(
    store,
    music,
    () => (musicCandidate !== undefined ? musicCandidate : store.view.live.resolved.music),
    resolve,
    deps.localTrackId,
  );
  const cameraPersistence = createProfileCameraPersistence(
    store,
    () => (cameraCandidate !== undefined ? cameraCandidate : store.view.live.resolved.camera),
    deps.camera,
    input.canApplyCamera,
    resolve,
    defaultProfile,
  );

  async function initialize() {
    try {
      await music.captureStartupTracks();
      await store.load();
      if (!input.deferMigration) await finishSplitBackups();
      await hud.bindPersistence(hudPersistence);
      // Dependency failures are isolated from the saved Profile and other owners.
      try {
        await music.bindPersistence(musicPersistence);
        readyMusic = true;
      } catch (error) {
        input.diagnostic(error);
      }
      try {
        await camera.bindPersistence(cameraPersistence);
        readyCamera = true;
      } catch (error) {
        input.diagnostic(error);
      }
      try {
        await resolve('program', store.view.live.resolved.program);
      } catch (error) {
        programUnavailable = true;
        input.diagnostic(error);
      }
      if (music.builtinPack) {
        try {
          builtinMusic = {
            ...defaultProfile(),
            id: BUILTIN_MUSIC_MODULE_ID,
            name: '内置节目音乐',
            music: portableMusicDraft(await music.prepareBuiltin(), true),
          };
        } catch (error) {
          input.diagnostic(error);
        }
      }
      ready = true;
    } catch (error) {
      if (error instanceof Error && error.message === 'camera_identity_unavailable')
        startupFailure = { state: 'pending', reason: 'camera_identity_unavailable' };
      input.diagnostic(error);
    }
  }
  return {
    store,
    initialize,
    async confirmStartup() {
      await store.confirmStartup();
      if (ready) await finishSplitBackups();
      if (
        !ready ||
        !readyMusic ||
        !store.view.writable ||
        store.view.migrationBlocked ||
        (music.builtinPack && !builtinMusic)
      )
        return;
      try {
        await deps.references.run(async () => {
          const refs = [
            ...store.referencedResources(),
            ...(builtinMusic ? collectBroadcastResources(builtinMusic) : []),
          ];
          const ids = new Set(
            refs
              .filter((ref) => ref.id.startsWith('local:music:'))
              .map((ref) => ref.id.slice('local:music:'.length)),
          );
          await music.cleanupOrphanTracks(ids);
        });
      } catch (error) {
        input.diagnostic(error);
      }
    },
    templates: () => [
      ...templates.flatMap((template) =>
        template.kind === 'hud'
          ? [
              {
                ...defaultProfile(),
                id: template.id,
                revision: template.revision,
                name: template.name,
                hud: template.value,
              },
            ]
          : [],
      ),
      ...(builtinMusic ? [builtinMusic] : []),
    ],
    newProfile: defaultProfile,
    appliedDocument: () => (ready ? store.view : undefined),
    referencedResources() {
      return store.referencedResources();
    },
    display() {
      const view = store.view;
      return {
        ...view.live,
        resolved: {
          ...view.live.resolved,
          program: programUnavailable ? programTemplate.value : view.live.resolved.program,
        },
      };
    },
    get displayAvailable() {
      return !programUnavailable;
    },
    get ready() {
      return ready;
    },
    get status(): BroadcastMigrationStatus {
      if (!ready) return startupFailure;
      if (store.isApplying) return { state: 'pending', reason: 'owner_sync_pending' };
      if (store.view.assetMigrationBlocked)
        return { state: 'pending', reason: 'dependency_unavailable' };
      if (store.view.migrationBlocked || !readyCamera)
        return { state: 'pending', reason: 'camera_identity_unavailable' };
      if (!readyMusic) return { state: 'pending', reason: 'dependency_unavailable' };
      if (!store.view.writable) return { state: 'pending', reason: 'owner_sync_pending' };
      if (programUnavailable) return { state: 'pending', reason: 'program_dependency_unavailable' };
      return { state: 'ready' };
    },
    async verifyCameraPack(map: string, pack: string) {
      if (!ready || !readyCamera) return false;
      const source = store.view.live.resolved.camera?.maps.find((item) => item.map === map)?.source;
      return source
        ? deps.camera.localPack(source).then(
            (id) => id === pack,
            () => false,
          )
        : false;
    },
    async reconcileCameraSelection() {
      if (!ready || store.isApplying) return false;
      try {
        await camera.synchronizeFromPersistence(input.canApplyCamera, async () => {});
        readyCamera = true;
      } catch (error) {
        input.diagnostic(error);
        return false;
      }
      return true;
    },
    waitForApply: () => store.waitForApply(),
  };
}
