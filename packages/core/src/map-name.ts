import { resolveMapId, resolveSnapshot } from '@cs2-toolkit/game-data';

const gameDataResolution = resolveSnapshot({
  mode: 'realtime',
  allowRealtimeFallback: true,
});
if (gameDataResolution.snapshot === null) {
  throw new Error('Failed to resolve @cs2-toolkit/game-data snapshot for map-name');
}
const gameDataSnapshot = gameDataResolution.snapshot;

/**
 * Normalizes a CS2 map name via @cs2-toolkit/game-data while retaining
 * Mizar's host semantics: whitespace normalization and passthrough of unknown map names.
 */
export function canonicalizeCs2MapName(value: string): string | null {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
  if (normalized.length === 0) return null;
  return resolveMapId(gameDataSnapshot, normalized) ?? normalized;
}

export function cs2MapNamesEqual(left: string, right: string): boolean {
  const canonicalLeft = canonicalizeCs2MapName(left);
  const canonicalRight = canonicalizeCs2MapName(right);
  return canonicalLeft !== null && canonicalLeft === canonicalRight;
}
