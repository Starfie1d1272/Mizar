import { builtinModules } from 'node:module';
import eslint from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

const recommendedTypeScriptConfigs = tseslint.configs.recommended.map((config) => ({
  ...config,
  files: ['**/*.{ts,tsx,mts,cts}'],
}));

const sourceFiles = 'src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}';
const workspaceSources = ['apps/*', 'packages/*'].map((directory) => `${directory}/${sourceFiles}`);
const publicEntry = {
  regex: String.raw`^(?:@mizar/[^/]+/src|(?:\.{1,2}/){2,}(?:.*/)?src)(?:/|$)`,
  message: 'Use the workspace package name and its public exports.',
};
const cstvParser = {
  regex: '^cs2parser(?:/|$)',
  message: 'cs2parser belongs to the CSTV source adapter.',
};
const nodeOnly = {
  regex: `^(?:node:|(?:${builtinModules.filter((name) => !name.startsWith('node:')).join('|')})(?:/|$))`,
  message: 'Keep Node built-ins outside environment-neutral source.',
};
const server = ['fastify', 'ws', 'vite', '@vitejs/', '@supabase/'];
const ui = ['react', 'react-dom'];
const database = ['drizzle-orm', 'pg', 'postgres', 'mysql2', 'sqlite3', 'better-sqlite3'];
const adapters = ['rivalhub', 'radar', 'testkit'];
const applications = ['web', 'companion'];
const packageBoundaries = {
  'packages/core': [
    [...ui, ...server],
    ['telemetry-gsi', 'telemetry-cstv', 'rivalhub', 'testkit', ...applications],
    { regex: '(?:^|/)apps/', message: 'Keep application source outside Core.' },
  ],
  'packages/protocol': [
    [...ui, ...server, ...database],
    ['core', 'telemetry-gsi', ...adapters],
  ],
  'packages/radar': [
    [...ui, ...server],
    ['telemetry-gsi', 'rivalhub'],
  ],
  'packages/cs2-assets': [
    [...ui, ...server, 'zod'],
    ['core', 'protocol', 'telemetry-gsi', 'telemetry-cstv', ...adapters, ...applications],
  ],
  'packages/telemetry-gsi': [
    [...ui, ...server, 'zod', ...database],
    ['protocol', ...adapters, ...applications],
  ],
  'packages/telemetry-cstv': [
    [...ui, ...server, 'zod', ...database],
    ['protocol', 'telemetry-gsi', ...adapters, ...applications],
  ],
  'apps/web': [server, ['telemetry-gsi', 'rivalhub']],
  'packages/rivalhub': [
    ['@supabase/', ...database],
    [],
    { regex: String.raw`(?:^|[/\\])RivalHub[/\\]`, message: 'Use the RivalHub public contract.' },
  ],
};

const desktopTransport = 'apps/web/src/workspace/desktop-transport.ts';
const desktopIpc = {
  selector:
    'CallExpression[callee.type="MemberExpression"]:matches([callee.property.name="invoke"][callee.computed=false], [callee.property.value="invoke"]) > MemberExpression.callee > :matches(Identifier.object[name="__TAURI_INTERNALS__"], MemberExpression.object[property.name="__TAURI_INTERNALS__"], MemberExpression.object[property.value="__TAURI_INTERNALS__"])',
  message: 'Call Desktop IPC through workspace/desktop-transport.ts.',
};

function importBoundary(files, patterns, syntax = [], ignores = []) {
  return {
    files,
    ignores,
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: patterns.map((pattern) => ({ ...pattern, caseSensitive: true })) },
      ],
      'no-restricted-syntax': [
        'error',
        ...syntax,
        ...patterns.map(({ regex, message }) => {
          const expression = regex.replaceAll('/', String.raw`\/`);
          return {
            selector: `ImportExpression[source.value=/${expression}/], CallExpression[callee.name="require"] > Literal.arguments:first-child[value=/${expression}/]`,
            message,
          };
        }),
      ],
    },
  };
}

export default tseslint.config(
  {
    ignores: ['**/.agent-tmp/**', '**/.tmp/**', '**/dist/**', '**/node_modules/**'],
  },
  eslint.configs.recommended,
  ...recommendedTypeScriptConfigs,
  importBoundary(workspaceSources, [publicEntry, cstvParser]),
  ...Object.entries(packageBoundaries).map(([directory, [external, workspaces, path]]) => {
    const packages = [...external, ...workspaces.map((name) => `@mizar/${name}`)];
    const packagePattern = {
      regex: `^(?:${packages.map((name) => (name.endsWith('/') ? name : `${name}(?:/|$)`)).join('|')})`,
      message: `Keep those dependencies outside ${directory}.`,
    };
    const patterns = [
      publicEntry,
      ...(directory === 'packages/telemetry-cstv' ? [] : [cstvParser]),
      ...(directory === 'packages/rivalhub' ? [] : [nodeOnly]),
      packagePattern,
      ...(path ? [path] : []),
    ];
    const boundary = importBoundary([`${directory}/${sourceFiles}`], patterns);
    return directory === 'apps/web'
      ? [
          boundary,
          importBoundary(
            ['apps/web/src/**/*.{ts,tsx}'],
            patterns,
            [desktopIpc],
            [desktopTransport],
          ),
        ]
      : boundary;
  }),
  {
    files: ['apps/web/**/*.{ts,tsx}', 'packages/hud-view/src/**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
    },
    rules: {
      ...reactHooks.configs['recommended-latest'].rules,
    },
  },
  {
    files: ['scripts/**/*.mjs', 'packages/design-tokens/scripts/**/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
      },
    },
  },
);
