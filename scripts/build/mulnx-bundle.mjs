import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Buffer } from 'node:buffer';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL, URL } from 'node:url';

const execute = promisify(execFile);

/** Build-only GitHub reader: use the workflow's existing CLI identity, never ship it. */
export async function buildMetadata(url, run = execute) {
  const target = new URL(url);
  if (
    target.protocol !== 'https:' ||
    target.hostname !== 'api.github.com' ||
    target.username ||
    target.password ||
    target.port ||
    target.hash ||
    target.pathname !== '/repos/ip7z/7zip/contents/DOC/License.txt'
  )
    throw new Error('mulnx_build_metadata_target');
  let stdout;
  try {
    ({ stdout } = await run(
      'gh',
      ['api', '--hostname', 'github.com', target.pathname + target.search],
      {
        encoding: 'utf8',
        timeout: 20_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
    ));
  } catch (error) {
    const status = /HTTP ([1-5][0-9]{2})/.exec(String(error?.stderr ?? ''))?.[1];
    const code = ['ENOENT', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error?.code)
      ? error.code
      : 'unavailable';
    // eslint-disable-next-line preserve-caught-error -- Raw gh errors retain command output; preserve only the bounded HTTP/system classification.
    throw new Error(`mulnx_build_metadata_failed_${status ?? code}`);
  }
  if (typeof stdout !== 'string' || Buffer.byteLength(stdout) > 2 * 1024 * 1024)
    throw new Error('mulnx_build_metadata_too_large');
  return JSON.parse(stdout);
}

/** Stage 7zr.exe and license notices; TakeSense.7z is downloaded on demand from upstream Releases. */
export async function stageMulnxBundle(root, destination) {
  const [{ MULNX_MAX_ARCHIVE, SEVEN_ZIP }, { downloadVerifiedAsset }] = await Promise.all([
    import(pathToFileURL(join(root, 'apps/companion/dist/orchestration/tool-release.js')).href),
    import(pathToFileURL(join(root, 'apps/companion/dist/distribution/transfer.js')).href),
  ]);
  await mkdir(destination, { recursive: true });
  await downloadVerifiedAsset({
    origin: SEVEN_ZIP.url,
    target: join(destination, '7zr.exe'),
    maxBytes: MULNX_MAX_ARCHIVE,
    sha256: SEVEN_ZIP.sha256,
    integrityError: 'mulnx_download_integrity',
    signal: new globalThis.AbortController().signal,
  });
  const license = await buildMetadata(
    'https://api.github.com/repos/ip7z/7zip/contents/DOC/License.txt?ref=26.04',
  );
  if (license.encoding !== 'base64' || typeof license.content !== 'string')
    throw new Error('7zip_license_missing');
  await writeFile(join(destination, '7zip-License.txt'), Buffer.from(license.content, 'base64'));
  await writeFile(
    join(destination, 'SOURCES.txt'),
    [
      'TakeSense (formerly MulNX) is downloaded on demand from upstream GitHub Releases (Co1Swet/takesense).',
      '7-Zip 26.04 source: https://github.com/ip7z/7zip/tree/26.04',
      '7-Zip source archive: https://github.com/ip7z/7zip/archive/refs/tags/26.04.zip',
      '',
    ].join('\n'),
  );
}
