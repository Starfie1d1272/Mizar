import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { verifySourceCi } from './verify-source-ci.mjs';

const sha = 'a'.repeat(40);
const repo = 'Starfie1d1272/Mizar';

function sourceCiApi({ conclusion = 'success', jobs = {} } = {}) {
  const run = {
    id: 42,
    run_attempt: 1,
    head_sha: sha,
    head_repository: { full_name: repo },
    head_branch: 'main',
    path: '.github/workflows/ci.yml',
    event: 'push',
    status: 'completed',
    conclusion,
    html_url: 'https://github.com/Starfie1d1272/Mizar/actions/runs/42',
  };
  return (endpoint) => {
    if (endpoint.includes('/workflows/ci.yml/runs')) {
      return [{ workflow_runs: [{ ...run, id: 41, conclusion: 'success' }, run] }];
    }
    assert.equal(endpoint, `repos/${repo}/actions/runs/42/attempts/1/jobs?per_page=100`);
    return [
      {
        jobs: ['ci-gate', 'quality', 'build', 'native build / Windows'].map((name) => ({
          name,
          status: 'completed',
          conclusion: jobs[name] ?? 'success',
          run_id: 42,
          head_sha: sha,
        })),
      },
    ];
  };
}

test('verifySourceCi accepts successful and skipped build jobs on the latest passing main run', () => {
  for (const conclusion of ['success', 'skipped']) {
    const api = sourceCiApi({ jobs: { build: conclusion, 'native build / Windows': conclusion } });
    const result = verifySourceCi(repo, sha, api);
    assert.equal(result.gitSha, sha);
    assert.equal(result.runId, 42);
  }
});

test('verifySourceCi rejects a failed latest main run even when an older run passed', () => {
  assert.throws(
    () => verifySourceCi(repo, sha, sourceCiApi({ conclusion: 'failure' })),
    /最新 CI 未成功/,
  );
});

test('verifySourceCi requires success for the gate and quality and rejects failed build jobs', () => {
  for (const [name, conclusion] of [
    ['ci-gate', 'skipped'],
    ['quality', 'skipped'],
    ['build', 'failure'],
    ['build', 'cancelled'],
    ['native build / Windows', 'failure'],
    ['native build / Windows', 'cancelled'],
  ]) {
    const api = sourceCiApi({ jobs: { [name]: conclusion } });
    assert.throws(
      () => verifySourceCi(repo, sha, api),
      new RegExp(`CI 任务缺失或结果不符合要求：${name}`),
    );
  }
});

test('verify-source-ci CLI --sha rejects invalid sha without creating manifest', () => {
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        ['scripts/qualification/verify-source-ci.mjs', '--sha', 'bad'],
        {
          env: { ...process.env, GH_REPO: 'Starfie1d1272/Mizar' },
          encoding: 'utf8',
          stdio: 'pipe',
        },
      ),
    /无效的 CI 仓库或源码 SHA/,
  );
});
