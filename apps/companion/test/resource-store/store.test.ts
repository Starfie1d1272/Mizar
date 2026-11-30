import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreparePack, StoreOptions, TrustedPack } from '../../src/resource-store/contract.js';
import { checkDescriptor, verifiedRead } from '../../src/resource-store/files.js';
import { ResourceStore } from '../../src/resource-store/store.js';
import { BroadcastReferenceQueue } from '../../src/broadcast-config/reference-queue.js';

const packId = 'official:epl-default';
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const fixture = (version: string, data = '0123456789'): TrustedPack => ({
  packId,
  packVersion: version,
  manifestSha256: hash(`manifest-${version}`),
  compatible: true,
  files: [{ path: 'replay/video.mp4', bytes: Buffer.byteLength(data), sha256: hash(data) }],
});
const roots: string[] = [];
const stores: ResourceStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup(overrides: Partial<StoreOptions> = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mizar-resources-'));
  roots.push(root);
  // Deliberately fake authorization boundary: only these independent known fixtures are trusted.
  const approved = new Map([
    ['v1', fixture('1')],
    ['v2', fixture('2', 'abcdefghij')],
  ]);
  const verifier = vi.fn(({ receipt }: { receipt: unknown }) => {
    const descriptor = approved.get(receipt as string);
    if (!descriptor) throw new Error('untrusted receipt');
    return Promise.resolve(structuredClone(descriptor));
  });
  const options: StoreOptions = {
    root,
    verifyTrustedPack: verifier,
    activateWhenSafe: async (commit) => {
      await commit();
      return true;
    },
    ...overrides,
  };
  const store = await ResourceStore.open(options);
  stores.push(store);
  return { root, store, options, verifier };
}
const prepare =
  (receipt = 'v1', data = '0123456789'): PreparePack =>
  async ({ directory, onProgress }) => {
    await mkdir(join(directory, 'replay'));
    await writeFile(join(directory, 'replay/video.mp4'), data);
    onProgress(Buffer.byteLength(data));
    return receipt;
  };

