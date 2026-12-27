import { parseDocument } from 'yaml';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { safePath } from '../infrastructure/safe-path.js';

export const MULNX_REPOSITORY = 'Co1Swet/takesense';
const LEGACY_REPOSITORY = 'Co1Swet/MulNX_CS2';
const RELEASE_TAG = /^[\w.+-]{1,100}$/;
const TAKE_SENSE_ASSET = 'TakeSense.7z';
export const SEVEN_ZIP = {
  version: '26.04',
  url: 'https://github.com/ip7z/7zip/releases/download/26.04/7zr.exe',
  sha256: '256feca8e274e5da655e2a284fabafd9f554365eb164862089dacd4e8276d282',
};
export interface MulnxRelease {
  id: number;
  assetId: number;
  tag: string;
  publishedAt: string;
  url: string;
  size: number;
  sha256: string;
}
/** Persisted legacy receipts retain the original URL; new downloads use the canonical upstream. */
export function mulnxReleaseRoot(release: Pick<MulnxRelease, 'tag' | 'url'>) {
  if (!RELEASE_TAG.test(release.tag)) throw new Error('mulnx_url_forbidden');
  for (const [repository, root] of [
    [MULNX_REPOSITORY, 'TakeSense'],
    [LEGACY_REPOSITORY, 'MulNX'],
  ] as const) {
    if (
      release.url === `https://github.com/${repository}/releases/download/${release.tag}/${root}.7z`
    )
      return root;
  }
  throw new Error('mulnx_url_forbidden');
}

export const MULNX_LAUNCHER = 'CS2Injector/CS2Injector.exe';
export const MULNX_PACKS = 'CS2OBTool/CameraSystem/CamPacks';
const MULNX_AUTO_LAUNCH = 'CS2Injector/CS2BootLoader/Config/auto.yaml';

function mulnxLaunchConfig(root: ReturnType<typeof mulnxReleaseRoot>) {
  return root === 'TakeSense'
    ? {
        file: 'Config/CS2Injector_Refl.yaml',
        gamePath: 'CS2BootLoader.gamePath',
        options: 'CS2BootLoader.launchOptions',
      }
    : {
        file: 'CS2Injector/CS2BootLoader/Config/config.yaml',
        gamePath: 'path',
        options: 'launchOptions',
      };
}
export function sameMulnxAsset(a: MulnxRelease, b: MulnxRelease) {
  return (
    a.id === b.id &&
    a.assetId === b.assetId &&
    a.sha256 === b.sha256 &&
    a.size === b.size &&
    a.tag === b.tag &&
    a.publishedAt === b.publishedAt &&
    a.url === b.url
  );
}
const execute = promisify(execFile);
export const MULNX_MAX_ARCHIVE = 64 * 1024 * 1024;
const MAX_ARCHIVE = MULNX_MAX_ARCHIVE;
const MAX_EXPANDED = 512 * 1024 * 1024;

/** Resolve the newest published upstream release, including Betas; never fall back silently. */
export async function latestMulnxRelease(
  readMetadata: (url: string) => Promise<unknown>,
): Promise<MulnxRelease> {
  const data = await readMetadata(
    `https://api.github.com/repos/${MULNX_REPOSITORY}/releases?per_page=20`,
  );
  const releases = z
    .array(
      z.object({
        id: z.number().int().positive(),
        draft: z.boolean(),
        published_at: z.string().nullable(),
        tag_name: z.string(),
        assets: z.array(
          z.object({
            id: z.number().int().positive(),
            name: z.string(),
            digest: z.string().nullable().optional(),
            size: z.number().int(),
            browser_download_url: z.string(),
          }),
        ),
      }),
    )
    .parse(data)
    .filter((r) => !r.draft && r.published_at && Number.isFinite(Date.parse(r.published_at)))
    .sort((a, b) => Date.parse(b.published_at!) - Date.parse(a.published_at!));
  const release = releases[0];
  const asset = release?.assets.find((a) => a.name === TAKE_SENSE_ASSET);
  const sha256 = asset?.digest?.replace(/^sha256:/, '') ?? '';
  if (
    !release ||
    !asset ||
    !release.published_at ||
    !RELEASE_TAG.test(release.tag_name) ||
    asset.size < 1 ||
    asset.size > MAX_ARCHIVE ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    asset.browser_download_url !==
      `https://github.com/${MULNX_REPOSITORY}/releases/download/${release.tag_name}/${TAKE_SENSE_ASSET}`
  )
    throw new Error('mulnx_latest_release_incomplete');
  return {
    id: release.id,
    assetId: asset.id,
    tag: release.tag_name,
    publishedAt: release.published_at,
    url: asset.browser_download_url,
    size: asset.size,
    sha256,
  };
}

export async function fileSha256(path: string): Promise<string> {
  const file = await open(path, 'r');
  const digest = createHash('sha256');
  try {
    for await (const chunk of file.createReadStream({ autoClose: false }) as AsyncIterable<Buffer>)
      digest.update(chunk);
  } finally {
    await file.close();
  }
  return digest.digest('hex');
}

