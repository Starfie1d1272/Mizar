import { createHash, randomUUID } from 'node:crypto';
import { zipSync } from 'fflate';
import { defaultMusicConfig } from '@mizar/protocol/music';
import { portableMusicDraft } from '../../src/broadcast-config/music-assets.js';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { BroadcastProfile, BroadcastProfileDocument } from '@mizar/broadcast-config';
import { buildApp } from '../../src/app.js';

test('profile save, copy, ZIP import and isolated Program display exercise the actual Companion routes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-broadcast-profiles-'));
  const app = buildApp({
    obsConfigPath: join(root, 'obs.json'),
    matchManifestPath: join(root, 'match.json'),
  });
  const origin = 'http://127.0.0.1:3000';
  const headers = { host: '127.0.0.1:3000', origin };
  const route = '/operator/broadcast-profiles/';
  const get = (url: string) => app.inject({ url, headers: { host: headers.host } });
  const post = (path: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url: route + path,
      headers,
      payload: payload as Record<string, unknown>,
    });
  try {
    const result = await get('/local/v1/broadcast-profiles');
    expect(result.statusCode, result.body).toBe(200);
    const initial = result.json() as BroadcastProfileDocument & { templates: BroadcastProfile[] };
    const template = initial.templates[0]!;
    const current = initial.profiles[0]!;
    const display = await get('/local/v1/broadcast-display-config');
    expect(display.statusCode, display.body).toBe(200);
    expect(Object.keys(display.json()).sort()).toEqual(['activeRevision', 'hud', 'program']);
    const saved = await post('save', {
      expectedRevision: current.revision,
      profile: {
        ...current,
        program: { ...template.program, tokens: { 'pulse.blue': '#112244' } },
      },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const draft = saved.json() as BroadcastProfile;
    expect((await get('/local/v1/broadcast-display-config')).json()).toEqual(display.json());
    const stale = await post('save', { profile: current, expectedRevision: current.revision });
    expect(stale.statusCode, stale.body).toBe(409);
    const applied = await post('apply', {
      id: draft.id,
      revision: draft.revision,
      activeRevision: initial.activeSnapshot.revision,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({ applied: true, failures: {} });
    const disk = JSON.parse(
      await readFile(join(root, 'broadcast-config.json'), 'utf8'),
    ) as BroadcastProfileDocument;
    expect(disk.activeSnapshot.resolved.program.tokens).toEqual({ 'pulse.blue': '#112244' });
    const exported = await post('export', { id: draft.id, revision: draft.revision });
    expect(exported.statusCode, exported.body).toBe(200);
    const imports = [];
    for (let run = 0; run < 2; run++) {
      const imported = await app.inject({
        method: 'POST',
        url: route + 'import',
        headers: { ...headers, 'content-type': 'application/x-mizar-profile-zip' },
        payload: exported.rawPayload,
      });
      expect(imported.statusCode, imported.body).toBe(200);
      imports.push(imported.json<BroadcastProfile[]>()[0]!);
    }
    expect(imports[0]?.id).not.toEqual(imports[1]?.id);
    expect(imports[0]?.id).not.toEqual(draft.id);
    expect(imports[0]?.program).toEqual(draft.program);
    const afterImport = (
      await get('/local/v1/broadcast-profiles')
    ).json<BroadcastProfileDocument>();
    expect(afterImport.activeSnapshot).toEqual(disk.activeSnapshot);
    expect(
      (
        await app.inject({
          url: '/local/v1/broadcast-profiles',
          headers: { host: 'external.example' },
        })
      ).statusCode,
    ).toBe(403);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('split legacy configuration backup survives unconfirmed upgrade and is removed after native startup acknowledgement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-split-backup-'));
  const { MusicStore } = await import('../../src/music/store.js');
  const music = new MusicStore(join(root, 'music'));
  await music.load();
  const legacy = join(root, 'music', 'state.json');
  const bytes = await readFile(legacy);
  const token = 'startup-test-token';
  const previous = process.env.MIZAR_UPDATE_READY_EVENT;
  process.env.MIZAR_UPDATE_READY_EVENT = 'test-event';
  const productRuntime = {
    artifactSha256: '0'.repeat(64),
    gitSha: '0'.repeat(40),
    instanceId: 'startup-test',
    controlToken: token,
    stop: () => {},
  };
  const app = buildApp({
    obsConfigPath: join(root, 'obs.json'),
    matchManifestPath: join(root, 'match.json'),
    productRuntime,
  });
  try {
    const headers = { host: '127.0.0.1:3000' };
    const before = await app.inject({ url: '/local/v1/broadcast-profiles', headers });
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().writable).toBe(false);
    expect(
      (await readdir(join(root, 'music'))).some((name) => name.startsWith('state.json.backup-')),
    ).toBe(true);
    expect(await readFile(legacy)).toEqual(bytes);
    const result = await app.inject({
      method: 'POST',
      url: '/runtime/startup-confirmed',
      headers: { ...headers, 'x-runtime-token': token },
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(
      (await readdir(join(root, 'music'))).some((name) => name.startsWith('state.json.backup-')),
    ).toBe(false);
    expect(await readFile(legacy)).toEqual(bytes);
    expect(
      JSON.parse(await readFile(join(root, 'broadcast-config.json'), 'utf8')).schemaVersion,
    ).toBe(2);
  } finally {
    await app.close();
    if (previous === undefined) delete process.env.MIZAR_UPDATE_READY_EVENT;
    else process.env.MIZAR_UPDATE_READY_EVENT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('actual local import accepts legacy media over 128 MiB and rejects renamed larger ordinary ZIP', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-large-legacy-'));
  const app = buildApp({
    obsConfigPath: join(root, 'obs.json'),
    matchManifestPath: join(root, 'match.json'),
  });
  const headers = {
    host: '127.0.0.1:3000',
    origin: 'http://127.0.0.1:3000',
    'content-type': 'application/x-mizar-profile-zip',
  };
  const post = (payload: Buffer) =>
    app.inject({ method: 'POST', url: '/operator/broadcast-profiles/import', headers, payload });
  try {
    const files: Record<string, Uint8Array> = {};
    const manifestFiles = [];
    const music = portableMusicDraft(defaultMusicConfig(), true);
    const tracks = [];
    for (let index = 0; index < 5; index++) {
      // Original generated silent samples, individually below 32 MiB.
      const audio = Buffer.alloc(26 * 1024 * 1024);
      audio.write('RIFF', 0);
      audio.writeUInt32LE(audio.length - 8, 4);
      audio.write('WAVEfmt ', 8);
      audio.writeUInt32LE(16, 16);
      audio.writeUInt16LE(1, 20);
      audio.writeUInt16LE(1, 22);
      audio.writeUInt32LE(8000, 24);
      audio.writeUInt32LE(16000, 28);
      audio.writeUInt16LE(2, 32);
      audio.writeUInt16LE(16, 34);
      audio.write('data', 36);
      audio.writeUInt32LE(audio.length - 44, 40);
      audio.writeInt16LE(index, 44);
      const id = 'track-' + index;
      const path = 'assets/' + id + '.wav';
      files[path] = audio;
      manifestFiles.push({
        id,
        path,
        mediaType: 'audio/wav',
        bytes: audio.length,
        sha256: createHash('sha256').update(audio).digest('hex'),
      });
      tracks.push({
        entryId: randomUUID(),
        asset: { package: '$self', fileId: id },
        name: id,
        startMs: 0,
        endMs: null,
      });
    }
    const module = Buffer.from(
      JSON.stringify({
        module: 'music',
        schemaVersion: 1,
        name: 'Large legacy collection',
        value: {
          ...music,
          groups: { ...music.groups, waiting: { ...music.groups.waiting, tracks } },
        },
      }),
    );
    files['music.json'] = module;
    manifestFiles.push({
      id: 'music',
      path: 'music.json',
      mediaType: 'application/json',
      bytes: module.length,
      sha256: createHash('sha256').update(module).digest('hex'),
    });
    const manifest = {
      format: 'mizar.pack',
      formatVersion: 1,
      packageId: randomUUID(),
      version: '1.0.0',
      name: 'Large legacy',
      author: '',
      modules: [
        { entryId: 'music', module: 'music', schemaVersion: 1, fileId: 'music', required: true },
      ],
      presets: [],
      dependencies: [],
      requirements: [],
      files: manifestFiles,
    };
    const legacy = Buffer.from(
      zipSync({ ...files, 'manifest.json': Buffer.from(JSON.stringify(manifest)) }, { level: 0 }),
    );
    expect(legacy.length).toBeGreaterThan(128 * 1024 * 1024);
    const imported = await post(legacy);
    expect(imported.statusCode, imported.body).toBe(200);
    expect(imported.json<BroadcastProfile[]>()[0]?.music?.groups.waiting.tracks).toHaveLength(5);
    const after = await app.inject({
      url: '/local/v1/broadcast-profiles',
      headers: { host: headers.host },
    });
    const count = after.json<BroadcastProfileDocument>().profiles.length;
    const fake = Buffer.from(zipSync({ ...files, 'config.json': Buffer.from('{}') }, { level: 0 }));
    expect(fake.length).toBeGreaterThan(128 * 1024 * 1024);
    expect((await post(fake)).statusCode).toBe(400);
    const final = await app.inject({
      url: '/local/v1/broadcast-profiles',
      headers: { host: headers.host },
    });
    expect(final.json<BroadcastProfileDocument>().profiles.length).toBe(count);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
