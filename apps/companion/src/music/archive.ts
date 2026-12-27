import { readBoundedZip } from '@mizar/resource-pack-contract/zip32';
import { z } from 'zod';
import {
  musicGroupSchema,
  MUSIC_GROUPS,
  MUSIC_TRACK_MAX_BYTES,
  MUSIC_ARCHIVE_MAX_BYTES as MUSIC_MAX_BYTES,
} from '@mizar/protocol/music';
export { MUSIC_MAX_BYTES };

export const AUDIO_EXTENSION = /\.(wav|mp3|ogg|flac|m4a)$/i;
export function audioBytes(name: string, bytes: Buffer): boolean {
  const ext = name.split('.').at(-1)?.toLowerCase();
  if (!bytes.length || bytes.length > MUSIC_TRACK_MAX_BYTES) return false;
  if (ext === 'wav')
    return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WAVE';
  if (ext === 'flac') return bytes.toString('ascii', 0, 4) === 'fLaC';
  if (ext === 'ogg') return bytes.toString('ascii', 0, 4) === 'OggS';
  if (ext === 'm4a') return bytes.toString('ascii', 4, 8) === 'ftyp';
  return (
    ext === 'mp3' &&
    (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 255 && (bytes[1]! & 224) === 224))
  );
}
function requireZip(ok: unknown): asserts ok {
  if (!ok) throw new Error('music_archive_invalid');
}
function relativePath(path: string): boolean {
  return (
    path.length <= 240 &&
    !/[\\:]/.test(path) &&
    [...path].every((c) => c.charCodeAt(0) >= 32) &&
    path
      .split('/')
      .every(
        (p) =>
          p &&
          p !== '.' &&
          p !== '..' &&
          !/[. ]$/.test(p) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      )
  );
}
const packGroup = musicGroupSchema.omit({ tracks: true }).extend({
  tracks: z
    .array(
      z
        .object({
          path: z.string().max(240),
          startMs: z.number().int().min(0).max(86_400_000).default(0),
          endMs: z.number().int().min(1).max(86_400_000).nullable().default(null),
        })
        .strict(),
    )
    .max(64),
});
const manifestSchema = z
  .object({
    format: z.literal('mizar.local-music'),
    version: z.literal(1),
    groups: z
      .object(
        Object.fromEntries(MUSIC_GROUPS.map((g) => [g, packGroup])) as Record<
          (typeof MUSIC_GROUPS)[number],
          typeof packGroup
        >,
      )
      .strict(),
  })
  .strict();

/** Bounded ZIP32 reader. No filesystem extraction. Official resource authorization is separate. */
export async function readMusicPack(zip: Buffer) {
  const entries = readBoundedZip(zip, {
    archiveBytes: MUSIC_MAX_BYTES,
    files: 129,
    totalBytes: MUSIC_MAX_BYTES,
    entryBytes: (name) => (name === 'music.json' ? 128 * 1024 : MUSIC_TRACK_MAX_BYTES),
    path: (name) => requireZip(relativePath(name)),
    allowDirectory: true,
    error: 'music_archive_invalid',
  });
  for (const [name, bytes] of entries)
    if (name !== 'music.json') requireZip(AUDIO_EXTENSION.test(name) && audioBytes(name, bytes));
  const manifest = manifestSchema.parse(
    JSON.parse(entries.get('music.json')?.toString('utf8') ?? 'null'),
  );
  const referenced = new Set<string>();
  for (const group of MUSIC_GROUPS)
    for (const track of manifest.groups[group].tracks) {
      requireZip(
        relativePath(track.path) &&
          track.path !== 'music.json' &&
          entries.has(track.path) &&
          (track.endMs === null || track.endMs > track.startMs),
      );
      referenced.add(track.path);
    }
  requireZip(entries.size === referenced.size + 1);
  return { manifest, entries };
}
