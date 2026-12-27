import { realpath } from 'node:fs/promises';
import { isAbsolute, relative as relativePath, resolve, sep } from 'node:path';
import { ResourceStoreError } from './resource-error.js';

export function checkPath(path: string): void {
  if (
    typeof path !== 'string' ||
    path.length > 512 ||
    !path.length ||
    path.includes('\\') ||
    path.includes(':')
  )
    throw new ResourceStoreError('resource_path_invalid');
  for (const part of path.split('/')) {
    if (
      !/^[a-zA-Z0-9_][a-zA-Z0-9_. -]*$/.test(part) ||
      /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
    )
      throw new ResourceStoreError('resource_path_invalid');
  }
}

export async function safePath(root: string, relative = ''): Promise<string> {
  if (relative) checkPath(relative);
  const base = resolve(root);
  const target = resolve(base, relative);
  const within = relativePath(base, target);
  if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within))
    throw new ResourceStoreError('resource_path_unsafe');
  const realBase = await realpath(base).catch(() => base);
  try {
    const realTarget = await realpath(target);
    const realWithin = relativePath(realBase, realTarget);
    if (realWithin === '..' || realWithin.startsWith('..' + sep) || isAbsolute(realWithin))
      throw new ResourceStoreError('resource_path_unsafe');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return target;
}
