import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MulnxTool } from '../src/orchestration/tool.js';
import { MULNX_COMPATIBLE_TAG, MULNX_REPOSITORY } from '../src/orchestration/tool-release.js';

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function createFakeExtractedMulnx(destination: string) {
  const root = join(destination, 'MulNX');
  await mkdir(join(root, 'Config'), { recursive: true });
  await mkdir(join(root, 'CS2Injector/CS2BootLoader/Config'), { recursive: true });
  await mkdir(join(root, 'CS2Injector/WebSocketManager/Config'), { recursive: true });
  await mkdir(join(root, 'CS2OBTool/AutoCfgLoad/FirstPlayDemo'), { recursive: true });
  await mkdir(join(root, 'CS2OBTool/CameraSystem/CamPacks/DefaultPack'), { recursive: true });
  await writeFile(join(root, 'Config/CS2OBTool_Refl.yaml'), 'UISystem.ifDrawMid: true\n');
  await writeFile(
    join(root, 'Config/CS2Injector_Refl.yaml'),
    'CS2HelperController.injectReshade: true\n',
  );
  await writeFile(join(root, 'CS2Injector/CS2Injector.exe'), Buffer.alloc(2048, 1));
  await writeFile(join(root, 'CS2OBTool/CS2OBTool.dll'), Buffer.alloc(2048, 2));
  await writeFile(join(root, 'CS2Injector/CS2BootLoader/Config/auto.yaml'), 'autoLaunch: false\n');
  await writeFile(
    join(root, 'CS2Injector/CS2BootLoader/Config/config.yaml'),
    'path: "C:\\cs2.exe"\nlaunchOptions: "-novid"\n',
  );
  await writeFile(join(root, 'CS2Injector/WebSocketManager/Config/config.yaml'), 'port: 55203\n');
  return { root, files: 6, bytes: 4096 };
}

test('MulnxTool downloads on demand from upstream when bundle has no release.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-mulnx-tool-'));
  try {
    const toolDir = join(root, 'tool');
    const bundleDir = join(root, 'bundle');
    await mkdir(bundleDir, { recursive: true });
    const extractorBytes = Buffer.from('fake-7zr-extractor');
    await writeFile(join(bundleDir, '7zr.exe'), extractorBytes);

    const archiveBytes = Buffer.from('fake-mulnx-7z-archive-payload');
    const archiveSha = sha256(archiveBytes);
    const seenUrls: string[] = [];

    const fetcher: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seenUrls.push(url);
      if (url === `https://api.github.com/repos/${MULNX_REPOSITORY}/releases?per_page=20`) {
        return new Response(
          JSON.stringify([
            {
              id: 99,
              draft: false,
              published_at: '2026-11-28T11:59:34Z',
              tag_name: 'Beta2.3.0',
              assets: [
                {
                  id: 199,
                  name: 'MulNX.7z',
                  digest: `sha256:${'b'.repeat(64)}`,
                  size: 1024,
                  browser_download_url: `https://github.com/${MULNX_REPOSITORY}/releases/download/Beta2.3.0/MulNX.7z`,
                },
              ],
            },
            {
              id: 42,
              draft: false,
              published_at: '2026-11-20T11:59:34Z',
              tag_name: MULNX_COMPATIBLE_TAG,
              assets: [
                {
                  id: 142,
                  name: 'MulNX.7z',
                  digest: `sha256:${archiveSha}`,
                  size: archiveBytes.length,
                  browser_download_url: `https://github.com/${MULNX_REPOSITORY}/releases/download/${MULNX_COMPATIBLE_TAG}/MulNX.7z`,
                },
              ],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (
        url ===
        `https://github.com/${MULNX_REPOSITORY}/releases/download/${MULNX_COMPATIBLE_TAG}/MulNX.7z`
      ) {
        return new Response('direct-failed', { status: 502 });
      }
      if (
        url.endsWith(
          `/https://github.com/${MULNX_REPOSITORY}/releases/download/${MULNX_COMPATIBLE_TAG}/MulNX.7z`,
        )
      ) {
        return new Response(archiveBytes, {
          status: 200,
          headers: { 'content-length': String(archiveBytes.length) },
        });
      }
      if (
        url.includes(`/${MULNX_REPOSITORY}/raw/${MULNX_COMPATIBLE_TAG}/`) ||
        url.includes(`github.com/${MULNX_REPOSITORY}/raw/${MULNX_COMPATIBLE_TAG}/`)
      ) {
        return new Response('notice-content', { status: 200 });
      }
      return new Response('not-found', { status: 404 });
    };

    const tool = new MulnxTool(toolDir, bundleDir, () => {}, {
      fetcher,
      extractorSha256: sha256(extractorBytes),
      extract: async (_extractor, _archive, destination) => createFakeExtractedMulnx(destination),
    });

    await tool.load();
    assert.equal(tool.view().installed, null);

    // First-time prepare (default update=false) must query upstream & download on demand.
    const prepared = await tool.prepare('C:\\Program Files\\cs2.exe');
    assert.equal(prepared.version, MULNX_COMPATIBLE_TAG);
    assert.equal(tool.view().installed, MULNX_COMPATIBLE_TAG);
    assert.ok(seenUrls.some((u) => u.startsWith('https://api.github.com/')));
    assert.ok(!seenUrls.some((u) => u.includes('/https://api.github.com/')));

    // prepareRelease() must also query upstream rather than failing on missing release.json.
    const preparedRelease = await tool.prepareRelease();
    assert.equal(preparedRelease.release.tag, MULNX_COMPATIBLE_TAG);
    const receipt = JSON.parse(
      await readFile(join(toolDir, preparedRelease.preparedId, 'receipt.json'), 'utf8'),
    );
    assert.equal(receipt.release.sha256, archiveSha);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
