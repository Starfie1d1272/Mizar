import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeCiPlan, planFromChangedFiles } from './plan.mjs';

test('missing or zero base, missing head and other events fall back without a diff', (t) => {
  const fullPlan = { run_build: true, run_native_rust: true, run_web_installer: true };
  for (const overrides of [
    { eventName: 'pull_request', prBase: '' },
    { eventName: 'push', pushBefore: '' },
    { eventName: 'push', pushBefore: '0'.repeat(40) },
    { eventName: 'push', sha: '' },
    { eventName: 'workflow_dispatch' },
    { eventName: 'schedule' },
  ]) {
    const diff = vi.fn(() => 'docs/guide/quick-start.md\n');
    const plan = computeCiPlan({
      prBase: 'a'.repeat(40),
      pushBefore: 'b'.repeat(40),
      sha: 'c'.repeat(40),
      diff,
      ...overrides,
    });
    assert.deepEqual(plan, fullPlan, JSON.stringify(overrides));
    assert.equal(diff.mock.calls.length, 0);
  }
});

test('a failed diff falls back to running everything on PRs and pushes', (t) => {
  for (const eventName of ['pull_request', 'push']) {
    const diff = vi.fn(() => {
      throw new Error('git failed');
    });
    const plan = computeCiPlan({
      eventName,
      prBase: 'a'.repeat(40),
      pushBefore: 'b'.repeat(40),
      sha: 'c'.repeat(40),
      diff,
    });
    assert.deepEqual(plan, { run_build: true, run_native_rust: true, run_web_installer: true });
    assert.equal(diff.mock.calls.length, 1);
  }
});

test('repository docs and release or PR metadata workflows skip both builds', () => {
  assert.deepEqual(
    planFromChangedFiles([
      'docs/guide/quick-start.md',
      'CHANGELOG.md',
      'README.md',
      'AGENTS.md',
      '.github/workflows/release.yml',
      '.github/workflows/diagnostics-release.yml',
      '.github/workflows/pr-metadata.yml',
    ]),
    {
      run_build: false,
      run_native_rust: false,
      run_web_installer: false,
    },
  );
});

test('Rust inputs and WebInstaller sources run their own native checks', () => {
  for (const file of [
    'apps/desktop/src-tauri/src/lib.rs',
    'apps/desktop/installer/Cargo.lock',
    '.cargo/config.toml',
    'rust-toolchain',
    'rust-toolchain.toml',
    'config/mizar_observer.cfg',
  ]) {
    assert.deepEqual(
      planFromChangedFiles([file]),
      { run_build: false, run_native_rust: true, run_web_installer: false },
      file,
    );
  }
  assert.deepEqual(planFromChangedFiles(['scripts/web-installer/Program.cs']), {
    run_build: false,
    run_native_rust: false,
    run_web_installer: true,
  });
  assert.deepEqual(planFromChangedFiles(['config/distribution.json']), {
    run_build: true,
    run_native_rust: false,
    run_web_installer: true,
  });
});

test('JS inputs and unknown paths retain the build, including mixed changes', () => {
  for (const file of [
    'apps/web/README.md',
    'apps/companion/src/app.ts',
    'packages/protocol/src/index.ts',
    'config/new-config.json',
    'package.json',
    'pnpm-lock.yaml',
    'tsconfig.web.json',
    'new-tool/src/index.ts',
  ]) {
    assert.equal(planFromChangedFiles(['docs/guide/quick-start.md', file]).run_build, true, file);
  }
});

test('cross-language contracts run JS and Rust, and CI plan changes run all checks', () => {
  for (const file of [
    'packages/protocol/src/desktop-ipc.generated.ts',
    'apps/companion/src/match-context/lifecycle-contract.json',
  ]) {
    assert.deepEqual(
      planFromChangedFiles([file]),
      { run_build: true, run_native_rust: true, run_web_installer: false },
      file,
    );
  }
  for (const file of ['scripts/ci/plan.mjs', '.github/workflows/ci.yml']) {
    assert.deepEqual(
      planFromChangedFiles([file]),
      { run_build: true, run_native_rust: true, run_web_installer: true },
      file,
    );
  }
});

test('PR and multi-commit push diffs include files renamed out of a native directory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mizar-plan-rename-'));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  await mkdir(join(dir, 'apps/desktop/src-tauri'), { recursive: true });
  await mkdir(join(dir, 'docs'), { recursive: true });
  await writeFile(join(dir, 'apps/desktop/src-tauri/notes.txt'), 'same content across rename\n');
  git('add', '.');
  git('commit', '-m', 'init');
  const base = git('rev-parse', 'HEAD');
  git('mv', 'apps/desktop/src-tauri/notes.txt', 'docs/notes.txt');
  git('commit', '-m', 'move out of native');
  for (const file of ['first.md', 'second.md']) {
    await writeFile(join(dir, 'docs', file), 'docs only\n');
    git('add', 'docs');
    git('commit', '-m', `add ${file}`);
  }
  const head = git('rev-parse', 'HEAD');

  const expected = { run_build: false, run_native_rust: true, run_web_installer: false };
  const lastCommit = git('rev-parse', 'HEAD^');
  assert.deepEqual(
    computeCiPlan({
      eventName: 'pull_request',
      prBase: base,
      pushBefore: lastCommit,
      sha: head,
      cwd: dir,
    }),
    expected,
  );
  assert.deepEqual(
    computeCiPlan({ eventName: 'push', prBase: lastCommit, pushBefore: base, sha: head, cwd: dir }),
    expected,
  );
});
