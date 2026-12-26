import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { zipSync } from 'fflate';
import { MusicStore } from '../src/music/store.js';
import { MusicPackResources } from '../src/broadcast-config/music-pack-resources.js';
import { readPackArchive } from '../src/broadcast-config/legacy-pack/manifest.js';
import { defaultMusicConfig } from '@mizar/protocol/music';
import { portableMusicDraft, musicAssetRef } from '../src/broadcast-config/music-assets.js';
import { afterEach, expect, test } from 'vitest';
import { getBuiltinResolvedPreset } from '@mizar/hud-config';
import type {
  ActiveBroadcastSnapshot,
  BroadcastProfile,
  BroadcastProfileDocument,
} from '@mizar/broadcast-config';
import { createBuiltinModules } from '../src/broadcast-config/builtin-modules.js';
import {
  BroadcastProfileStore,
  type ProfileStoreOptions,
} from '../src/broadcast-config/profile-store.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

const builtins = createBuiltinModules();
const hud = builtins.find((module) => module.kind === 'hud')!;
const program = builtins.find((module) => module.kind === 'program')!;
if (hud.kind !== 'hud' || program.kind !== 'program') throw new Error('fixture_invalid');

const resolvedHud = {
  renderer: 'native',
  config: getBuiltinResolvedPreset(),
  overlays: {
    pause: { enabled: true, visual: 'legacy' },
    chat: { enabled: true, placement: 'auto' },
  },
  accent: { source: 'fixed', value: '#113355' },
} as const;
const camera = {
  format: 'mizar.camera-config',
  version: 2,
  name: '有效运镜',
  automaticEnabled: true,
  maps: [],
} as const;
const profile = (): BroadcastProfile => ({
  id: randomUUID(),
  revision: randomUUID(),
  name: '测试方案',
  hud: hud.value,
  program: { ...program.value, tokens: { 'pulse.blue': '#123456' } },
  music: null,
  camera: { ...camera, maps: [] },
});

const initial = (): BroadcastProfileDocument => ({
  schemaVersion: 2,
  revision: randomUUID(),
  profiles: [profile()],
  activeSnapshot: {
    sourceProfile: null,
    revision: randomUUID(),
    resolved: {
      hud: resolvedHud,
      program: program.value,
      music: null,
      camera: { ...camera, maps: [] },
    },
    lock: { resources: [], tools: [] },
  },
});

async function fixture(overrides: Partial<ProfileStoreOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mizar-profile-test-'));
  roots.push(root);
  const path = join(root, 'broadcast-config.json');
  const seed = initial();
  const options: ProfileStoreOptions = {
    path,
    initial: async () => seed,
    withApplyGuard: async (operation) => operation(() => true),
    withReferenceGuard: async (operation) => operation(),
    isDeleting: async () => false,
    resolve: async <K extends keyof BroadcastProfileDocument['activeSnapshot']['resolved']>(
      kind: K,
      value: BroadcastProfile[K],
    ) => ({
      value: (kind === 'hud'
        ? resolvedHud
        : value) as BroadcastProfileDocument['activeSnapshot']['resolved'][K],
      lock: { resources: [], tools: [] },
    }),
    reconcile: async () => {},
    diagnostic: () => {},
    ...overrides,
  };
  return {
    root,
    path,
    store: new BroadcastProfileStore(options),
    restart: () => new BroadcastProfileStore(options),
  };
}

test('saved profile and partial activation do not overwrite the whole last-known-good snapshot', async () => {
  let failCamera = true;
  const { store, restart, path } = await fixture({
    reconcile: async (kind) => {
      if (kind === 'camera' && failCamera) throw new Error('camera_busy');
    },
  });
  await store.load();
  const start = store.view.activeSnapshot;
  const draft = store.view.profiles[0]!;
  const saved = await store.save({ ...draft, camera: null }, draft.revision);
  expect(store.view.live).toEqual(start);
  const result = await store.apply(saved.id, saved.revision, start.revision);
  expect(result.applied).toBe(false);
  expect(result.view.failures).toEqual({ camera: 'camera_busy' });
  expect(result.view.live.resolved.program).toEqual(saved.program);
  expect(result.view.live.resolved.camera).toEqual(start.resolved.camera);
  expect(JSON.parse(await readFile(path, 'utf8')).activeSnapshot).toEqual(start);

  const running = restart();
  await running.load();
  expect(running.view.live).toEqual(start);
  failCamera = false;
  const success = await running.apply(saved.id, saved.revision, start.revision);
  expect(success.applied).toBe(true);
  expect(JSON.parse(await readFile(path, 'utf8')).activeSnapshot).toEqual(success.view.live);
});

