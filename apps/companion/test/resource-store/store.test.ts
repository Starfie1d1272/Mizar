import { createHash } from 'node:crypto';
import http from 'node:http';
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { PACK_ID } from '@mizar/resource-pack-contract';
import { encodeArchive, jsonBytes, verifyPackBytes } from '@mizar/resource-pack-contract/content';
import {
  ResourceStoreError,
  type PrepareOfficialResource,
} from '../../src/resource-store/contract.js';
import {
  createProduction,
  type ProductionDependencies,
} from '../../src/program-scenes/production.js';
import { registerCompanionStaticWeb } from '../../src/resource-store/runtime.js';
import { ResourceStore } from '../../src/resource-store/store.js';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const roots: string[] = [];
const stores: ResourceStore[] = [];

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup(activateWhenSafe?: (commit: () => Promise<void>) => Promise<boolean>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mizar-resources-'));
  roots.push(root);
  const store = await ResourceStore.open({
    root,
    ...(activateWhenSafe ? { activateWhenSafe } : {}),
  });
  stores.push(store);
  return { root, store };
}

const prepare =
  (version: string, data = '0123456789'): PrepareOfficialResource =>
  async ({ directory, onProgress }) => {
    await mkdir(join(directory, 'replay'), { recursive: true });
    await writeFile(join(directory, 'replay/video.mp4'), data);
    onProgress(Buffer.byteLength(data));
    return {
      version,
      sha256: hash(data),
      manifestDigest: hash(`manifest-${version}-${data}`),
    };
  };