describe('Resource Store', () => {
  it('prunes unreferenced old versions after activation and restart', async () => {
    const { root, store, options } = await setup();
    const versions = join(root, hash(packId), 'versions');
    await store.installVerified(packId, prepare());
    const [first] = await readdir(versions);
    await store.installVerified(packId, prepare('v2', 'abcdefghij'), { packVersion: '2' });
    await store.installVerified(packId, prepare(), { force: true, packVersion: '1' });
    expect(await readdir(versions)).not.toContain(first);
    const orphan = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await mkdir(join(versions, orphan));
    await store.close();
    const restored = await ResourceStore.open(options);
    stores.push(restored);
    expect(await readdir(versions)).not.toContain(orphan);
    expect((await readdir(versions)).length).toBe(2);
  });
  it('keeps versions whose identity cannot be verified', async () => {
    const { root, store, options } = await setup({
      references: { run: (operation) => operation(), isReferenced: () => Promise.resolve(false) },
    });
    const versions = join(root, hash(packId), 'versions');
    const orphan = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    await mkdir(join(versions, orphan));
    await store.close();
    const restored = await ResourceStore.open(options);
    stores.push(restored);
    expect(await readdir(versions)).toContain(orphan);
  });
  it('checks references from the authenticated receipt even when cached content is damaged', async () => {
    let referenced = true;
    const { store } = await setup({
      packs: [{ packId, optional: true }],
      references: {
        run: (operation) => operation(),
        isReferenced: () => Promise.resolve(referenced),
      },
    });
    await store.installVerified(packId, prepare());
    const file = await store.resolveReadOnlyPath(packId, 'replay/video.mp4');
    await rm(file);
    await expect(store.removeOptional(packId)).rejects.toThrow('resource_in_use');
    referenced = false;
    await expect(store.removeOptional(packId)).resolves.toMatchObject({ phase: 'missing' });
  });
  it('serializes a new reference before the final optional removal check', async () => {
    const queue = new BroadcastReferenceQueue();
    let referenced = false;
    const { store } = await setup({
      packs: [{ packId, optional: true }],
      references: {
        run: (operation) => queue.run(operation),
        isReferenced: () => Promise.resolve(referenced),
      },
    });
    await store.installVerified(packId, prepare());
    let release!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const commit = queue.run(async () => {
      entered();
      await wait;
      referenced = true;
    });
    await started;
    const removal = store.removeOptional(packId);
    release();
    await commit;
    await expect(removal).rejects.toThrow('resource_in_use');
    expect((await store.read(packId, 'replay/video.mp4')).bytes.toString()).toBe('0123456789');
  });
  it('keeps interrupted deletion marked across restart until cleanup finishes', async () => {
    let interrupt = true;
    const { store, options } = await setup({
      packs: [{ packId, optional: true }],
      activateWhenSafe: async (commit) => {
        await commit();
        if (interrupt) throw new Error('interrupted');
        return true;
      },
      references: { run: (operation) => operation(), isReferenced: () => Promise.resolve(false) },
    });
    await store.installVerified(packId, prepare(), { activation: 'prepare-only' });
    await expect(store.removeOptional(packId)).rejects.toThrow('interrupted');
    await store.close();
    const restored = await ResourceStore.open(options);
    stores.push(restored);
    const ref = { id: packId, version: '1', digest: hash('manifest-1') };
    expect(await restored.isDeleting(ref)).toBe(true);
    await expect(restored.verifyExact(ref)).rejects.toThrow('resource_deleting');
    await expect(restored.installVerified(packId, prepare())).rejects.toThrow('resource_deleting');
    interrupt = false;
    await restored.removeOptional(packId);
    expect(await restored.isDeleting(ref)).toBe(false);
  });
  it('reads exact authenticated versions without following the active pointer', async () => {
    const { store } = await setup();
    await store.installVerified(packId, prepare());
    await store.installVerified(packId, prepare('v2', 'abcdefghij'), { packVersion: '2' });
    const ref = { id: packId, version: '1', digest: hash('manifest-1') };
    await store.verifyExact(ref);
    expect((await store.readExact(ref, 'replay/video.mp4')).bytes.toString()).toBe('0123456789');
    await expect(store.verifyExact({ ...ref, digest: hash('wrong') })).rejects.toThrow(
      'resource_not_ready',
    );
    expect((await store.read(packId, 'replay/video.mp4')).bytes.toString()).toBe('abcdefghij');
  });
  it('cancels and rejects concurrent operations/writers while preserving old ready bytes', async () => {
    const { store, options } = await setup();
    await store.installVerified(packId, prepare());
    await expect(ResourceStore.open(options)).rejects.toThrow('resource_store_locked');
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = store.repair(packId, async ({ signal }) => {
      started();
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener(
          'abort',
          () => reject(new DOMException('Cancelled', 'AbortError')),
          { once: true },
        ),
      );
      return 'v2';
    });
    await ready;
    await expect(store.repair(packId, prepare())).rejects.toThrow('resource_operation_conflict');
    store.cancel(packId);
    await expect(pending).rejects.toThrow();
    expect(store.getStatus(packId)).toMatchObject({
      phase: 'failed',
      failure: 'resource_cancelled',
      activeVersion: '1',
    });
    expect((await store.read(packId, 'replay/video.mp4')).bytes.toString()).toBe('0123456789');
  });

  it('recovers the verified previous version when the activated version loses content after an interruption', async () => {
    const { store, options } = await setup();
    await store.installVerified(packId, prepare());
    await store.installVerified(packId, prepare('v2', 'abcdefghij'), { packVersion: '2' });
    const damaged = await store.resolveReadOnlyPath(packId, 'replay/video.mp4');
    await rm(damaged);
    await store.close();
    const restored = await ResourceStore.open(options);
    stores.push(restored);
    expect(restored.getStatus(packId)).toMatchObject({ phase: 'failed', activeVersion: '1' });
    expect((await restored.read(packId, 'replay/video.mp4')).bytes.toString()).toBe('0123456789');
  });

  it('enforces paths, types, sizes and link rejection at the store boundary', async () => {
    for (const path of [
      '../secret.json',
      '/secret.json',
      'C:/secret.json',
      'replay\\video.mp4',
      'a/../secret.json',
      'CON.json',
      'secret.json ',
      'payload.js',
    ]) {
      expect(() =>
        checkDescriptor(
          { ...fixture('1'), files: [{ path, bytes: 10, sha256: hash('0123456789') }] },
          packId,
        ),
      ).toThrow();
    }
    expect(() =>
      checkDescriptor(
        {
          ...fixture('1'),
          files: [fixture('1').files[0]!, { ...fixture('1').files[0]!, path: 'REPLAY/VIDEO.mp4' }],
        },
        packId,
      ),
    ).toThrow();
    expect(() =>
      checkDescriptor(
        { ...fixture('1'), files: [{ ...fixture('1').files[0]!, bytes: 1024 ** 3 }] },
        packId,
      ),
    ).toThrow();
    const { root, store } = await setup();
    const outside = join(root, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'video.mp4'), '0123456789');
    await expect(
      store.installVerified(packId, async ({ directory }) => {
        await symlink(
          outside,
          join(directory, 'replay'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );
        return 'v1';
      }),
    ).rejects.toThrow('resource_path_unsafe');
    expect(store.getStatus(packId).activeVersion).toBeNull();
  });

  it('refuses a file changed after validation starts, including same-sized content', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'mizar-toctou-'));
    roots.push(root);
    const data = Buffer.alloc(128 * 1024, 42);
    const path = join(root, 'video.mp4');
    await writeFile(path, data);
    let changed = false;
    await expect(
      verifiedRead(
        root,
        { path: 'video.mp4', bytes: data.length, sha256: hash(data) },
        new AbortController().signal,
        async () => {
          if (!changed) {
            changed = true;
            await writeFile(path, Buffer.alloc(data.length, 43));
          }
        },
      ),
    ).rejects.toThrow('resource_integrity_failed');
  });
});
