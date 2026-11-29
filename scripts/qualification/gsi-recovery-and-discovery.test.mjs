import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertGsiScriptContract } from './offline.mjs';
import { restoreGsiConfig } from './supervisor.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BUNDLE_SCRIPTS_DIR = join(ROOT_DIR, 'scripts/qualification/bundle');

function sha256Hex(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function findWindowsPowerShell() {
  if (process.platform !== 'win32') return null;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  return join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
}

test('GSI script contract covers Uninstall Steam App 730, running cs2.exe priority, and recovery fingerprint check', async () => {
  await assertGsiScriptContract(BUNDLE_SCRIPTS_DIR);
  const [common, discovery, start] = await Promise.all([
    readFile(join(BUNDLE_SCRIPTS_DIR, 'common.ps1'), 'utf8'),
    readFile(join(BUNDLE_SCRIPTS_DIR, 'gsi-discovery.ps1'), 'utf8'),
    readFile(join(BUNDLE_SCRIPTS_DIR, 'start.ps1'), 'utf8'),
  ]);
  assert.match(common, /function\s+Restore-InstalledGsiConfig\b/);
  assert.match(common, /Get-FileHash\s+-LiteralPath\s+\$cfgPath\s+-Algorithm\s+SHA256/);
  assert.match(discovery, /Uninstall\\Steam App 730/);
  assert.match(discovery, /function\s+Get-RunningCs2Installations\b/);
  assert.match(discovery, /function\s+Save-Cs2Selection\b/);
  assert.match(start, /cfgFingerprint\s*=/);
});

test('supervisor restoreGsiConfig restores matching CFG and deletes Mizar-created CFG', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-supervisor-gsi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cfgPath = join(dir, 'gamestate_integration_mizar.cfg');
  const backupPath = join(dir, 'gamestate_integration_mizar.cfg.original');
  const statePath = join(dir, 'run.json');
  const installedContent = '"Mizar GSI" { "uri" "http://127.0.0.1:3000/gsi" }\n';
  const originalContent = '"Original GSI"\n';

  await writeFile(cfgPath, installedContent, 'utf8');
  await writeFile(backupPath, originalContent, 'utf8');
  await writeFile(
    statePath,
    JSON.stringify({
      cfgPath,
      cfgFingerprint: sha256Hex(installedContent),
      backupPath,
      hadExistingConfig: true,
    }),
    'utf8',
  );

  const first = await restoreGsiConfig(statePath);
  assert.deepEqual(first, { preserved: false });
  assert.equal(await readFile(cfgPath, 'utf8'), originalContent);
  await assert.rejects(access(backupPath));

  // Repeat restore is idempotent.
  const repeat = await restoreGsiConfig(statePath);
  assert.deepEqual(repeat, { preserved: false });

  // Newly created Mizar CFG without prior backup is removed when fingerprint matches.
  await writeFile(cfgPath, installedContent, 'utf8');
  await writeFile(
    statePath,
    JSON.stringify({
      cfgPath,
      cfgFingerprint: sha256Hex(installedContent),
      backupPath: null,
      hadExistingConfig: false,
    }),
    'utf8',
  );
  const createdOutcome = await restoreGsiConfig(statePath);
  assert.deepEqual(createdOutcome, { preserved: false });
  await assert.rejects(access(cfgPath));
});

test('supervisor restoreGsiConfig preserves externally modified or unverified CFG and backup', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-supervisor-gsi-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const cfgPath = join(dir, 'gamestate_integration_mizar.cfg');
  const backupPath = join(dir, 'gamestate_integration_mizar.cfg.original');
  const statePath = join(dir, 'run.json');
  const installedContent = '"Mizar GSI"\n';
  const externalEdit = '"User External Edit"\n';
  const originalContent = '"Original GSI"\n';

  await writeFile(cfgPath, externalEdit, 'utf8');
  await writeFile(backupPath, originalContent, 'utf8');
  await writeFile(
    statePath,
    JSON.stringify({
      cfgPath,
      cfgFingerprint: sha256Hex(installedContent),
      backupPath,
      hadExistingConfig: true,
    }),
    'utf8',
  );

  const modifiedOutcome = await restoreGsiConfig(statePath);
  assert.equal(modifiedOutcome.preserved, true);
  assert.equal(modifiedOutcome.reason, 'externally-modified');
  assert.equal(await readFile(cfgPath, 'utf8'), externalEdit);
  assert.equal(await readFile(backupPath, 'utf8'), originalContent);

  // Missing fingerprint is treated as untrusted ownership and preserved.
  await writeFile(
    statePath,
    JSON.stringify({
      cfgPath,
      backupPath,
      hadExistingConfig: true,
    }),
    'utf8',
  );
  const missingFpOutcome = await restoreGsiConfig(statePath);
  assert.equal(missingFpOutcome.preserved, true);
  assert.equal(missingFpOutcome.reason, 'missing-fingerprint');
  assert.equal(await readFile(cfgPath, 'utf8'), externalEdit);
  assert.equal(await readFile(backupPath, 'utf8'), originalContent);

  // User-deleted CFG is handled idempotently without recreating from backup.
  await rm(cfgPath);
  await writeFile(
    statePath,
    JSON.stringify({
      cfgPath,
      cfgFingerprint: sha256Hex(installedContent),
      backupPath,
      hadExistingConfig: true,
    }),
    'utf8',
  );
  const deletedOutcome = await restoreGsiConfig(statePath);
  assert.deepEqual(deletedOutcome, { preserved: false });
  await assert.rejects(access(cfgPath));
});

