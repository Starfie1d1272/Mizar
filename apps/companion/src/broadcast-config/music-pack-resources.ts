import { canonicalJson } from '@mizar/hud-config';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { PACK_LIMITS, readPackArchive } from './legacy-pack/manifest.js';
import {
  assetRefSchema,
  parseBroadcastProfileDocument,
  type BroadcastProfileDocument,
  type AssetRef,
  type ResourceRef,
} from '@mizar/broadcast-config';
import { collectBroadcastResources } from './migrate-profile-document.js';
import { musicAssetRef } from './music-assets.js';
import { SerialCommitQueue } from '../infrastructure/serial-commit.js';
import { replaceDurableFile } from '../infrastructure/durable-json.js';
import { ensureDirectory } from '../resource-store/files.js';
import { safePath } from '../infrastructure/safe-path.js';
import { audioBytes } from '../music/archive.js';
import type { MusicStore } from '../music/store.js';

/** Inspect raster headers before serving bytes; SVG and other active content are unsupported. */
export function validPackImage(bytes: Buffer, mediaType: string): boolean {
  if (bytes.length > 10 * 1024 * 1024) return false;
  let width = 0,
    height = 0;
  if (
    mediaType === 'image/png' &&
    bytes.length >= 45 &&
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
    bytes.readUInt32BE(8) === 13 &&
    bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    let offset = 8;
    let imageData = false,
      end = false;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12) return false;
      if (
        crc32(bytes.subarray(offset + 4, offset + 8 + length)) !==
        bytes.readUInt32BE(offset + 8 + length)
      )
        return false;
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      if (type === 'IDAT') imageData = true;
      offset += length + 12;
      if (type === 'IEND') {
        end = length === 0 && offset === bytes.length;
        break;
      }
    }
    if (!imageData || !end) return false;
    width = bytes.readUInt32BE(16);
    height = bytes.readUInt32BE(20);
  } else if (
    mediaType === 'image/jpeg' &&
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes.at(-2) === 0xff &&
    bytes.at(-1) === 0xd9
  ) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++]!;
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        ) &&
        length >= 7
      ) {
        height = bytes.readUInt16BE(offset + 3);
        width = bytes.readUInt16BE(offset + 5);
        break;
      }
      offset += length;
    }
  } else if (
    mediaType === 'image/webp' &&
    bytes.length >= 30 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP' &&
    bytes.readUInt32LE(4) + 8 === bytes.length
  ) {
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      width = bytes.readUIntLE(24, 3) + 1;
      height = bytes.readUIntLE(27, 3) + 1;
    } else if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      width = bytes.readUInt16LE(26) & 0x3fff;
      height = bytes.readUInt16LE(28) & 0x3fff;
    } else if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
    }
  }
  return width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 32_000_000;
}

