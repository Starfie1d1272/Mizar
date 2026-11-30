import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { access, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertGsiScriptContract } from './offline.mjs';
import { restoreGsiConfig } from './supervisor.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BUNDLE_SCRIPTS_DIR = join(ROOT_DIR, 'scripts/qualification/bundle');
const WINDOWS_POWERSHELL =
  process.platform === 'win32'
    ? join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32/WindowsPowerShell/v1.0/powershell.exe',
      )
    : null;

// Windows PowerShell 5.1 needs its own module directory, which a pwsh parent
// process does not necessarily export.
const WINDOWS_ENV =
  process.platform === 'win32'
    ? {
        ...process.env,
        PSModulePath: [
          join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/Modules'),
          process.env.PSModulePath,
        ]
          .filter(Boolean)
          .join(';'),
      }
    : { ...process.env };

function sha256Hex(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

// PowerShell expands 8.3 short names while Node keeps the mkdtemp form, so
// compare canonical paths instead of raw strings.
function canonicalPath(value) {
  return realpathSync.native(value).replaceAll('\\', '/').toLowerCase();
}

function psLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function powershell(script, env) {
  return execFileSync(
    WINDOWS_POWERSHELL,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      env: { ...WINDOWS_ENV, ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

function resolveCfgDirectory(stateRoot, env = {}) {
  const script = `. ${psLiteral(join(BUNDLE_SCRIPTS_DIR, 'common.ps1'))}; . ${psLiteral(
    join(BUNDLE_SCRIPTS_DIR, 'gsi-discovery.ps1'),
  )}; Resolve-CfgDirectory`;
  return powershell(script, { MIZAR_STATE_ROOT: stateRoot, ...env });
}

async function runRestoreGsi(stateRoot) {
  execFileSync(
    WINDOWS_POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(BUNDLE_SCRIPTS_DIR, 'restore-gsi.ps1'),
      '-Product',
    ],
    {
      env: { ...WINDOWS_ENV, MIZAR_STATE_ROOT: stateRoot },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

async function makeCs2Installation(root, { withConfig = true } = {}) {
  await mkdir(join(root, 'game/bin/win64'), { recursive: true });
  if (withConfig) await mkdir(join(root, 'game/csgo/cfg'), { recursive: true });
  await writeFile(join(root, 'game/bin/win64/cs2.exe'), 'fixture', 'utf8');
  return {
    root,
    exe: join(root, 'game/bin/win64/cs2.exe'),
    cfg: join(root, 'game/csgo/cfg'),
  };
}

async function writeSelection(stateRoot, root) {
  const selectionPath = join(stateRoot, 'data/cs2-installation.json');
  await mkdir(dirname(selectionPath), { recursive: true });
  await writeFile(selectionPath, JSON.stringify({ version: 1, root }), 'utf8');
  return selectionPath;
}

test('GSI scripts keep the discovery and recovery contract', async () => {
  await assertGsiScriptContract(BUNDLE_SCRIPTS_DIR);
  const [common, discovery, start, restore] = await Promise.all([
    readFile(join(BUNDLE_SCRIPTS_DIR, 'common.ps1'), 'utf8'),
    readFile(join(BUNDLE_SCRIPTS_DIR, 'gsi-discovery.ps1'), 'utf8'),
    readFile(join(BUNDLE_SCRIPTS_DIR, 'start.ps1'), 'utf8'),
    readFile(join(BUNDLE_SCRIPTS_DIR, 'restore-gsi.ps1'), 'utf8'),
  ]);
  // Recovery must compare the recorded SHA-256 before overwriting or deleting.
  assert.match(common, /function\s+Restore-InstalledGsiConfig\b/);
  assert.match(common, /function\s+Get-Sha256Fingerprint\b/);
  assert.match(common, /Get-Sha256Fingerprint\s+-Path\s+\$cfgPath/);
  assert.match(restore, /Restore-InstalledGsiConfig/);
  // Discovery sources and priority convergence.
  assert.match(discovery, /Uninstall\\Steam App 730/);
  assert.match(discovery, /function\s+Get-RunningCs2Installations\b/);
  assert.match(discovery, /function\s+Get-SavedCs2Installation\b/);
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

  assert.deepEqual(await restoreGsiConfig(statePath), { preserved: false });
  assert.equal(await readFile(cfgPath, 'utf8'), originalContent);
  await assert.rejects(access(backupPath));

  // Repeat restore is idempotent.
  assert.deepEqual(await restoreGsiConfig(statePath), { preserved: false });

  // A Mizar-created CFG without a prior file is removed only while it matches.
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
  assert.deepEqual(await restoreGsiConfig(statePath), { preserved: false });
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

  // Missing or malformed ownership evidence is preserved as well.
  await writeFile(
    statePath,
    JSON.stringify({ cfgPath, backupPath, hadExistingConfig: true }),
    'utf8',
  );
  const missingFingerprintOutcome = await restoreGsiConfig(statePath);
  assert.equal(missingFingerprintOutcome.preserved, true);
  assert.equal(missingFingerprintOutcome.reason, 'missing-fingerprint');
  assert.equal(await readFile(cfgPath, 'utf8'), externalEdit);
  assert.equal(await readFile(backupPath, 'utf8'), originalContent);

  // A CFG removed by the user is never recreated from the backup.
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
  assert.deepEqual(await restoreGsiConfig(statePath), {
    preserved: true,
    reason: 'target-missing',
  });
  await assert.rejects(access(cfgPath));
  assert.equal(await readFile(backupPath, 'utf8'), originalContent);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).gsiRestored, undefined);
  await writeFile(statePath, JSON.stringify({ cfgPath, hadExistingConfig: false }), 'utf8');
  assert.deepEqual(await restoreGsiConfig(statePath), { preserved: false });
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).gsiRestored, true);
});

test('Windows restore-gsi.ps1 protects external edits and restores matching CFG', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stateRoot = join(dir, 'state');
  const gsiInstallDir = join(stateRoot, 'data/gsi-install');
  await mkdir(gsiInstallDir, { recursive: true });

  const installation = await makeCs2Installation(join(dir, 'cs2'));
  const cfgPath = join(installation.cfg, 'gamestate_integration_mizar.cfg');
  const backupPath = join(gsiInstallDir, 'gamestate_integration_mizar.cfg.original');
  const installedContent = '"Mizar GSI"\n';
  const externalEdit = '"External Edit"\n';
  const originalContent = '"Original"\n';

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

  await runRestoreGsi(stateRoot);
  assert.equal(await readFile(cfgPath, 'utf8'), externalEdit, 'external edit was overwritten');
  assert.equal(await readFile(backupPath, 'utf8'), originalContent, 'original backup was lost');

  await writeFile(cfgPath, installedContent, 'utf8');
  await runRestoreGsi(stateRoot);
  assert.equal(await readFile(cfgPath, 'utf8'), originalContent);
  await assert.rejects(access(backupPath));

  // Repeating restore after a successful restore stays idempotent.
  await runRestoreGsi(stateRoot);
  assert.equal(await readFile(cfgPath, 'utf8'), originalContent);
});

test('Windows restore keeps the original backup when the target is missing', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-missing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateRoot = join(dir, 'state');
  const installDir = join(stateRoot, 'data/gsi-install');
  await mkdir(installDir, { recursive: true });
  const cfgPath = join(dir, 'missing.cfg');
  const backupPath = join(installDir, 'gamestate_integration_mizar.cfg.original');
  const recordPath = join(installDir, 'install.json');
  await writeFile(backupPath, 'original');
  await writeFile(recordPath, JSON.stringify({ cfgPath, backupPath, hadExistingConfig: true }));
  await runRestoreGsi(stateRoot);
  await assert.rejects(access(cfgPath));
  assert.equal(await readFile(backupPath, 'utf8'), 'original');
  await access(recordPath);
  await writeFile(
    recordPath,
    JSON.stringify({ cfgPath, backupPath: null, hadExistingConfig: false }),
  );
  await rm(backupPath);
  await runRestoreGsi(stateRoot);
  await assert.rejects(access(installDir));
});