test('updater trial keeps exact old bytes, then commits saved edits and historical effective values separately', async () => {
  const { store, root, path } = await fixture({ deferMigration: true });
  const legacyResolved = initial().activeSnapshot;
  const orphan = { ...program, name: '仅保存的节目', id: randomUUID() };
  const active: ActiveBroadcastSnapshot = {
    schemaVersion: 1,
    revision: legacyResolved.revision,
    sourcePreset: null,
    adjusted: true,
    moduleRevisions: {
      camera: randomUUID(),
      hud: randomUUID(),
      music: randomUUID(),
      program: randomUUID(),
    },
    resolved: legacyResolved.resolved,
    lock: legacyResolved.lock,
  };
  const presets = ['方案一', '方案二'].map((name) => ({
    schemaVersion: 1,
    id: randomUUID(),
    revision: randomUUID(),
    name,
    origin: null,
    opaqueModules: [],
    bindings: [
      { kind: 'hud', mode: 'use', moduleId: hud.id },
      { kind: 'program', mode: 'use', moduleId: program.id },
      { kind: 'music', mode: 'off' },
      { kind: 'camera', mode: 'off' },
    ],
  }));
  const oldProgram = { ...program.value, tokens: { 'pulse.blue': '#392103' } };
  const old = JSON.stringify(
    {
      version: 1,
      receipts: { obsolete: { reason: 'discarded' } },
      document: {
        schemaVersion: 1,
        modules: [hud, program, orphan],
        presets,
        active,
        previousActive: null,
      },
      consumers: {
        program: {
          applied: { ...active, resolved: { ...active.resolved, program: oldProgram } },
          error: 'dependency_unavailable',
        },
      },
    },
    null,
    2,
  );
  await writeFile(path, old);
  await store.load();
  expect(await readFile(path, 'utf8')).toBe(old);
  expect(store.view.writable).toBe(false);
  const draft = store.view.profiles[0]!;
  await expect(store.save(draft, draft.revision)).rejects.toThrow(
    'broadcast_migration_startup_pending',
  );
  await store.confirmStartup();
  expect(store.view.writable).toBe(true);
  const persisted = JSON.parse(await readFile(path, 'utf8'));
  expect(Object.keys(persisted).sort()).toEqual([
    'activeSnapshot',
    'profiles',
    'revision',
    'schemaVersion',
  ]);
  expect(persisted.activeSnapshot.resolved.program).toEqual(oldProgram);
  expect(persisted.profiles.map((profile: BroadcastProfile) => profile.name)).toEqual([
    '方案一',
    '方案二',
    '恢复 · 仅保存的节目',
  ]);
  const saved = await store.save({ ...draft, program: oldProgram }, draft.revision);
  expect(store.view.profiles[1]!.program).not.toEqual(saved.program);
  expect(await readdir(root)).toEqual(['broadcast-config.json']);
});

test('a corrupt legacy active capture never replaces the old input', async () => {
  const { store, path } = await fixture();
  const old = '{"version":1,"receipts":{},"document":{"schemaVersion":1}}';
  await writeFile(path, old);
  await expect(store.load()).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(old);
});

test('update trial with only split legacy data does not create an unreadable file before startup confirmation', async () => {
  const { store, path } = await fixture({ deferMigration: true });
  await store.load();
  expect(store.view.writable).toBe(false);
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  await store.confirmStartup();
  expect(store.view.writable).toBe(true);
  expect(JSON.parse(await readFile(path, 'utf8')).schemaVersion).toBe(2);
});

