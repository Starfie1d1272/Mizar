import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function assertGsiScriptContract(scriptsDir) {
  const names = [
    'common.ps1',
    'gsi-discovery.ps1',
    'install-gsi.ps1',
    'gsi-status.ps1',
    'select-cs2-installation.ps1',
    'restore-gsi.ps1',
  ];
  const sources = new Map();
  for (const name of names) {
    const path = join(scriptsDir, name);
    sources.set(name, await readFile(path, 'utf8'));
  }
  for (const name of [
    'install-gsi.ps1',
    'gsi-status.ps1',
    'restore-gsi.ps1',
    'select-cs2-installation.ps1',
  ]) {
    const source = sources.get(name);
    const imports = new Set(
      Array.from(
        source.matchAll(/^\s*\.\s*\(\s*Join-Path\s+\$PSScriptRoot\s+['"]([^'"]+\.ps1)['"]\s*\)/gm),
        (match) => match[1],
      ),
    );
    const required =
      name === 'restore-gsi.ps1' ? ['common.ps1'] : ['common.ps1', 'gsi-discovery.ps1'];
    for (const dependency of required) {
      if (!imports.has(dependency)) throw new Error(`${name} 未加载 ${dependency}`);
    }
    for (const dependency of imports) await access(join(scriptsDir, dependency));
    const resolver =
      name === 'select-cs2-installation.ps1' ? /\bResolve-Cs2Input\b/ : /\bResolve-CfgDirectory\b/;
    if (name !== 'restore-gsi.ps1' && !resolver.test(source))
      throw new Error(`${name} 未使用共享 GSI 目录发现`);
  }
  const discovery = sources.get('gsi-discovery.ps1');
  if (
    !/^\s*function\s+Resolve-CfgDirectory\b/m.test(discovery) ||
    !/^\s*function\s+Get-SteamLibraryRoots\b/m.test(discovery) ||
    !discovery.includes('libraryfolders.vdf')
  )
    throw new Error('gsi-discovery.ps1 缺少 Steam library / CS2 目录发现');
  if (
    !/^\s*function\s+Write-GsiEndpointConflictWarning\b/m.test(sources.get('common.ps1')) ||
    !/^\s*function\s+Suspend-GsiEndpointConflicts\b/m.test(sources.get('common.ps1')) ||
    !/\bSuspend-GsiEndpointConflicts\b/.test(sources.get('install-gsi.ps1')) ||
    !/\bRestore-GsiEndpointConflicts\b/.test(sources.get('restore-gsi.ps1')) ||
    !/\bWrite-GsiEndpointConflictWarning\b/.test(sources.get('install-gsi.ps1'))
  )
    throw new Error('GSI 安装缺少 endpoint 冲突检查');
}