test('Windows automatic installation follows the discovered migration target', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-moved-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateRoot = join(dir, 'state');
  const installDir = join(stateRoot, 'data/gsi-install');
  await mkdir(installDir, { recursive: true });
  const installation = await makeCs2Installation(join(dir, 'new'));
  const cfgPath = join(installation.cfg, 'gamestate_integration_mizar.cfg');
  await writeFile(cfgPath, 'new original');
  const oldCfg = join(dir, 'old/game/csgo/cfg/gamestate_integration_mizar.cfg');
  const oldBackup = join(installDir, 'gamestate_integration_mizar.cfg.original');
  await writeFile(oldBackup, 'old original');
  await writeFile(
    join(installDir, 'install.json'),
    JSON.stringify({
      schemaVersion: 1,
      cfgPath: oldCfg,
      backupPath: oldBackup,
      hadExistingConfig: true,
    }),
  );
  const env = {
    ...WINDOWS_ENV,
    MIZAR_STATE_ROOT: stateRoot,
    MIZAR_RUNNING_CS2_EXE: installation.exe,
  };
  const status = JSON.parse(
    execFileSync(
      WINDOWS_POWERSHELL,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(BUNDLE_SCRIPTS_DIR, 'gsi-status.ps1'),
      ],
      { env, encoding: 'utf8' },
    ),
  );
  assert.equal(status.detected, true);
  assert.equal(status.readFailed, false);
  assert.equal(status.fileConflict, false);
  const bundleDir = join(dir, 'resources');
  await cp(BUNDLE_SCRIPTS_DIR, join(bundleDir, 'scripts'), { recursive: true });
  await mkdir(join(bundleDir, 'config'), { recursive: true });
  await writeFile(
    join(bundleDir, 'config/gamestate_integration_mizar.cfg.template'),
    '"Mizar" { "auth" "REPLACE_WITH_GSI_TOKEN" }',
  );
  execFileSync(
    WINDOWS_POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(bundleDir, 'scripts/install-gsi.ps1'),
      '-Product',
      '-Automatic',
    ],
    { env, encoding: 'utf8' },
  );
  await access(cfgPath);
  assert.equal(
    canonicalPath(JSON.parse(await readFile(join(installDir, 'install.json'), 'utf8')).cfgPath),
    canonicalPath(cfgPath),
  );
  const preservedDir = join(stateRoot, 'data/gsi-preserved-originals');
  const preserved = await readdir(preservedDir);
  assert.equal(preserved.length, 1);
  assert.equal(await readFile(join(preservedDir, preserved[0]), 'utf8'), 'old original');
  const record = JSON.parse(await readFile(join(installDir, 'install.json'), 'utf8'));
  assert.equal(Object.hasOwn(record, 'previousBackupPath'), false);
  await runRestoreGsi(stateRoot);
  assert.equal(await readFile(cfgPath, 'utf8'), 'new original');
  await assert.rejects(access(join(installDir, 'install.json')));
  assert.equal(await readFile(join(preservedDir, preserved[0]), 'utf8'), 'old original');
  execFileSync(
    WINDOWS_POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(bundleDir, 'scripts/install-gsi.ps1'),
      '-Product',
      '-Automatic',
    ],
    { env, encoding: 'utf8' },
  );
  await access(join(installDir, 'install.json'));
});

