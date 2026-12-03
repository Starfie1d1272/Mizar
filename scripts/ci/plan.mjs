import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DOC_ONLY_FILES = new Set([
  'README.md',
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'DESIGN.md',
  'PRODUCT.md',
  'SECURITY.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
]);

const DOC_ONLY_PREFIXES = ['docs/', '.github/ISSUE_TEMPLATE/'];

const RUST_BUILD_PATHS = [
  'apps/desktop/src-tauri',
  'apps/desktop/installer',
  'config/mizar_observer.cfg',
  '.cargo',
];

const JS_BUILD_EXCLUDED_PATHS = [
  ...RUST_BUILD_PATHS,
  'scripts/web-installer',
  '.github/workflows/release.yml',
  '.github/workflows/diagnostics-release.yml',
  '.github/workflows/pr-metadata.yml',
];

const NATIVE_RUST_PATHS = [
  ...RUST_BUILD_PATHS,
  'packages/protocol/src/desktop-ipc.generated.ts',
  'apps/companion/src/match-context/lifecycle-contract.json',
  'scripts/qualification/bundle/gsi-discovery.ps1',
  'scripts/qualification/gsi-recovery-and-discovery.test.mjs',
  'scripts/qualification/app-version.mjs',
  'scripts/architecture/windows-ipc-acl.mjs',
  '.github/workflows/ci.yml',
  'scripts/ci/plan.mjs',
];

const WEB_INSTALLER_PATHS = [
  'scripts/web-installer',
  'config/distribution.json',
  '.github/workflows/ci.yml',
  'scripts/ci/plan.mjs',
];

const FULL_PLAN = { run_build: true, run_native_rust: true, run_web_installer: true };
const ZERO_SHA = '0'.repeat(40);

function isDocOnlyPath(file) {
  return DOC_ONLY_FILES.has(file) || DOC_ONLY_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function matchesAnyPath(file, paths) {
  return paths.some((target) => file === target || file.startsWith(`${target}/`));
}

export function planFromChangedFiles(changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return { ...FULL_PLAN };
  }
  return {
    run_build: changedFiles.some(
      (file) =>
        !isDocOnlyPath(file) &&
        !file.startsWith('rust-toolchain') &&
        !matchesAnyPath(file, JS_BUILD_EXCLUDED_PATHS),
    ),
    run_native_rust: changedFiles.some(
      (file) => file.startsWith('rust-toolchain') || matchesAnyPath(file, NATIVE_RUST_PATHS),
    ),
    run_web_installer: changedFiles.some((file) => matchesAnyPath(file, WEB_INSTALLER_PATHS)),
  };
}

export function computeCiPlan({
  eventName = process.env.GITHUB_EVENT_NAME,
  prBase = process.env.PR_BASE,
  pushBefore = process.env.PUSH_BEFORE,
  sha = process.env.GITHUB_SHA,
  cwd,
  diff = (base, head) =>
    execFileSync('git', ['diff', '--no-renames', '--name-only', base, head], {
      cwd,
      encoding: 'utf8',
    }),
} = {}) {
  if (eventName !== 'pull_request' && eventName !== 'push') return { ...FULL_PLAN };
  const base = eventName === 'push' ? pushBefore : prBase;
  if (!base || base === ZERO_SHA || !sha) return { ...FULL_PLAN };
  try {
    const files = diff(base, sha)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return planFromChangedFiles(files);
  } catch {
    return { ...FULL_PLAN };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = computeCiPlan();
  if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required');
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `run_build=${plan.run_build}\nrun_native_rust=${plan.run_native_rust}\nrun_web_installer=${plan.run_web_installer}\n`,
  );
  console.log(
    `CI plan: build=${plan.run_build}, native_rust=${plan.run_native_rust}, web_installer=${plan.run_web_installer}`,
  );
}
