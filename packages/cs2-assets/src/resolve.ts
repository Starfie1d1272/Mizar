import { resolveItemId } from '@cs2-toolkit/game-data';
import {
  CS2_ASSETS_GAME_DATA_SNAPSHOT,
  CS2_ITEMS_BY_CANONICAL_KEY,
  CS2_ITEMS_BY_GAME_DATA_ID,
} from './catalog.js';
import { CS2_ASSETS_BY_ID } from './manifest.js';
import type { Cs2AssetResolution } from './types.js';

export function getCs2Item(canonicalKey: string) {
  return CS2_ITEMS_BY_CANONICAL_KEY.get(canonicalKey);
}

export function getCs2Asset(assetId: string) {
  return CS2_ASSETS_BY_ID.get(assetId);
}

export function resolveCs2ItemByGsiName(gsiWeaponName: string): Cs2AssetResolution {
  const gameDataId = resolveItemId(CS2_ASSETS_GAME_DATA_SNAPSHOT, gsiWeaponName, 'auto');
  const item = gameDataId === null ? undefined : CS2_ITEMS_BY_GAME_DATA_ID.get(gameDataId);
  if (item === undefined) return { kind: 'unknown', gsiWeaponName };

  const asset = getCs2Asset(item.assetId);
  if (asset === undefined) {
    throw new Error(`CS2 asset manifest missing catalog asset: ${item.assetId}`);
  }

  return { kind: 'known', item, asset };
}
