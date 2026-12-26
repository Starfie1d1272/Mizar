import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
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
