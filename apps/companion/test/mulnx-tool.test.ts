import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { MulnxTool } from '../src/orchestration/tool.js';
import { OrchestrationStore } from '../src/orchestration/store.js';
import { MULNX_REPOSITORY } from '../src/orchestration/tool-release.js';

const tag = 'Beta3.1.0';
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function createFakeExtractedMulnx(destination: string) {
  const root = join(destination, 'TakeSense');
  await mkdir(join(root, 'Config'), { recursive: true });
  await mkdir(join(root, 'CS2Injector/CS2BootLoader/Config'), { recursive: true });
  await mkdir(join(root, 'CS2Injector/WebSocketManager/Config'), { recursive: true });
  await mkdir(join(root, 'CS2OBTool/AutoCfgLoad/FirstPlayDemo'), { recursive: true });
  await mkdir(join(root, 'CS2OBTool/CameraSystem/CamPacks/DefaultPack'), { recursive: true });
  await writeFile(
    join(root, 'Config/CS2OBTool_Refl.yaml'),
    'UISystem.ifDrawMid: true\nCamPlayScheduler.drawCam: true\nCampathManager.drawTargetCam: true\nCamPackManager.shortcutEnable: true\nCamMacroManager.shortcutEnable: true\nCamPlayScheduler.camOverride: true\n',
  );
  const macroDir = join(root, 'CS2OBTool/CameraSystem/CamPacks/xinghuo_Inferno/CamMacros');
  await mkdir(macroDir, { recursive: true });
  await writeFile(
    join(macroDir, 'A SIDE.yaml'),
    'name: A SIDE\nduration: 8.796875\nKCP: { usable: true, ctrl: false, shift: false, alt: true, vkCode: 49, comboClick: 2 }\n',
  );
  for (const [file, duration] of [
    ['duplicate-valid', 4],
    ['duplicate-invalid', 0],
  ] as const) {
    await writeFile(
      join(macroDir, file + '.yaml'),
      `name: Ambiguous\nduration: ${duration}\nKCP: { usable: false, ctrl: false, shift: false, alt: false, vkCode: 0, comboClick: 1 }\n`,
    );
  }
  await writeFile(
    join(root, 'Config/CS2Injector_Refl.yaml'),
    'CS2HelperController.injectReshade: true\nCS2BootLoader.gamePath: C:\\Steam\\cs2.exe\nCS2BootLoader.launchOptions: -novid\nSomeOther.value: 42\n',
  );
  await writeFile(join(root, 'CS2Injector/CS2Injector.exe'), Buffer.alloc(2048, 1));
  await writeFile(join(root, 'CS2OBTool/CS2OBTool.dll'), Buffer.alloc(2048, 2));
  await writeFile(join(root, 'CS2Injector/CS2BootLoader/Config/auto.yaml'), 'autoLaunch: false\n');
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
              id: 42,
              draft: false,
              published_at: '2026-11-20T11:59:34Z',
              tag_name: tag,
              assets: [
                {
                  id: 142,
                  name: 'TakeSense.7z',
                  digest: `sha256:${archiveSha}`,
                  size: archiveBytes.length,
                  browser_download_url: `https://github.com/${MULNX_REPOSITORY}/releases/download/${tag}/TakeSense.7z`,
                },
              ],
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === `https://github.com/${MULNX_REPOSITORY}/releases/download/${tag}/TakeSense.7z`) {
        return new Response('direct-failed', { status: 502 });
      }
      if (
        url.endsWith(
          `/https://github.com/${MULNX_REPOSITORY}/releases/download/${tag}/TakeSense.7z`,
        )
      ) {
        return new Response(archiveBytes, {
          status: 200,
          headers: { 'content-length': String(archiveBytes.length) },
        });
      }
      if (
        url.includes(`/${MULNX_REPOSITORY}/raw/${tag}/`) ||
        url.includes(`github.com/${MULNX_REPOSITORY}/raw/${tag}/`)
      ) {
        return new Response('notice-content', {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' },
        });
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
    const cs2 = 'C:\\Steam Special $&\\cs2.exe';
    const prepared = await tool.prepare(cs2, true);
    assert.match(prepared.launcher, /[/\\]TakeSense[/\\]/);
    const config = join(toolDir, tool.selectionId!, 'TakeSense/Config/CS2Injector_Refl.yaml');
    const preparedConfig = await readFile(config, 'utf8');
    assert.ok(preparedConfig.includes(`CS2BootLoader.gamePath: ${JSON.stringify(cs2)}`));
    assert.match(preparedConfig, /CS2BootLoader.launchOptions: "-novid -condebug"/);
    assert.match(preparedConfig, /CS2HelperController.injectReshade: false/);
    assert.match(preparedConfig, /SomeOther.value: 42/);
    // TakeSense's reflection saver rewrites plain scalar formatting on exit.
    const savedByLauncher = preparedConfig.replace('"-novid -condebug"', '-novid -condebug');
    await writeFile(config, savedByLauncher.replace('-condebug', '-conclearlog'));
    await assert.rejects(
      tool.cleanupLaunchOptions(cs2, () => {}),
      /mulnx_console_ownership_conflict/,
    );
    assert.match(await readFile(config, 'utf8'), /-conclearlog/);
    await writeFile(config, savedByLauncher);
    await tool.cleanupLaunchOptions(cs2, () => {});
    assert.equal(
      await readFile(config, 'utf8'),
      preparedConfig.replace('"-novid -condebug"', '-novid'),
    );
    assert.equal(prepared.version, tag);
    assert.equal(prepared.launcherPersistsOptions, true);
    assert.equal(tool.view().installed, tag);
    const reflection = await readFile(
      join(toolDir, tool.selectionId!, 'TakeSense/Config/CS2OBTool_Refl.yaml'),
      'utf8',
    );
    for (const key of [
      'UISystem.ifDrawMid',
      'CamPlayScheduler.drawCam',
      'CampathManager.drawTargetCam',
      'CamPackManager.shortcutEnable',
      'CamMacroManager.shortcutEnable',
    ])
      assert.ok(reflection.includes(`${key}: false`));
    assert.ok(reflection.includes('CamPlayScheduler.camOverride: true'));
    // Imported original names use precisely the same verified isolated source.
    const pack = tool.view().packs.find((p) => p.sourceName === 'xinghuo_Inferno')!;
    const source = await tool.cameraSource(pack.sourceName);
    assert.deepEqual(source, await tool.cameraSource(pack.name));
    assert.equal(await tool.localPack(source), pack.name);
    const resourcePreset = await tool.resourcePreset();
    assert.deepEqual(
      resourcePreset.maps.map(({ map, pack, opening, rounds }) => ({ map, pack, opening, rounds })),
      [
        {
          map: 'de_inferno',
          pack: pack.name,
          opening: null,
          rounds: [{ macro: 'A SIDE', maxMs: 8797 }],
        },
      ],
    );
    const store = new OrchestrationStore(join(root, 'camera-presets'));
    await store.load();
    const active = store.activePresetId;
    await store.saveAutomaticEnabled(true);
    const draftId = await store.createPreset(undefined, resourcePreset);
    const reopened = new OrchestrationStore(join(root, 'camera-presets'));
    await reopened.load();
    assert.equal(reopened.activePresetId, active);
    assert.equal(reopened.preset.maps.length, 0);
    assert.equal(reopened.automaticEnabled, true);
    assert.deepEqual(reopened.presets.find((item) => item.id === draftId)?.preset, resourcePreset);
    assert.equal(reopened.presets.length, 2);
    // A changed source must never produce a draft or be accepted by name.
    const path = join(tool.camPacksRoot!, 'xinghuo_Inferno/CamMacros/A SIDE.yaml');
    const original = await readFile(path, 'utf8');
    await writeFile(path, original.replace('8.796875', '9'));
    await assert.rejects(tool.cameraSource(pack.sourceName), /mulnx_source_changed/);
    await assert.rejects(tool.resourcePreset(), /mulnx_source_changed/);
    await writeFile(path, original);
    assert.ok(seenUrls.some((u) => u.startsWith('https://api.github.com/')));
    assert.ok(!seenUrls.some((u) => u.includes('/https://api.github.com/')));

    // prepareRelease() must also query upstream rather than failing on missing release.json.
    const preparedRelease = await tool.prepareRelease();
    assert.equal(preparedRelease.release.tag, tag);
    const receipt = JSON.parse(
      await readFile(join(toolDir, preparedRelease.preparedId, 'receipt.json'), 'utf8'),
    );
    assert.equal(receipt.release.sha256, archiveSha);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
