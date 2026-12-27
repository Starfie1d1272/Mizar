import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertSourceJobs } from '../ci/source-contract.mjs';
function githubApi(endpoint) {
  // One compact JSON value per page also supports older gh without --slurp.
  const output = execFileSync('gh', ['api', '--paginate', '--jq', 'tojson', endpoint], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return output
    .trim()
    .split('\n')
    .map((page) => JSON.parse(page));
}

export function verifySourceCi(repository, sourceSha, api = githubApi) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error('无效的 CI 仓库或源码 SHA');
  }
  const runs = api(
    `repos/${repository}/actions/workflows/ci.yml/runs?head_sha=${sourceSha}&per_page=100`,
  )
    .flatMap((page) => page.workflow_runs)
    .filter(
      (run) =>
        run.head_sha === sourceSha &&
        run.head_repository?.full_name === repository &&
        run.head_branch === 'main' &&
        run.path === '.github/workflows/ci.yml' &&
        ['push', 'workflow_dispatch', 'schedule'].includes(run.event),
    )
    .sort((a, b) => b.id - a.id);
  const run = runs[0];
  const retryHint = `请通过 ci.yml 的 workflow_dispatch 为 main 上的源码 SHA ${sourceSha} 运行完整 CI，通过后再重试发布`;
  if (!run || run.status !== 'completed' || run.conclusion !== 'success') {
    throw new Error(`最新 CI 未成功。${retryHint}`);
  }
  const jobs = api(
    `repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`,
  ).flatMap((page) => page.jobs);
  try {
    assertSourceJobs(jobs, run);
  } catch (error) {
    throw new Error(`${error.message}。${retryHint}`, { cause: error });
  }
  return { gitSha: sourceSha, runId: run.id, runAttempt: run.run_attempt, url: run.html_url };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , arg1, arg2] = process.argv;
  if (arg1 === '--sha') {
    if (!arg2) throw new Error('用法：verify-source-ci.mjs --sha <40位源码SHA>');
    const evidence = verifySourceCi(process.env.GH_REPO, arg2);
    console.log(`源码 CI 已通过：${evidence.url}`);
  } else {
    if (!arg1 || !arg2) throw new Error('用法：verify-source-ci.mjs <manifest.json> <output.json>');
    const manifest = JSON.parse(await readFile(arg1, 'utf8'));
    const evidence = verifySourceCi(process.env.GH_REPO, manifest.gitSha);
    await writeFile(arg2, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`源码 CI 已通过：${evidence.url}`);
  }
}
