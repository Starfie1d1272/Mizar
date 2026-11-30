import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { readAppVersion, windowsBundleName } from './app-version.mjs';
import { assertGsiScriptContract } from './gsi-script-contract.mjs';
import { isDevelopmentFile } from './portable-files.mjs';
import { QUALIFICATION_NODE_VERSION } from './runtime-config.mjs';

const rootDir = resolve(import.meta.dirname, '../..');

async function assertPortableApp(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('便携包包含符号链接：' + path);
    if (entry.isFile() && isDevelopmentFile(entry.name))
      throw new Error('便携包包含开发文件：' + path);
    if (entry.isDirectory()) await assertPortableApp(path);
  }
}

async function assertBundleSmoke(outputRoot) {
  const bundleName = windowsBundleName(await readAppVersion());
  const bundleDir = join(outputRoot, bundleName);
  for (const path of [
    'resources/app',
    'resources/app/node_modules',
    'resources/runtime',
    'state/data',
    'state/logs',
  ]) {
    if (!(await lstat(join(bundleDir, path))).isDirectory())
      throw new Error('便携包缺少目录：' + path);
  }
  for (const path of [
    'resources/app/package.json',
    'resources/app/dist/server.js',
    'resources/scripts/common.ps1',
    'resources/scripts/gsi-discovery.ps1',
    'resources/scripts/gsi-status.ps1',
    'resources/scripts/select-cs2-installation.ps1',
    'resources/scripts/install-gsi.ps1',
    'resources/scripts/ensure-gsi.ps1',
    'resources/scripts/restore-gsi.ps1',
    'resources/scripts/start-product.ps1',
    'resources/scripts/stop-product.ps1',
    'resources/config/gamestate_integration_mizar.cfg.template',
    'resources/config/mizar_observer.cfg',
    'resources/metadata/artifact.json',
    'resources/metadata/SHA256SUMS',
    'README.txt',
  ]) {
    if (!(await lstat(join(bundleDir, path))).isFile()) throw new Error('便携包缺少文件：' + path);
  }
  if (!(await lstat(join(outputRoot, bundleName + '.zip'))).isFile())
    throw new Error('便携包缺少 ZIP');
  for (const path of [
    'resources/app/dist/qualification',
    'resources/app/dist/telemetry/objective-reference.js',
    'resources/scripts/start.ps1',
    'resources/scripts/verify-evidence.mjs',
    'resources/scripts/evidence',
    'resources/scripts/qualification-supervisor.mjs',
  ]) {
    const entry = lstatSync(join(bundleDir, path), { throwIfNoEntry: false });
    if (entry) throw new Error('便携包仍包含已退役的入口：' + path);
  }
  await assertPortableApp(join(bundleDir, 'resources/app'));
  const artifact = JSON.parse(
    await readFile(join(bundleDir, 'resources/metadata/artifact.json'), 'utf8'),
  );
  const expectedSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: rootDir,
    encoding: 'utf8',
  }).trim();
  if (
    artifact.gitSha !== expectedSha ||
    artifact.platform !== 'win32-x64' ||
    artifact.productSchemaVersion !== 1 ||
    !artifact.developmentOnly ||
    artifact.nodeVersion !== QUALIFICATION_NODE_VERSION
  )
    throw new Error('便携包元数据与当前源码不一致');
  const deployedPackage = await readFile(join(bundleDir, 'resources/app/package.json'), 'utf8');
  if (/[/\\](?:Users|home)[/\\]/.test(deployedPackage))
    throw new Error('便携包包含绑定主机的绝对工作区路径');
  const config = await readFile(
    join(bundleDir, 'resources/config/gamestate_integration_mizar.cfg.template'),
    'utf8',
  );
  if (!config.includes('REPLACE_WITH_GSI_TOKEN'))
    throw new Error('便携包 GSI 配置模板缺少 token 占位符');
  if (
    !(await readFile(join(bundleDir, 'resources/config/mizar_observer.cfg'))).equals(
      await readFile(join(rootDir, 'config/mizar_observer.cfg')),
    )
  )
    throw new Error('观战 CFG 与固定源文件不一致');
  await assertGsiScriptContract(join(bundleDir, 'resources/scripts'));
  const readme = await readFile(join(bundleDir, 'README.txt'), 'utf8');
  for (const section of ['正常制作', 'HUD 与节目', '备用脚本', '诊断包']) {
    if (!readme.includes(section)) throw new Error('便携包 README 缺少说明：' + section);
  }
}

const temporaryParent = join(rootDir, '.agent-tmp');
await mkdir(temporaryParent, { recursive: true });
const outputRoot = await mkdtemp(join(temporaryParent, 'qualification-offline-'));
try {
  execFileSync(
    process.execPath,
    [
      'scripts/qualification/build.mjs',
      '--skip-build',
      '--skip-node-runtime',
      '--allow-dirty',
      '--output',
      outputRoot,
    ],
    { cwd: rootDir, stdio: 'inherit' },
  );
  await assertBundleSmoke(outputRoot);
  console.log('QUALIFICATION_OFFLINE_PASS');
} finally {
  await rm(outputRoot, { recursive: true, force: true });
}
