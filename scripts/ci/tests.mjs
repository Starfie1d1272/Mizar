import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import { startVitest } from 'vitest/node';

const root = fileURLToPath(new URL('../../', import.meta.url));
const group = process.argv[2];
if (!['scripts', 'product'].includes(group)) {
  throw new Error('Usage: node scripts/ci/tests.mjs <scripts|product>');
}
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter((file) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file))
  .filter((file) => file.startsWith('scripts/') === (group === 'scripts'));
if (!files.length) throw new Error(`No tests found for ${group}`);
for (const file of files) {
  const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  if (!/from\s*['"]vitest['"]/.test(source) || /from\s*['"]node:test['"]/.test(source)) {
    throw new Error(`Test must use Vitest: ${file}`);
  }
}
console.log(`CI ${group}: ${files.length} Vitest tests`);
const ctx = await startVitest(
  'test',
  [],
  { root, config: false, watch: false, include: files, exclude: [], maxWorkers: 4 },
  { oxc: { jsx: { runtime: 'automatic' } } },
);
if (!ctx) throw new Error('Vitest did not start');
await ctx.close();
