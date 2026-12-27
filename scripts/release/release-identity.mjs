import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeLogText } from '../build/product-logs.mjs';

const REPOSITORY = 'Starfie1d1272/Mizar';
const MAIN_REF = 'refs/heads/main';
const RELEASE_WORKFLOW = '.github/workflows/release.yml';
const isSha = (sha) => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha);

function assertMainWorkflow(context, checkedOutSha) {
  if (
    context.repository !== REPOSITORY ||
    context.ref !== MAIN_REF ||
    context.event !== 'workflow_dispatch' ||
    context.workflowRef !== `${REPOSITORY}/${RELEASE_WORKFLOW}@${MAIN_REF}` ||
    !isSha(context.sha) ||
    checkedOutSha !== context.sha
  )
    throw new Error('发布工作流必须来自 main，checkout 必须等于本次工作流源码 SHA');
}

export function assertReleaseIdentity(context, checkedOutSha, requestedSha, manifestSha) {
  assertMainWorkflow(context, checkedOutSha);
  if (requestedSha !== context.sha || (manifestSha !== undefined && manifestSha !== context.sha))
    throw new Error('候选、请求源码与签发工作流 SHA 必须一致');
  return context.sha;
}

export function releaseAttestationArgs(file, sourceSha, bundle) {
  if (!isSha(sourceSha)) throw new Error('来源证明必须绑定有效产品源码 SHA');
  return [
    'attestation',
    'verify',
    file,
    '--repo',
    REPOSITORY,
    '--signer-workflow',
    `${REPOSITORY}/${RELEASE_WORKFLOW}@${MAIN_REF}`,
    '--source-ref',
    MAIN_REF,
    '--source-digest',
    sourceSha,
    ...(bundle ? ['--bundle', bundle] : []),
  ];
}

export async function verifyReleaseAttestations(subjects, execute = promisify(execFile)) {
  if (!Array.isArray(subjects) || subjects.length === 0) throw new Error('缺少待验证原始资产');
  const argumentsBySubject = subjects.map(({ file, sourceSha, bundle }) =>
    releaseAttestationArgs(file, sourceSha, bundle),
  );
  for (const args of argumentsBySubject) {
    try {
      await execute('gh', args, {
        timeout: 60000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GH_DEBUG: '1' },
      });
    } catch (error) {
      const diagnostics = [error.stdout, error.stderr].filter(Boolean).join('\n') || error.message;
      // eslint-disable-next-line preserve-caught-error -- Raw gh errors retain credentials and signed URLs; preserve only sanitized diagnostics.
      throw new Error(
        safeLogText(
          `gh attestation verification failed (code=${error.code ?? 'unknown'}, signal=${error.signal ?? 'none'}): ${diagnostics}`,
          [process.env.GH_TOKEN, process.env.GITHUB_TOKEN],
        ),
      );
    }
  }
}

const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
function workflowContext() {
  return {
    repository: process.env.GITHUB_REPOSITORY,
    ref: process.env.GITHUB_REF,
    sha: process.env.GITHUB_SHA,
    event: process.env.GITHUB_EVENT_NAME,
    workflowRef: process.env.GITHUB_WORKFLOW_REF,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'release' && args.length <= 1) {
    const checkedOutSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const manifest = args[0] ? await readJson(args[0]) : undefined;
    const sha = assertReleaseIdentity(
      workflowContext(),
      checkedOutSha,
      process.env.RELEASE_SOURCE_INPUT ?? process.env.QUALIFICATION_SOURCE_INPUT,
      manifest?.gitSha,
    );
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
    console.log(`候选与签发身份一致：${sha}`);
  } else if (mode === 'attestation' && (args.length === 2 || args.length === 4)) {
    if (args.length === 4 && args[2] !== '--bundle') throw new Error('非法证明参数');
    await verifyReleaseAttestations([{ file: args[0], sourceSha: args[1], bundle: args[3] }]);
  } else if (mode === 'attestations' && args.length >= 2) {
    await verifyReleaseAttestations(args.slice(1).map((file) => ({ file, sourceSha: args[0] })));
  } else
    throw new Error(
      '用法：release-identity.mjs release [manifest] | attestation file SHA [--bundle file] | attestations SHA file...',
    );
}