describe('Resource Store (single-pointer atomic layout)', () => {
  it('installs under epl-default/<version>, switches current.json atomically, and prunes old versions', async () => {
    const { root, store } = await setup();
    const packRoot = join(root, 'epl-default');
    expect(store.getStatus(PACK_ID).phase).toBe('missing');

    await store.repair(PACK_ID, prepare('1.0.0', 'first-payload'));
    expect(store.getStatus(PACK_ID)).toMatchObject({
      packId: PACK_ID,
      phase: 'ready',
      activeVersion: '1.0.0',
      activeSha256: hash('first-payload'),
    });
    const pointer1 = JSON.parse(await readFile(join(packRoot, 'current.json'), 'utf8'));
    expect(pointer1).toMatchObject({
      version: '1.0.0',
      sha256: hash('first-payload'),
      directory: '1.0.0',
    });

    await store.repair(PACK_ID, prepare('1.1.0', 'second-payload'));
    expect(store.getStatus(PACK_ID).activeVersion).toBe('1.1.0');
    const entries = await readdir(packRoot);
    expect(entries).toContain('1.1.0');
    expect(entries).toContain('current.json');
    expect(entries).toContain('staging');
    expect(entries).not.toContain('1.0.0');

    await store.close();
    const reopened = await ResourceStore.open({ root });
    stores.push(reopened);
    expect(reopened.getStatus(PACK_ID).phase).toBe('ready');
    expect(reopened.getStatus(PACK_ID).activeVersion).toBe('1.1.0');
    const read = await reopened.read(PACK_ID, 'replay/video.mp4');
    expect((await readStream(read.stream)).toString('utf8')).toBe('second-payload');
  });

  it('creates an isolated directory on same-version repair and switches atomically', async () => {
    const { root, store } = await setup();
    await store.repair(PACK_ID, prepare('1.0.0', 'v1-old'));
    await store.repair(PACK_ID, prepare('1.0.0', 'v1-repaired'));
    const pointer = JSON.parse(await readFile(join(root, 'epl-default/current.json'), 'utf8'));
    expect(pointer.version).toBe('1.0.0');
    expect(pointer.directory).toMatch(/^1\.0\.0-[a-f0-9]{8}$/);
    const read = await store.read(PACK_ID, 'replay/video.mp4');
    expect((await readStream(read.stream)).toString('utf8')).toBe('v1-repaired');
  });

  it('defers activation and preserves active version when activateWhenSafe returns false', async () => {
    let allow = true;
    const { root, store } = await setup(async (commit) => {
      if (!allow) return false;
      await commit();
      return true;
    });
    await store.repair(PACK_ID, prepare('1.0.0', 'stable-bytes'));

    allow = false;
    await expect(store.repair(PACK_ID, prepare('1.1.0', 'new-bytes'))).rejects.toThrow(
      'resource_activation_deferred',
    );
    expect(store.getStatus(PACK_ID)).toMatchObject({
      phase: 'ready',
      activeVersion: '1.0.0',
      activeSha256: hash('stable-bytes'),
      failure: 'resource_activation_deferred',
    });
    expect(await readdir(join(root, 'epl-default/staging'))).toEqual([]);
    const read = await store.read(PACK_ID, 'replay/video.mp4');
    expect((await readStream(read.stream)).toString('utf8')).toBe('stable-bytes');
  });

  it('activates the verified pending pack when safe and prunes the previous version', async () => {
    let allow = true;
    const { root, store } = await setup(async (commit) => {
      if (!allow) return false;
      await commit();
      return true;
    });
    await store.repair(PACK_ID, prepare('1.0.0'));
    allow = false;
    await expect(store.repair(PACK_ID, prepare('1.1.0', 'pending-bytes'))).rejects.toThrow(
      'resource_activation_deferred',
    );
    await expect(store.activatePending()).resolves.toBe(false);

    allow = true;
    await expect(store.activatePending()).resolves.toBe(true);
    expect(store.getStatus(PACK_ID)).toMatchObject({
      phase: 'ready',
      activeVersion: '1.1.0',
      failure: null,
    });
    const read = await store.read(PACK_ID, 'replay/video.mp4');
    expect((await readStream(read.stream)).toString('utf8')).toBe('pending-bytes');
    const entries = await readdir(join(root, 'epl-default'));
    expect(entries).not.toContain('1.0.0');
    expect(entries).not.toContain('pending.json');
  });

  it('activates pending resources when an update releases its production reservation', async () => {
    let retry: Promise<boolean> | undefined;
    const production = createProduction({
      scenes: {
        get: () => ({ active: 'waiting' }),
        setResourceActivationPending: () => {},
      } as unknown as ProductionDependencies['scenes'],
      camera: () => undefined,
      demo: () => undefined,
      observer: { endProduction: () => {} },
      binding: () => undefined,
      waitForBroadcast: async () => {},
      obsExit: { previousUnconfirmed: false, record: async () => {}, wait: async () => {} },
      onResourceActivationAvailable: () => {
        retry = store.activatePending();
      },
      warn: () => {},
      error: () => {},
    });
    const { store } = await setup(production.withResourceActivation);
    await store.repair(PACK_ID, prepare('1.0.0'));
    expect(production.reserveUpdate()).toBe(true);
    await expect(store.repair(PACK_ID, prepare('1.1.0'))).rejects.toThrow(
      'resource_activation_deferred',
    );
    expect(store.getStatus(PACK_ID).activeVersion).toBe('1.0.0');

    production.releaseUpdate();
    await expect(retry).resolves.toBe(true);
    expect(store.getStatus(PACK_ID).activeVersion).toBe('1.1.0');
  });

  it('promotes a deferred pack on restart', async () => {
    const { root, store } = await setup(async () => false);
    await expect(store.repair(PACK_ID, prepare('1.0.0'))).rejects.toThrow(
      'resource_activation_deferred',
    );
    await store.close();

    const reopened = await ResourceStore.open({ root, activateWhenSafe: async () => false });
    stores.push(reopened);
    expect(reopened.getStatus(PACK_ID)).toMatchObject({
      phase: 'ready',
      activeVersion: '1.0.0',
      failure: null,
    });
    const packRoot = join(root, 'epl-default');
    const pointer = JSON.parse(await readFile(join(packRoot, 'current.json'), 'utf8'));
    expect(pointer.directory).toBe('1.0.0');
    expect(await readdir(packRoot)).not.toContain('pending.json');
  });

  it('preserves active version and cleans staging when repair fails (e.g. SHA-256 mismatch)', async () => {
    const { root, store } = await setup();
    await store.repair(PACK_ID, prepare('1.0.0', 'stable-bytes'));

    await expect(
      store.repair(PACK_ID, async ({ directory }) => {
        await writeFile(join(directory, 'partial.tmp'), 'bad');
        throw new ResourceStoreError('resource_archive_integrity');
      }),
    ).rejects.toThrow('resource_archive_integrity');

    expect(store.getStatus(PACK_ID)).toMatchObject({
      phase: 'ready',
      activeVersion: '1.0.0',
      failure: 'resource_archive_integrity',
    });
    expect(await readdir(join(root, 'epl-default/staging'))).toEqual([]);
  });

  it('streams HTTP Range requests and rejects invalid ranges, path traversal, and symlink escapes', async () => {
    const { root, store } = await setup();
    await store.repair(PACK_ID, prepare('1.0.0', '0123456789'));

    const partial = await store.read(PACK_ID, 'replay/video.mp4', 'bytes=2-5');
    expect(partial.partial).toBe(true);
    expect(partial.start).toBe(2);
    expect(partial.end).toBe(5);
    expect(partial.contentLength).toBe(4);
    expect(partial.totalBytes).toBe(10);
    expect((await readStream(partial.stream)).toString('utf8')).toBe('2345');

    const suffix = await store.read(PACK_ID, 'replay/video.mp4', 'bytes=-3');
    expect(suffix.start).toBe(7);
    expect((await readStream(suffix.stream)).toString('utf8')).toBe('789');

    await expect(store.read(PACK_ID, 'replay/video.mp4', 'bytes=99-100')).rejects.toThrow(
      'resource_range_invalid',
    );
    await expect(store.read(PACK_ID, '../current.json')).rejects.toThrow(
      /resource_path_(?:invalid|unsafe)/,
    );

    await symlink('/etc/passwd', join(root, 'epl-default/1.0.0/replay/escape.txt')).catch(() => {});
    await expect(store.read(PACK_ID, 'replay/escape.txt')).rejects.toThrow();

    await store.close();
    await writeFile(
      join(root, 'epl-default/current.json'),
      JSON.stringify({
        version: '1.0.0',
        sha256: hash('x'),
        manifestDigest: hash('y'),
        directory: '../outside',
      }),
    );
    const rejected = await ResourceStore.open({ root });
    stores.push(rejected);
    expect(rejected.getStatus(PACK_ID).phase).toBe('missing');
  });

  it('falls back to bundled Full static files when ResourceStore has no activeVersion', async () => {
    const webRoot = await mkdtemp(join(await realpath(tmpdir()), 'mizar-full-web-'));
    roots.push(webRoot);
    await writeFile(join(webRoot, 'index.html'), '<html></html>');
    await mkdir(join(webRoot, 'fixtures/epl-inferno-video/replay'), { recursive: true });
    await writeFile(
      join(webRoot, 'fixtures/epl-inferno-video/replay/manifest.json'),
      '{"bundled":true}',
    );
    const { store } = await setup();
    expect(store.getStatus(PACK_ID).activeVersion).toBeNull();

    const app = Fastify();
    registerCompanionStaticWeb(app, webRoot, () => store);
    const res = await app.inject({
      method: 'GET',
      url: '/fixtures/epl-inferno-video/replay/manifest.json',
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"bundled":true}');
    await app.close();
  });

  it('verifies real EPL ZIP structure and manifestDigest via verifyPackBytes', async () => {
    const entries = new Map<string, Buffer>();
    const add = (p: string, buf: Buffer) => entries.set(p, buf);
    for (const id of ['epl-inferno-video', 'epl-inferno-opening', 'epl-inferno-final-round']) {
      const frames = Buffer.from('{"f":1}\n');
      const events = Buffer.from('{"e":1}\n');
      const ctx = Buffer.from('{"c":1}');
      const cap = Buffer.from('{"cap":1}');
      const extra: Record<string, unknown> = {};
      if (id === 'epl-inferno-video') {
        const mp4 = Buffer.from('mp4-video-bytes');
        add(`fixtures/${id}/replay/background.mp4`, mp4);
        extra.video = { file: 'background.mp4', sha256: hash(mp4) };
      }
      add(`fixtures/${id}/replay/frames.jsonl`, frames);
      add(`fixtures/${id}/replay/events.jsonl`, events);
      add(`fixtures/${id}/replay/match-context.json`, ctx);
      add(`fixtures/${id}/replay/capture-manifest.json`, cap);
      add(
        `fixtures/${id}/replay/manifest.json`,
        jsonBytes({
          schemaVersion: 1,
          eventIndexSchemaVersion: 1,
          harnessVersion: 1,
          framesSha256: hash(frames),
          eventIndexSha256: hash(events),
          matchContextSha256: hash(ctx),
          captureManifestSha256: hash(cap),
          ...extra,
        }),
      );
    }
    const avatars: string[] = [];
    for (let i = 0; i < 10; i++) {
      const b = Buffer.from(`avatar-${i}`);
      const name = `${hash(b)}.jpg`;
      avatars.push(name);
      add(`fixtures/epl-inferno-video/media/${name}`, b);
    }
    add('fixtures/epl-inferno-video/provenance.json', jsonBytes({ avatars }));
    const mediaAssets: { path: string; sha256: string }[] = [];
    for (let i = 0; i < 12; i++) {
      const b = Buffer.from(`logo-${i}`);
      const rel = `fixture-media/epl-s24/logo-${i}.png`;
      add(rel, b);
      mediaAssets.push({ path: `apps/web/public/${rel}`, sha256: hash(b) });
    }
    add('provenance/epl-media.json', jsonBytes({ assets: mediaAssets }));
    add('provenance/third-party-notices.txt', Buffer.from('notices'));
    const files = [...entries.entries()].map(([path, buf]) => ({
      path,
      bytes: buf.length,
      sha256: hash(buf),
    }));
    const manifest = {
      schemaVersion: 1,
      packId: PACK_ID,
      packVersion: '1.0.0',
      compatibility: {
        resourceSchemaVersion: 1,
        minimumCoreVersion: '1.0.0',
        maximumCoreVersionExclusive: '2.0.0',
      },
      contentKind: 'recorded-replay',
      source: { repository: 'Starfie1d1272/Mizar', gitSha: 'a'.repeat(40) },
      totalBytes: files.reduce((s, f) => s + f.bytes, 0),
      files,
    };
    add('pack-manifest.json', jsonBytes(manifest));
    const zip = encodeArchive(entries);
    const verified = verifyPackBytes(zip);
    expect(verified.manifest.packVersion).toBe('1.0.0');
    expect(verified.entries.has('fixtures/epl-inferno-video/replay/background.mp4')).toBe(true);
  });

  it('streams 0-byte empty files cleanly and closes handle on abort', async () => {
    const { store } = await setup();
    const manifestDigest = hash('manifest-empty');
    await store.repair(PACK_ID, async ({ directory }) => {
      await mkdir(join(directory, 'replay'), { recursive: true });
      await writeFile(join(directory, 'replay/empty.txt'), Buffer.alloc(0));
      await writeFile(join(directory, 'replay/data.txt'), Buffer.from('0123456789'));
      return { version: '1.0.0', sha256: hash('zip-empty'), manifestDigest };
    });

    const emptyRes = await store.read(PACK_ID, 'replay/empty.txt');
    expect(emptyRes.totalBytes).toBe(0);
    expect(emptyRes.contentLength).toBe(0);
    const chunks: Buffer[] = [];
    for await (const chunk of emptyRes.stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).length).toBe(0);

    await expect(store.read(PACK_ID, 'replay/empty.txt', 'bytes=0-0')).rejects.toThrow(
      'resource_range_invalid',
    );

    const ac = new AbortController();
    const ranged = await store.read(PACK_ID, 'replay/data.txt', undefined, ac.signal);
    const closed = new Promise<void>((resolve) => ranged.stream.once('close', resolve));
    ac.abort(new Error('client_disconnected'));
    await closed;
    expect(ranged.stream.destroyed).toBe(true);
  });

  it('requires ref.digest in verifyExact matching only activeManifestDigest and checks files without streams', async () => {
    const { store } = await setup();
    const zipSha = hash('zip-sha-only');
    const manifestDigest = hash('manifest-digest-only');
    await store.repair(PACK_ID, async ({ directory }) => {
      await mkdir(join(directory, 'replay'), { recursive: true });
      await writeFile(join(directory, 'replay/data.json'), '{"ok":true}');
      return { version: '1.0.0', sha256: zipSha, manifestDigest };
    });

    await expect(store.verifyExact({ id: PACK_ID, version: '1.0.0' })).rejects.toThrow(
      'resource_not_ready',
    );
    await expect(
      store.verifyExact({ id: PACK_ID, version: '1.0.0', digest: zipSha }),
    ).rejects.toThrow('resource_not_ready');
    await expect(
      store.verifyExact({ id: PACK_ID, version: '1.0.0', digest: manifestDigest }),
    ).resolves.toBeUndefined();

    await expect(store.assertFile(PACK_ID, 'replay/data.json')).resolves.toBeUndefined();
    await expect(
      store.assertExactFile(
        { id: PACK_ID, version: '1.0.0', digest: manifestDigest },
        'replay/data.json',
      ),
    ).resolves.toBeUndefined();
    await expect(
      store.assertExactFile({ id: PACK_ID, version: '1.0.0', digest: zipSha }, 'replay/data.json'),
    ).rejects.toThrow('resource_not_ready');
    await expect(store.assertFile(PACK_ID, 'replay/missing.json')).rejects.toThrow(
      'resource_file_unknown',
    );
  });

  it('closes FileHandle promptly when a real HTTP Range client disconnects mid-stream', async () => {
    const webRoot = await mkdtemp(join(await realpath(tmpdir()), 'mizar-http-web-'));
    roots.push(webRoot);
    await writeFile(join(webRoot, 'index.html'), '<html></html>');

    const { root, store } = await setup();
    const payload = Buffer.alloc(2 * 1024 * 1024, 0x61);
    await store.repair(PACK_ID, async ({ directory }) => {
      await mkdir(join(directory, 'fixtures/epl-inferno-video/replay'), { recursive: true });
      await writeFile(join(directory, 'fixtures/epl-inferno-video/replay/background.mp4'), payload);
      return {
        version: '1.0.0',
        sha256: hash(payload),
        manifestDigest: hash('manifest-http-disconnect'),
      };
    });

    const app = Fastify();
    registerCompanionStaticWeb(app, webRoot, () => store);
    const address = await app.listen({ port: 0, host: '127.0.0.1' });

    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(
          `${address}/fixtures/epl-inferno-video/replay/background.mp4`,
          { headers: { Range: `bytes=0-${payload.length - 1}` } },
          (res) => {
            try {
              expect(res.statusCode).toBe(206);
            } catch (err) {
              req.destroy();
              reject(err);
              return;
            }
            res.once('data', () => {
              req.destroy();
              resolve();
            });
            res.once('error', () => resolve());
          },
        );
        req.once('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
          else resolve();
        });
      });

      // Allow close events to propagate, then verify directory pruning & re-read succeed cleanly.
      await new Promise((r) => setTimeout(r, 50));
      await store.repair(PACK_ID, prepare('1.1.0', 'next-payload'));
      expect(await readdir(join(root, 'epl-default'))).not.toContain('1.0.0');
      const next = await store.read(PACK_ID, 'replay/video.mp4');
      expect((await readStream(next.stream)).toString('utf8')).toBe('next-payload');
    } finally {
      await app.close();
    }
  });
});