test('Windows migration restores and consumes old conflict records before installing in the new directory', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-conflict-move-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateRoot = join(dir, 'state');
  const installDir = join(stateRoot, 'data/gsi-install');
  const oldInstall = await makeCs2Installation(join(dir, 'old'));
  const newInstall = await makeCs2Installation(join(dir, 'new'));
  const oldConflict = join(oldInstall.cfg, 'gamestate_integration_other.cfg');
  const newConflict = join(newInstall.cfg, 'gamestate_integration_other.cfg');
  const conflictContent = '"Other" {\n "uri" "http://127.0.0.1:3000/gsi"\n}';
  await writeFile(oldConflict, conflictContent);
  await writeFile(newConflict, conflictContent);
  const bundleDir = join(dir, 'resources');
  await cp(BUNDLE_SCRIPTS_DIR, join(bundleDir, 'scripts'), { recursive: true });
  await mkdir(join(bundleDir, 'config'), { recursive: true });
  await writeFile(
    join(bundleDir, 'config/gamestate_integration_mizar.cfg.template'),
    '"Mizar" { "auth" "REPLACE_WITH_GSI_TOKEN" }',
  );
  const env = { ...WINDOWS_ENV, MIZAR_STATE_ROOT: stateRoot };
  const install = (root) =>
    execFileSync(
      WINDOWS_POWERSHELL,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(bundleDir, 'scripts/install-gsi.ps1'),
        '-Product',
        '-Cs2Root',
        root,
      ],
      { env, encoding: 'utf8' },
    );
  install(oldInstall.root);
  await assert.rejects(access(oldConflict));
  await access(join(installDir, 'conflicts.json'));
  install(newInstall.root);
  assert.equal(await readFile(oldConflict, 'utf8'), conflictContent);
  await assert.rejects(access(newConflict));
  const journal = JSON.parse(await readFile(join(installDir, 'conflicts.json'), 'utf8'));
  assert.equal(canonicalPath(journal.cfgDirectory), canonicalPath(newInstall.cfg));
  await runRestoreGsi(stateRoot);
  assert.equal(await readFile(newConflict, 'utf8'), conflictContent);
  await assert.rejects(access(installDir));
});

