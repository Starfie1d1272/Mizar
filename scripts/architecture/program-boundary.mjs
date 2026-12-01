import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const coreSource = fileURLToPath(new URL('../../packages/core/src/', import.meta.url));
const sourceExtension = /\.[cm]?[jt]sx?$/;
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
const forbidden = /(?:^|\/)(?:observer-assist|lookahead|future|game-events)(?:\/|\.|$)/;

function readCoreSources(root) {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && sourceExtension.test(entry.name))
      .map((entry) => {
        const file = join(entry.parentPath, entry.name);
        const path = relative(root, file).replaceAll('\\', '/');
        return [path, readFileSync(file, 'utf8')];
      }),
  );
}

function moduleSpecifiers(path, source) {
  const ast = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  const specifiers = new Set();
  function visit(node) {
    let reference;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      reference = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      reference = node.expression;
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      reference = node.argument.literal;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      reference = node.arguments[0];
    }
    if (reference && ts.isStringLiteralLike(reference)) specifiers.add(reference.text);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return specifiers;
}

function resolveModule(path, specifier, files) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
  const target = posix.join(posix.dirname(path), specifier);
  const stem = target.replace(sourceExtension, '');
  return [
    target,
    ...extensions.map((extension) => stem + extension),
    ...extensions.map((extension) => posix.join(stem, 'index' + extension)),
  ].find((candidate) => Object.hasOwn(files, candidate));
}

// File keys are POSIX paths relative to packages/core/src.
export function checkProgramBoundary({ files } = {}) {
  files ??= readCoreSources(coreSource);
  const entries = Object.keys(files).filter(
    (file) => file.startsWith('projection/program') && sourceExtension.test(file),
  );
  const visited = new Set();
  const queue = entries.map((file) => ({ file, chain: [file] }));
  for (const { file, chain } of queue) {
    if (visited.has(file)) continue;
    visited.add(file);
    for (const rawSpecifier of moduleSpecifiers(file, files[file])) {
      const specifier = rawSpecifier.replaceAll('\\', '/');
      if (specifier === '@mizar/core' || specifier.startsWith('@mizar/core/')) {
        throw new Error(
          `Program projection must use relative Core imports: ${[...chain, specifier].join(' -> ')}`,
        );
      }
      const target = resolveModule(file, specifier, files);
      if (forbidden.test(specifier) || (target && forbidden.test(target))) {
        throw new Error(
          `Program projection reaches a forbidden module: ${[...chain, target ?? specifier].join(
            ' -> ',
          )}`,
        );
      }
      if (target && !visited.has(target)) queue.push({ file: target, chain: [...chain, target] });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    checkProgramBoundary();
    console.log('Program projection boundary passed.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
