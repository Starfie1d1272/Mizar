import { createHash, randomUUID } from 'node:crypto';
import { zipSync } from 'fflate';
import { z } from 'zod';
import { MUSIC_GROUPS } from '@mizar/protocol/music';
import {
  boundModules,
  PROFILE_ZIP_MAX_BYTES,
  LEGACY_PROFILE_PACK_MAX_BYTES,
  broadcastProfileSchema,
  type AssetRef,
  type BroadcastProfile,
  type ModuleKind,
  type MulnxToolRef,
  type ResourceRef,
} from '@mizar/broadcast-config';
import { readBoundedZip } from '@mizar/resource-pack-contract/zip32';
import { audioBytes } from '../music/archive.js';
import type { MusicStore } from '../music/store.js';
import { musicAssetRef, readMusicAsset } from './music-assets.js';
import { validPackImage, type MusicPackResources } from './music-pack-resources.js';
import { analyzePackDrafts } from './legacy-pack/drafts.js';
import { PACK_LIMITS, readPackArchive } from './legacy-pack/manifest.js';

const limit = PROFILE_ZIP_MAX_BYTES;
export const PROFILE_ARCHIVE_LIMIT = LEGACY_PROFILE_PACK_MAX_BYTES;
const configLimit = 4 * 1024 * 1024;
const config = z.strictObject({
  format: z.literal('mizar.broadcast-profiles'),
  version: z.literal(1),
  profiles: z.array(broadcastProfileSchema).min(1).max(128),
});
type Media = { bytes: Buffer; name: string; mediaType: string };

function assetKey(ref: AssetRef) {
  return JSON.stringify([ref.resource.id, ref.resource.version, ref.resource.digest, ref.fileId]);
}

async function mapAssets(profile: BroadcastProfile, map: (ref: AssetRef) => Promise<AssetRef>) {
  const copy = structuredClone(profile);
  for (const key of Object.keys(copy.program.assets))
    copy.program.assets[key] = await map(copy.program.assets[key]!);
  if ('panelAssets' in copy.hud)
    for (const key of Object.keys(copy.hud.panelAssets))
      copy.hud.panelAssets[key] = await map(copy.hud.panelAssets[key]!);
  if (copy.music)
    for (const group of MUSIC_GROUPS)
      for (const track of copy.music.groups[group].tracks) track.asset = await map(track.asset);
  if (copy.camera)
    for (const camera of copy.camera.maps)
      if (camera.openingSound) camera.openingSound.asset = await map(camera.openingSound.asset);
  return copy;
}
function local(ref: ResourceRef) {
  return /^local:(music|broadcast|mizar-pack):/.test(ref.id);
}
function mediaType(name: string) {
  const ext = name.split('.').at(-1)?.toLowerCase();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png' || ext === 'webp') return `image/${ext}`;
  if (ext && ['wav', 'mp3', 'ogg', 'flac', 'm4a'].includes(ext)) return `audio/${ext}`;
  throw new Error('resource_unsupported');
}
function assetPath(bytes: Buffer, name: string) {
  const type = mediaType(name);
  if (!(type.startsWith('audio/') ? audioBytes(name, bytes) : validPackImage(bytes, type)))
    throw new Error('resource_damaged');
  return `assets/${createHash('sha256').update(bytes).digest('hex')}.${name.split('.').at(-1)!.toLowerCase()}`;
}
export async function exportProfiles(
  profiles: BroadcastProfile[],
  music: MusicStore,
  resources: MusicPackResources,
) {
  const files = new Map<string, Buffer>();
  const mapped = new Map<string, AssetRef>();
  let total = 0;
  const source = await Promise.all(
    profiles.map((profile) =>
      mapAssets(profile, async (ref) => {
        if (!local(ref.resource)) return ref;
        const cached = mapped.get(assetKey(ref));
        if (cached) return cached;
        const file = ref.resource.id.startsWith('local:music:')
          ? { name: ref.fileId, bytes: await readMusicAsset(music, ref) }
          : await resources.readAsset(ref);
        const path = assetPath(file.bytes, file.name);
        if (!files.has(path)) {
          total += file.bytes.length;
          files.set(path, file.bytes);
        }
        if (total > limit) throw new Error('package_budget_exceeded');
        const digest = path.slice(7, 71);
        const asset = { resource: { id: 'embedded:profile', version: '1', digest }, fileId: path };
        mapped.set(assetKey(ref), asset);
        return asset;
      }),
    ),
  );
  const manifest = Buffer.from(
    JSON.stringify(
      config.parse({
        format: 'mizar.broadcast-profiles',
        version: 1,
        profiles: source,
      }),
    ),
  );
  if (manifest.length > configLimit || total + manifest.length > limit)
    throw new Error('package_budget_exceeded');
  const zip = Buffer.from(
    zipSync(
      Object.fromEntries([
        ['config.json', manifest],
        ...[...files].sort(([a], [b]) => a.localeCompare(b)),
      ]),
      { level: 0, mtime: new Date(2000, 0, 1) },
    ),
  );
  if (zip.length > limit) throw new Error('package_budget_exceeded');
  return zip;
}

function toolFromLegacy(resource: ResourceRef): MulnxToolRef {
  const match = /^upstream:mulnx:([1-9][0-9]*):([1-9][0-9]*)$/.exec(resource.id);
  if (!match) throw new Error('capability_unsupported');
  return {
    kind: 'upstream',
    release: {
      repository: 'Co1Swet/MulNX_CS2',
      releaseId: Number(match[1]),
      assetId: Number(match[2]),
      tag: resource.version,
      archiveSha256: resource.digest,
    },
  };
}