test('Windows migration preserves conflict backups when the old installation is gone', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-missing-conflict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateRoot = join(dir, 'state');
  const installDir = join(stateRoot, 'data/gsi-install');
  const oldInstall = await makeCs2Installation(join(dir, 'old'));
  const newInstall = await makeCs2Installation(join(dir, 'new'));
  const oldCfg = join(oldInstall.cfg, 'gamestate_integration_mizar.cfg');
  const oldConflict = join(oldInstall.cfg, 'gamestate_integration_other.cfg');
  const conflictContent = '"Other" {\n "uri" "http://127.0.0.1:3000/gsi"\n}';
  await writeFile(oldCfg, 'old original');
  await writeFile(oldConflict, conflictContent);
  const expectedSource = canonicalPath(oldConflict);
  const bundleDir = join(dir, 'resources');
  await cp(BUNDLE_SCRIPTS_DIR, join(bundleDir, 'scripts'), { recursive: true });
  await mkdir(join(bundleDir, 'config'), { recursive: true });
  await writeFile(
    join(bundleDir, 'config/gamestate_integration_mizar.cfg.template'),
    '"Mizar" { "auth" "REPLACE_WITH_GSI_TOKEN" }',
  );
  const env = { ...WINDOWS_ENV, MIZAR_STATE_ROOT: stateRoot };
  const install = (root) =>
    execFileSync(
      WINDOWS_POWERSHELL,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(bundleDir, 'scripts/install-gsi.ps1'),
        '-Product',
        '-Cs2Root',
        root,
      ],
      { env, encoding: 'utf8' },
    );
  install(oldInstall.root);
  await access(join(installDir, 'conflicts.json'));
  await rm(oldInstall.root, { recursive: true, force: true });
  install(newInstall.root);
  await assert.rejects(access(oldInstall.root));
  const cfgPath = join(newInstall.cfg, 'gamestate_integration_mizar.cfg');
  await access(cfgPath);
  const record = JSON.parse(await readFile(join(installDir, 'install.json'), 'utf8'));
  assert.equal(canonicalPath(record.cfgPath), canonicalPath(cfgPath));
  await assert.rejects(access(join(installDir, 'conflicts.json')));
  await assert.rejects(access(join(installDir, 'conflict-backups')));
  const preservedDir = join(stateRoot, 'data/gsi-preserved-originals');
  const files = await readdir(preservedDir);
  const conflict = files.find((name) => name.endsWith('-gamestate_integration_other.cfg'));
  const original = files.find((name) => name.endsWith('-gamestate_integration_mizar.cfg.original'));
  assert.ok(conflict);
  assert.ok(original);
  assert.equal(await readFile(join(preservedDir, conflict), 'utf8'), conflictContent);
  assert.equal(
    (await readFile(join(preservedDir, conflict + '.source.txt'), 'utf8'))
      .replaceAll('\\', '/')
      .toLowerCase(),
    expectedSource,
  );
  assert.equal(await readFile(join(preservedDir, original), 'utf8'), 'old original');
  await runRestoreGsi(stateRoot);
  await assert.rejects(access(installDir));
  assert.equal(await readFile(join(preservedDir, conflict), 'utf8'), conflictContent);
});

