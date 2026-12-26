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