/** Immutable local source for share-package assets; it owns no configuration. */
export class MusicPackResources {
  private readonly queue = new SerialCommitQueue();
  constructor(
    private readonly root: string,
    private readonly assetRoot: string,
  ) {}
  private filename(id: string, version: string) {
    return `${createHash('sha256')
      .update(JSON.stringify([id, version]))
      .digest('hex')}.mizarpack`;
  }
  private async readStoredBytes(name: string) {
    const path = await safePath(this.root, name);
    const before = await lstat(path);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== before.dev ||
        stat.ino !== before.ino ||
        stat.size > PACK_LIMITS.total
      )
        throw new Error('resource_damaged');
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
    return bytes;
  }
  private async readStored(name: string) {
    return readPackArchive(await this.readStoredBytes(name));
  }
  private async readArchive(ref: ResourceRef) {
    if (!/^local:mizar-pack:[0-9a-f-]{36}$/i.test(ref.id) || !/^[a-f0-9]{64}$/.test(ref.digest))
      throw new Error('resource_missing');
    let archive: Awaited<ReturnType<MusicPackResources['readStored']>>;
    try {
      archive = await this.readStored(this.filename(ref.id, ref.version));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error('resource_missing', { cause: error });
      throw new Error('resource_damaged', { cause: error });
    }
    if (
      `local:mizar-pack:${archive.manifest.packageId}` !== ref.id ||
      archive.manifest.version !== ref.version ||
      archive.digest !== ref.digest
    )
      throw new Error('resource_damaged');
    return archive;
  }
  /** A verified asset from a user ZIP is stored once, independently of profiles. */
  async installAsset(name: string, bytes: Buffer, mediaType: string): Promise<AssetRef> {
    const ext = name.split('.').at(-1)?.toLowerCase();
    if (
      !ext ||
      !validPackImage(bytes, mediaType) ||
      (!((ext === 'jpg' || ext === 'jpeg') && mediaType === 'image/jpeg') &&
        mediaType !== `image/${ext}`)
    )
      throw new Error('resource_unsupported');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const fileId = `${digest}.${ext}`;
    const ref = { resource: { id: `local:broadcast:${fileId}`, version: '1', digest }, fileId };
    return this.queue.run(async () => {
      await ensureDirectory(this.assetRoot);
      const path = await safePath(this.assetRoot, fileId);
      const current = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!current) await replaceDurableFile(path, () => bytes);
      await this.readAsset(ref);
      return ref;
    });
  }
  async read(ref: AssetRef): Promise<{ name: string; bytes: Buffer }> {
    const asset = await this.readAsset(ref);
    if (!asset.mediaType.startsWith('audio/')) throw new Error('resource_unsupported');
    return asset;
  }
  async readAsset(ref: AssetRef): Promise<{ name: string; bytes: Buffer; mediaType: string }> {
    if (ref.resource.id.startsWith('local:broadcast:')) {
      const match = /^([a-f0-9]{64})\.(png|jpe?g|webp)$/.exec(ref.fileId);
      if (
        !match ||
        ref.resource.id !== `local:broadcast:${ref.fileId}` ||
        ref.resource.version !== '1' ||
        ref.resource.digest !== match[1]
      )
        throw new Error('resource_damaged');
      const path = await safePath(this.assetRoot, ref.fileId);
      const stat = await lstat(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size > 10 * 1024 * 1024
      )
        throw new Error('resource_damaged');
      const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const observed = await handle.stat();
        if (observed.ino !== stat.ino || observed.dev !== stat.dev || observed.size !== stat.size)
          throw new Error('resource_damaged');
        const bytes = await handle.readFile();
        const mediaType = `image/${match[2] === 'jpg' ? 'jpeg' : match[2]}`;
        if (
          createHash('sha256').update(bytes).digest('hex') !== match[1] ||
          !validPackImage(bytes, mediaType)
        )
          throw new Error('resource_damaged');
        return { name: ref.fileId, bytes, mediaType };
      } finally {
        await handle.close();
      }
    }
    return this.readLegacyAsset(ref, await this.readArchive(ref.resource));
  }
  private readLegacyAsset(
    ref: AssetRef,
    archive: Awaited<ReturnType<MusicPackResources['readArchive']>>,
  ) {
    const descriptor = archive.manifest.files.find((file) => file.id === ref.fileId);
    const bytes = descriptor && archive.files.get(descriptor.path);
    const ext = descriptor?.path.split('.').at(-1)?.toLowerCase();
    if (!descriptor || !bytes) throw new Error('resource_missing');
    if (descriptor.mediaType.startsWith('audio/')) {
      if (descriptor.mediaType !== `audio/${ext}` || !audioBytes(descriptor.path, bytes))
        throw new Error('resource_damaged');
    } else if (['image/png', 'image/jpeg', 'image/webp'].includes(descriptor.mediaType)) {
      if (!validPackImage(bytes, descriptor.mediaType)) throw new Error('resource_damaged');
    } else throw new Error('resource_unsupported');
    return { name: descriptor.path.split('/').at(-1)!, bytes, mediaType: descriptor.mediaType };
  }
  /** Existing containers are read once per referenced pack; each verified item is installed
   * as normal content-addressed media before the document is allowed to commit. */
  async migrateDocument(
    document: BroadcastProfileDocument,
    music: MusicStore,
  ): Promise<BroadcastProfileDocument> {
    if (
      ![
        ...document.profiles.flatMap(collectBroadcastResources),
        ...collectBroadcastResources(document.activeSnapshot.resolved),
      ].some((ref) => ref.id.startsWith('local:mizar-pack:'))
    )
      return document;
    const groups = new Map<string, Map<string, AssetRef>>();
    const assets = new Map<string, AssetRef>();
    const visit = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const ref = assetRefSchema.safeParse(value);
      if (ref.success && ref.data.resource.id.startsWith('local:mizar-pack:')) {
        const key = canonicalJson(ref.data.resource);
        let group = groups.get(key);
        if (!group) groups.set(key, (group = new Map()));
        group.set(canonicalJson(ref.data), ref.data);
        return;
      }
      for (const item of Object.values(value)) visit(item);
    };
    visit(document);
    // Only one decoded historical archive is live at a time; retain small AssetRefs,
    // not media buffers from every installed pack.
    for (const group of groups.values()) {
      const source = group.values().next().value!.resource;
      const archive = await this.readArchive(source);
      for (const [key, ref] of group) {
        const item = this.readLegacyAsset(ref, archive);
        const installed = item.mediaType.startsWith('audio/')
          ? musicAssetRef((await music.installTrackAsset(item.name, item.bytes)).id)
          : await this.installAsset(item.name, item.bytes, item.mediaType);
        assets.set(key, installed);
      }
    }
    const replace = (value: unknown): unknown => {
      if (!value || typeof value !== 'object') return value;
      const ref = assetRefSchema.safeParse(value);
      if (ref.success && ref.data.resource.id.startsWith('local:mizar-pack:')) {
        const installed = assets.get(canonicalJson(ref.data));
        if (!installed) throw new Error('resource_missing');
        return installed;
      }
      if (Array.isArray(value)) return value.map(replace);
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replace(item)]));
    };
    const candidate = parseBroadcastProfileDocument(replace(document));
    const refs = collectBroadcastResources(candidate.activeSnapshot.resolved);
    if (
      [...candidate.profiles.flatMap(collectBroadcastResources), ...refs].some((ref) =>
        ref.id.startsWith('local:mizar-pack:'),
      )
    )
      throw new Error('resource_unsupported');
    const previousLocks = new Set(document.activeSnapshot.lock.resources.map(canonicalJson));
    const installedLocks = new Set(
      [...assets.values()].map((item) => canonicalJson(item.resource)),
    );
    if (
      refs.some(
        (ref) => !previousLocks.has(canonicalJson(ref)) && !installedLocks.has(canonicalJson(ref)),
      )
    )
      throw new Error('broadcast_resource_unverified');
    candidate.activeSnapshot.lock.resources = refs;
    // Representation-only migration preserves profile revisions and the effective selection.
    return parseBroadcastProfileDocument(candidate);
  }
  async materialize(ref: AssetRef, music: MusicStore): Promise<string> {
    const asset = await this.read(ref);
    return (await music.installTrackAsset(asset.name, asset.bytes)).id;
  }
}