async function legacyProfiles(zip: Buffer, defaultProfile: () => BroadcastProfile) {
  const archive = await readPackArchive(zip);
  const { manifest } = archive;
  const source = {
    id: `local:mizar-pack:${manifest.packageId}`,
    version: manifest.version,
    digest: archive.digest,
  };
  const dependencies = new Map(manifest.dependencies.map((item) => [item.alias, item.resource]));
  const fileInfo = new Map(manifest.files.map((item) => [item.id, item]));
  const lookup = (key: string) => {
    const ref = key === '$self' ? source : dependencies.get(key);
    if (!ref) throw new Error('dependency_missing');
    return ref;
  };
  const analyzed = analyzePackDrafts({
    manifestBytes: archive.manifestBytes,
    files: archive.files,
    source,
    refs: {
      asset: (ref) => ({ resource: lookup(ref.package), fileId: ref.fileId }),
      resource: (ref) => lookup(ref.package),
      tool: (ref) => toolFromLegacy(lookup(ref.package)),
    },
    supports: () => false,
  });
  if (analyzed.entries.some((item) => item.status !== 'ready'))
    throw new Error('capability_unsupported');
  const batch = analyzed.prepare();
  const used = new Set<string>();
  const profiles = batch.presets.map((preset) => {
    const values = boundModules(preset, batch.modules);
    const profile = { ...defaultProfile(), name: preset.name };
    for (const [kind, module] of values) {
      if (module) used.add(module.id);
      (profile as unknown as Record<ModuleKind, unknown>)[kind] = module?.value ?? null;
    }
    return profile;
  });
  for (const module of batch.modules)
    if (!used.has(module.id))
      profiles.push({ ...defaultProfile(), name: module.name, [module.kind]: module.value });
  const file = (ref: AssetRef) => {
    if (assetKey({ resource: source, fileId: ref.fileId }) !== assetKey(ref)) return undefined;
    const info = fileInfo.get(ref.fileId);
    const bytes = info && archive.files.get(info.path);
    if (!bytes || !info) throw new Error('resource_damaged');
    const name = info.path.split('/').at(-1)!;
    if (mediaType(name) !== info.mediaType) throw new Error('resource_damaged');
    return { bytes, name, mediaType: info.mediaType };
  };
  return { profiles, file };
}
export async function importProfiles(
  zip: Buffer,
  music: MusicStore,
  resources: MusicPackResources,
  defaultProfile: () => BroadcastProfile,
) {
  const referenced = new Set<string>();
  let files: Map<string, Buffer> | undefined;
  // Use the same bounded reader for ordinary and historical ZIP32. Parse only one payload type.
  try {
    files = readBoundedZip(zip, {
      archiveBytes: limit,
      files: PACK_LIMITS.files,
      requiredEntry: 'config.json',
      totalBytes: limit,
      entryBytes: (name) =>
        name === 'config.json'
          ? configLimit
          : /\.(png|jpe?g|webp)$/i.test(name)
            ? 10 * 1024 * 1024
            : 32 * 1024 * 1024,
      path: (name) => {
        if (name === 'config.json') return;
        if (!/^assets\/[a-f0-9]{64}\.(png|jpe?g|webp|wav|mp3|ogg|flac|m4a)$/.test(name))
          throw new Error('package_invalid');
      },
      error: 'package_invalid',
    });
  } catch {
    /* Old container has a different manifest and path vocabulary. */
  }
  let profiles: BroadcastProfile[];
  let file: (ref: AssetRef) => Media | undefined;
  if (files) {
    const entries = files;
    const doc = config.parse(JSON.parse(entries.get('config.json')?.toString('utf8') ?? 'null'));
    profiles = doc.profiles;
    file = ({ resource, fileId }) => {
      if (resource.id !== 'embedded:profile') return undefined;
      if (resource.version !== '1' || resource.digest !== fileId.slice(7, 71))
        throw new Error('resource_damaged');
      const bytes = entries.get(fileId);
      const name = fileId.split('/').at(-1)!;
      if (!bytes || assetPath(bytes, name) !== fileId) throw new Error('resource_damaged');
      referenced.add(fileId);
      return { name, bytes, mediaType: mediaType(name) };
    };
  } else {
    const converted = await legacyProfiles(zip, defaultProfile);
    profiles = converted.profiles;
    file = converted.file;
  }
  if (!profiles.length || profiles.length > 128) throw new Error('package_invalid');
  const planned = new Map<string, Media>();
  // Fully validate the profiles and declared assets before touching local storage.
  const plannedProfiles = await Promise.all(
    profiles.map((profile) =>
      mapAssets(broadcastProfileSchema.parse(profile), async (ref) => {
        const value =
          file(ref) ??
          (ref.resource.id.startsWith('local:mizar-pack:')
            ? await resources.readAsset(ref)
            : undefined);
        if (!value) return ref;
        const path = assetPath(value.bytes, value.name);
        planned.set(path, value);
        const fileId = path.slice(7);
        return value.mediaType.startsWith('audio/')
          ? musicAssetRef(fileId)
          : {
              resource: {
                id: `local:broadcast:${fileId}`,
                version: '1',
                digest: fileId.slice(0, 64),
              },
              fileId,
            };
      }),
    ),
  );
  if (files && files.size !== referenced.size + 1) throw new Error('package_invalid');
  for (const item of planned.values())
    if (item.mediaType.startsWith('audio/')) await music.installTrackAsset(item.name, item.bytes);
    else await resources.installAsset(item.name, item.bytes, item.mediaType);
  return plannedProfiles.map((profile) => ({
    ...profile,
    id: randomUUID(),
    revision: randomUUID(),
  }));
}