test('Windows Resolve-CfgDirectory prefers the running cs2.exe and heals a stale selection', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-running-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stateRoot = join(dir, 'state');
  const running = await makeCs2Installation(join(dir, 'running'));
  const staleSelectionPath = await writeSelection(stateRoot, join(dir, 'deleted-installation'));

  const resolved = resolveCfgDirectory(stateRoot, { MIZAR_RUNNING_CS2_EXE: running.exe });
  assert.equal(canonicalPath(resolved), canonicalPath(running.cfg));
  const healed = JSON.parse(await readFile(staleSelectionPath, 'utf8'));
  assert.equal(canonicalPath(healed.root), canonicalPath(running.root));
});

test('Windows Resolve-CfgDirectory uses the Uninstall Steam App 730 InstallLocation source', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-uninstall-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const uninstallKey =
    'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Steam App 730';
  t.after(() => {
    execFileSync(
      WINDOWS_POWERSHELL,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `if (Test-Path -LiteralPath ${psLiteral(uninstallKey)}) { Remove-Item -LiteralPath ${psLiteral(
          uninstallKey,
        )} -Recurse -Force }`,
      ],
      { env: WINDOWS_ENV, stdio: 'ignore' },
    );
  });

  const installation = await makeCs2Installation(join(dir, 'library-cs2'));
  powershell(
    `New-Item -Path ${psLiteral(uninstallKey)} -Force | Out-Null; Set-ItemProperty -LiteralPath ${psLiteral(
      uninstallKey,
    )} -Name InstallLocation -Value ${psLiteral(installation.root)}`,
    {},
  );

  const emptyPrograms = join(dir, 'program-files');
  await mkdir(emptyPrograms, { recursive: true });
  const resolved = resolveCfgDirectory(join(dir, 'state'), {
    ProgramFiles: emptyPrograms,
    'ProgramFiles(x86)': emptyPrograms,
    STEAMROOT: join(dir, 'missing-steam'),
  });
  assert.equal(canonicalPath(resolved), canonicalPath(installation.cfg));
});

test('Windows corrupt libraryfolders.vdf does not block a valid appmanifest candidate', async (t) => {
  if (!WINDOWS_POWERSHELL) {
    t.skip('Windows PowerShell is unavailable on this host');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'mizar-ps-metadata-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const steamRoot = join(dir, 'steam');
  const installation = await makeCs2Installation(
    join(steamRoot, 'steamapps/common/Counter-Strike Global Offensive'),
  );
  await mkdir(join(steamRoot, 'steamapps'), { recursive: true });
  await writeFile(
    join(steamRoot, 'steamapps/libraryfolders.vdf'),
    '"libraryfolders" { "0" {',
    'utf8',
  );
  await writeFile(
    join(steamRoot, 'steamapps/appmanifest_730.acf'),
    '"AppState" { "appid" "730" "installdir" "Counter-Strike Global Offensive" }',
    'utf8',
  );

  const emptyPrograms = join(dir, 'program-files');
  await mkdir(emptyPrograms, { recursive: true });
  const resolved = resolveCfgDirectory(join(dir, 'state'), {
    ProgramFiles: emptyPrograms,
    'ProgramFiles(x86)': emptyPrograms,
    STEAMROOT: steamRoot,
  });
  assert.equal(canonicalPath(resolved), canonicalPath(installation.cfg));
});