// A small valid PCM file (not external media) exercises the same byte validator.
function pcm(sample = 0) {
  const bytes = Buffer.alloc(46);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(38, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(8000, 24);
  bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(2, 40);
  bytes.writeInt16LE(sample, 44);
  return bytes;
}

test('startup orphan cleanup only deletes old unreferenced media, not reused or in-flight uploads', async () => {
  const { root } = await fixture();
  const path = join(root, 'music');
  const previous = new MusicStore(path);
  const old = await previous.installTrackAsset('old.wav', pcm(1));
  const reuse = await previous.installTrackAsset('reuse.wav', pcm(2));
  const music = new MusicStore(path);
  await music.captureStartupTracks();
  await music.load();
  await music.prepareRuntimeMigration();
  await music.bindPersistence({
    read: async () => ({
      config: defaultMusicConfig(),
      revision: randomUUID(),
      automaticEnabled: true,
    }),
    commit: async () => {
      throw new Error('unexpected_write');
    },
  });
  const reused = await music.installTrackAsset('reuse.wav', pcm(2));
  const pending = music.installTrackAsset('new.wav', pcm(3));
  await music.cleanupOrphanTracks(new Set());
  expect(await music.trackPath(reused.id)).toContain(reuse.id);
  expect(await music.trackPath((await pending).id)).toBeTruthy();
  await expect(music.trackPath(old.id)).rejects.toThrow();
});

test('legacy pack assets migrate once before confirmation into ordinary media, with old bytes kept on failed migration', async () => {
  const { root, path } = await fixture();
  const packs = join(root, 'music-packs');
  await mkdir(packs);
  const music = new MusicStore(join(root, 'music'));
  const resources = new MusicPackResources(packs, join(root, 'assets'));
  const track = pcm(4);
  const packageId = randomUUID();
  const version = '1.0.0';
  const resourceId = 'local:mizar-pack:' + packageId;
  const archive = Buffer.from(
    zipSync(
      {
        'manifest.json': Buffer.from(
          JSON.stringify({
            format: 'mizar.pack',
            formatVersion: 1,
            packageId,
            version,
            name: 'Test',
            author: '',
            modules: [],
            presets: [],
            dependencies: [],
            requirements: [],
            files: [
              {
                id: 'track',
                path: 'assets/track.wav',
                mediaType: 'audio/wav',
                bytes: track.length,
                sha256: createHash('sha256').update(track).digest('hex'),
              },
            ],
          }),
        ),
        'assets/track.wav': track,
      },
      { level: 0 },
    ),
  );
  const digest = (await readPackArchive(archive)).digest;
  const packPath = join(
    packs,
    createHash('sha256')
      .update(JSON.stringify([resourceId, version]))
      .digest('hex') + '.mizarpack',
  );
  const ref = { resource: { id: resourceId, version, digest }, fileId: 'track' };
  const seed = initial();
  const draft = portableMusicDraft(defaultMusicConfig(), true);
  const group = Object.values(draft.groups)[0]!;
  group.tracks.push({ entryId: randomUUID(), name: 'Track', asset: ref, startMs: 0, endMs: null });
  seed.profiles[0]!.music = draft;
  seed.activeSnapshot.resolved.music = draft;
  seed.activeSnapshot.lock.resources = [ref.resource];
  const original = JSON.stringify(seed);
  await writeFile(path, original);
  const create = () =>
    new BroadcastProfileStore({
      path,
      initial: async () => seed,
      deferMigration: true,
      migrateAssets: (document) => resources.migrateDocument(document, music),
      withApplyGuard: async (op) => op(() => true),
      withReferenceGuard: async (op) => op(),
      isDeleting: async () => false,
      resolve: async () => {
        throw new Error('unexpected');
      },
      reconcile: async () => {},
      diagnostic: () => {},
    });
  const failed = create();
  await failed.load();
  await failed.confirmStartup();
  expect(failed.view.assetMigrationBlocked).toBe(true);
  expect(await readFile(path, 'utf8')).toBe(original);
  await writeFile(packPath, archive);
  const migrated = create();
  await migrated.load();
  expect(await readFile(path, 'utf8')).toBe(original);
  await migrated.confirmStartup();
  const saved = JSON.parse(await readFile(path, 'utf8')) as BroadcastProfileDocument;
  const expected = musicAssetRef(createHash('sha256').update(track).digest('hex') + '.wav');
  expect(Object.values(saved.profiles[0]!.music!.groups)[0]!.tracks[0]!.asset).toEqual(expected);
  expect(saved.activeSnapshot.lock.resources).toEqual([expected.resource]);
  expect(await readFile(packPath)).toEqual(archive);
  expect(await readFile(await music.trackPath(expected.fileId))).toEqual(track);
  const restarted = create();
  await restarted.load();
  expect(restarted.view.writable).toBe(true);
});