function safeArchivePath(path: string, root: 'MulNX' | 'TakeSense') {
  const normalized = path.replaceAll('\\', '/');
  const parts = normalized.split('/');
  return (
    normalized === root ||
    (parts[0] === root &&
      parts.every(
        (p) =>
          p.length > 0 &&
          p !== '.' &&
          p !== '..' &&
          !/[<>:"|?*]/.test(p) &&
          [...p].every((c) => c.charCodeAt(0) >= 32) &&
          !/[. ]$/.test(p) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p),
      ))
  );
}

/** Use the bundled, checksum-verified extractor; reject paths/links before extracting. */
export async function extractMulnx(
  extractor: string,
  archive: string,
  destination: string,
  rootName: 'MulNX' | 'TakeSense',
) {
  const { stdout } = await execute(extractor, ['l', '-slt', '-sccUTF-8', archive], {
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
  });
  const listing = stdout.split('----------')[1];
  if (!listing) throw new Error('mulnx_archive_listing_invalid');
  const entries = listing.trim().split(/\r?\n\s*\r?\n/);
  const names = new Set<string>();
  let total = 0;
  if (entries.length > 8192) throw new Error('mulnx_archive_entry_budget');
  for (const entry of entries) {
    const path = /^Path = (.+)$/m.exec(entry.replaceAll('\r', ''))?.[1];
    const size = Number(/^Size = (\d+)$/m.exec(entry.replaceAll('\r', ''))?.[1] ?? 0);
    const canonical = path?.replaceAll('\\', '/').toLowerCase();
    if (
      !path ||
      !canonical ||
      !safeArchivePath(path, rootName) ||
      names.has(canonical) ||
      /^(Symbolic Link|Hard Link) = .+/m.test(entry) ||
      !Number.isSafeInteger(size) ||
      (total += size) > MAX_EXPANDED
    )
      throw new Error('mulnx_archive_unsafe');
    names.add(canonical);
  }
  await mkdir(destination, { recursive: false });
  await execute(extractor, ['x', '-y', '-sccUTF-8', `-o${destination}`, archive], {
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  let count = 0,
    bytes = 0;
  const visit = async (directory: string) => {
    for (const entry of await readdir(directory)) {
      const path = join(directory, entry),
        stat = await lstat(path);
      if (
        ++count > 8192 ||
        stat.isSymbolicLink() ||
        !safeArchivePath(relative(destination, path), rootName)
      )
        throw new Error('mulnx_extracted_unsafe');
      if (stat.isDirectory()) await visit(path);
      else if (!stat.isFile() || stat.nlink !== 1 || (bytes += stat.size) > MAX_EXPANDED)
        throw new Error('mulnx_extracted_unsafe');
    }
  };
  await visit(destination);
  const root = resolve(destination, rootName);
  for (const file of [MULNX_LAUNCHER, 'CS2OBTool/CS2OBTool.dll']) {
    const stat = await lstat(join(root, file));
    if (!stat.isFile() || stat.size < 1024) throw new Error('mulnx_release_layout_unsupported');
  }
  const packs = await lstat(join(root, MULNX_PACKS));
  if (!packs.isDirectory()) throw new Error('mulnx_camera_resources_missing');
  await readMulnxLaunchConfig(root, rootName);
  return { root, files: count, bytes };
}

export async function readMulnxLaunchConfig(root: string, rootName: 'MulNX' | 'TakeSense') {
  const spec = mulnxLaunchConfig(rootName);
  const path = await safePath(root, spec.file);
  const readConfig = async (filename: string) => {
    const stat = await lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 64 * 1024)
      throw new Error('mulnx_launcher_config_invalid');
    return readFile(filename, 'utf8');
  };
  const auto = await readConfig(await safePath(root, MULNX_AUTO_LAUNCH));
  if (
    (auto.match(/^autoLaunch[ \t]*:/gm) ?? []).length !== 1 ||
    !/^autoLaunch[ \t]*:[ \t]*false[ \t]*(?:#.*)?$/m.test(auto)
  )
    throw new Error('mulnx_launcher_config_unsupported');
  const port = await readConfig(
    await safePath(root, 'CS2Injector/WebSocketManager/Config/config.yaml'),
  ).catch((error: unknown) => {
    if (rootName === 'MulNX' && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (
    port !== null &&
    ((port.match(/^port[ \t]*:/gm) ?? []).length !== 1 ||
      !/^port[ \t]*:[ \t]*55203[ \t]*(?:#.*)?$/m.test(port))
  )
    throw new Error('mulnx_launcher_config_unsupported');
  const source = await readConfig(path);
  const document = parseDocument(source, { uniqueKeys: true });
  const field = (key: string) => new RegExp(`^${key.replaceAll('.', '\\.')}[ \t]*:[^\r\n]*`, 'gm');
  const executable: unknown = document.get(spec.gamePath);
  const pathLine = field(spec.gamePath);
  const optionsLine = field(spec.options);
  const reshadeLine = rootName === 'TakeSense' ? field('CS2HelperController.injectReshade') : null;
  if (
    document.errors.length ||
    document.warnings.length ||
    typeof executable !== 'string' ||
    typeof document.get(spec.options) !== 'string' ||
    (source.match(pathLine) ?? []).length !== 1 ||
    (source.match(optionsLine) ?? []).length !== 1 ||
    (reshadeLine && (source.match(reshadeLine) ?? []).length !== 1)
  )
    throw new Error('mulnx_launcher_config_unsupported');
  return {
    source,
    path,
    spec,
    pathLine,
    optionsLine,
    reshadeLine,
    executable,
  };
}
