import assert from 'node:assert/strict';
import { test } from 'node:test';
import { URL, fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { checkProgramBoundary } from './program-boundary.mjs';
import { checkWindowsIpcAcl } from './windows-ipc-acl.mjs';

test('the generated IPC capability check rejects wrong-window and missing-window grants', () => {
  const capability = (command, windows) => ({
    permissions: [`allow-${command}`],
    windows,
    remote: { urls: ['http://127.0.0.1:3000/*'] },
  });
  const capabilities = {
    read: capability('preparation-status', ['main', 'workspace-dock', 'tool-connection']),
    exit: capability('finish-workspace', ['main', 'workspace-dock', 'workspace-left']),
    save: capability('save-support-bundle', [
      'main',
      'tool-diagnostics',
      'tool-review',
      'workspace-left',
      'workspace-dock',
    ]),
  };
  checkWindowsIpcAcl(capabilities);
  capabilities.exit.windows.push('tool-connection');
  assert.throws(() => checkWindowsIpcAcl(capabilities), /Unexpected windows for finish-workspace/);
  capabilities.exit.windows.pop();
  capabilities.read.windows.pop();
  assert.throws(
    () => checkWindowsIpcAcl(capabilities),
    /Unexpected windows for preparation-status/,
  );
});

const program = 'projection/program.ts';

for (const module of ['observer-assist', 'lookahead', 'future', 'game-events']) {
  test(`Program rejects direct and transitive imports of ${module}`, () => {
    assert.throws(
      () =>
        checkProgramBoundary({
          files: { [program]: `import './${module}.js';` },
        }),
      new RegExp(`projection/program.ts -> ./${module}.js`),
    );
    assert.throws(
      () =>
        checkProgramBoundary({
          files: {
            [program]: "export * from '../runtime/safe.js';",
            'runtime/safe.ts': `export const load = () => import('./${module}/events.js');`,
            [`runtime/${module}/events.ts`]: 'export const event = 1;',
          },
        }),
      new RegExp(`projection/program.ts -> runtime/safe.ts -> runtime/${module}/events.ts`),
    );
  });
}

test('Program rejects package self-references in reachable modules', () => {
  for (const specifier of ['@mizar/core', '@mizar/core/projection']) {
    assert.throws(
      () =>
        checkProgramBoundary({
          files: {
            [program]: "export * from '../runtime/safe.js';",
            'runtime/safe.ts': `import { projectObserverAssist } from '${specifier}';`,
          },
        }),
      (error) =>
        error.message.includes('must use relative Core imports') &&
        error.message.endsWith(`runtime/safe.ts -> ${specifier}`),
    );
  }
});

test('Program allows a graph of Program-safe modules', () => {
  checkProgramBoundary({
    files: {
      [program]: "export * from '../runtime/shared';",
      'runtime/shared/index.ts': "export type { State } from '../state.js';",
      'runtime/state.ts': "export type State = { phase: 'live' };",
      'projection/private.ts': "export * from './observer-assist.js';",
    },
  });
});

const eslint = new ESLint({ cwd: fileURLToPath(new URL('../..', import.meta.url)) });

for (const [filePath, source, ruleId] of [
  ...['react', 'zod', '@mizar/core'].map((specifier) => [
    'packages/cs2-assets/src/boundary-probe.ts',
    `import '${specifier}';`,
    'no-restricted-imports',
  ]),
  [
    'apps/companion/src/boundary-probe.ts',
    "import '@mizar/core/src/runtime/state.js';",
    'no-restricted-imports',
  ],
  [
    'packages/testkit/src/probe/nested.ts',
    "import '../../../core/src/runtime/state.js';",
    'no-restricted-imports',
  ],
  [
    'packages/testkit/src/probe/nested.ts',
    "import '../../../core/dist/runtime/state.js';",
    'no-restricted-imports',
  ],
  ['apps/companion/src/boundary-probe.ts', "import 'cs2parser/parser';", 'no-restricted-imports'],
  ['packages/telemetry-cstv/src/boundary-probe.ts', "import 'cs2parser';", null],
  ['apps/web/src/boundary-probe.ts', "void import('node:fs/promises');", 'no-restricted-syntax'],
  [
    'apps/web/src/boundary-probe.ts',
    "window.__TAURI_INTERNALS__.invoke('prepare');",
    'no-restricted-syntax',
  ],
  [
    'apps/web/src/boundary-probe.ts',
    "window['__TAURI_INTERNALS__']?.['invoke']('prepare');",
    'no-restricted-syntax',
  ],
  [
    'apps/web/src/boundary-probe.js',
    'export const getTauri = (window) => window.__TAURI_INTERNALS__;',
    'no-restricted-syntax',
  ],
  [
    'apps/web/src/workspace/desktop-transport.ts',
    "window.__TAURI_INTERNALS__.invoke('prepare');",
    null,
  ],
]) {
  test(`ESLint ${ruleId === null ? 'allows' : 'rejects'} ${source} in ${filePath}`, async () => {
    const [result] = await eslint.lintText(source, { filePath });
    assert.deepEqual(
      result.messages.map((message) => message.ruleId),
      ruleId ? [ruleId] : [],
    );
  });
}
