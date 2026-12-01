import { createHash } from 'node:crypto';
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
import { afterEach, describe, expect, it } from 'vitest';
import { PACK_ID } from '@mizar/resource-pack-contract';
import {
  ResourceStoreError,
  type PrepareOfficialResource,
} from '../../src/resource-store/contract.js';
import { ResourceStore } from '../../src/resource-store/store.js';

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const roots: string[] = [];
const stores: ResourceStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mizar-resources-'));
  roots.push(root);
  const store = await ResourceStore.open({ root });
  stores.push(store);
  return { root, store };
}

const prepare =
  (version: string, data = '0123456789'): PrepareOfficialResource =>
  async ({ directory, onProgress }) => {
    await mkdir(join(directory, 'replay'), { recursive: true });
    await writeFile(join(directory, 'replay/video.mp4'), data);
    onProgress(Buffer.byteLength(data));
    return { version, sha256: hash(data) };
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
      preparedVersion: null,
      rollbackVersion: null,
    });
    const pointer1 = JSON.parse(await readFile(join(packRoot, 'current.json'), 'utf8'));
    expect(pointer1).toMatchObject({ version: '1.0.0', directory: '1.0.0' });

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
    expect(read.bytes.toString('utf8')).toBe('second-payload');
  });

  it('preserves active version and cleans staging when repair fails', async () => {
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
    const read = await store.read(PACK_ID, 'replay/video.mp4');
    expect(read.bytes.toString('utf8')).toBe('stable-bytes');
  });

  it('supports HTTP Range requests and rejects invalid ranges or path traversal', async () => {
    const { root, store } = await setup();
    await store.repair(PACK_ID, prepare('1.0.0', '0123456789'));

    const partial = await store.read(PACK_ID, 'replay/video.mp4', 'bytes=2-5');
    expect(partial.partial).toBe(true);
    expect(partial.start).toBe(2);
    expect(partial.end).toBe(5);
    expect(partial.totalBytes).toBe(10);
    expect(partial.bytes.toString('utf8')).toBe('2345');

    const suffix = await store.read(PACK_ID, 'replay/video.mp4', 'bytes=-3');
    expect(suffix.start).toBe(7);
    expect(suffix.bytes.toString('utf8')).toBe('789');

    await expect(store.read(PACK_ID, 'replay/video.mp4', 'bytes=99-100')).rejects.toThrow(
      'resource_range_invalid',
    );
    await expect(store.read(PACK_ID, '../current.json')).rejects.toThrow(
      /resource_path_(?:invalid|unsafe)/,
    );

    await symlink('/etc/passwd', join(root, 'epl-default/1.0.0/replay/escape.txt')).catch(() => {});
    await expect(store.read(PACK_ID, 'replay/escape.txt')).rejects.toThrow();
  });
});