test('PowerShell Restore-InstalledGsiConfig and Resolve-CfgDirectory regressions (Windows)', async (t) => {
  const ps = findWindowsPowerShell();
  if (!ps) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-gsi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const installA = join(dir, 'cs2-a');
  const installB = join(dir, 'cs2-b');
  for (const root of [installA, installB]) {
    await mkdir(join(root, 'game/bin/win64'), { recursive: true });
    await mkdir(join(root, 'game/csgo/cfg'), { recursive: true });
    await writeFile(join(root, 'game/bin/win64/cs2.exe'), 'fixture', 'utf8');
  }

  const stateRoot = join(dir, 'state');
  const gsiInstallDir = join(stateRoot, 'data/gsi-install');
  await mkdir(gsiInstallDir, { recursive: true });

  const cfgPath = join(installA, 'game/csgo/cfg/gamestate_integration_mizar.cfg');
  const backupPath = join(gsiInstallDir, 'gamestate_integration_mizar.cfg.original');
  const installedContent = '"Mizar GSI"\n';
  const externalEdit = '"External Edit"\n';
  const originalContent = '"Original"\n';

  // 1. External modification preserved by restore-gsi.ps1 -Product
  await writeFile(cfgPath, externalEdit, 'utf8');
  await writeFile(backupPath, originalContent, 'utf8');
  await writeFile(
    join(gsiInstallDir, 'install.json'),
    JSON.stringify({
      schemaVersion: 1,
      cfgPath,
      backupPath,
      hadExistingConfig: true,
      cfgFingerprint: sha256Hex(installedContent),
    }),
    'utf8',
  );
  execFileSync(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(BUNDLE_SCRIPTS_DIR, 'restore-gsi.ps1'),
      '-Product',
    ],
    { env: { ...process.env, MIZAR_STATE_ROOT: stateRoot }, stdio: 'pipe' },
  );
  assert.equal(await readFile(cfgPath, 'utf8'), externalEdit);
  assert.equal(await readFile(backupPath, 'utf8'), originalContent);

  // 2. Matching fingerprint restores original and repeat restore is idempotent
  await writeFile(cfgPath, installedContent, 'utf8');
  execFileSync(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(BUNDLE_SCRIPTS_DIR, 'restore-gsi.ps1'),
      '-Product',
    ],
    { env: { ...process.env, MIZAR_STATE_ROOT: stateRoot }, stdio: 'pipe' },
  );
  assert.equal(await readFile(cfgPath, 'utf8'), originalContent);
  execFileSync(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(BUNDLE_SCRIPTS_DIR, 'restore-gsi.ps1'),
      '-Product',
    ],
    { env: { ...process.env, MIZAR_STATE_ROOT: stateRoot }, stdio: 'pipe' },
  );

  // 3. Discovery priority: running cs2.exe overrides stale selection and heals cs2-installation.json
  const selectionPath = join(stateRoot, 'data/cs2-installation.json');
  await mkdir(dirname(selectionPath), { recursive: true });
  await writeFile(selectionPath, '{ "version": 1, "root": "C:\\nonexistent\\cs2" }', 'utf8');
  const resolved = execFileSync(
    ps,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `. '${join(BUNDLE_SCRIPTS_DIR, 'common.ps1')}'; . '${join(BUNDLE_SCRIPTS_DIR, 'gsi-discovery.ps1')}'; Resolve-CfgDirectory`,
    ],
    {
      env: {
        ...process.env,
        MIZAR_STATE_ROOT: stateRoot,
        MIZAR_RUNNING_CS2_EXE: join(installB, 'game/bin/win64/cs2.exe'),
      },
      encoding: 'utf8',
    },
  ).trim();
  assert.equal(resolved.toLowerCase(), join(installB, 'game/csgo/cfg').toLowerCase());
  const healed = JSON.parse(await readFile(selectionPath, 'utf8'));
  assert.equal(healed.root.toLowerCase(), installB.toLowerCase());
});
