import { getItem, resolveSnapshot } from '@cs2-toolkit/game-data';
import catalogFile from '../catalog/items.json' with { type: 'json' };

import type { Cs2ItemCatalogFile, Cs2ItemMetadata } from './types.js';

const gameDataResolution = resolveSnapshot({
  mode: 'realtime',
  allowRealtimeFallback: true,
});
if (gameDataResolution.snapshot === null) {
  throw new Error('Failed to resolve @cs2-toolkit/game-data snapshot for cs2-assets');
}
export const CS2_ASSETS_GAME_DATA_SNAPSHOT = gameDataResolution.snapshot;

export const CS2_ITEM_CATALOG_FILE = catalogFile as Cs2ItemCatalogFile;
export const CS2_ITEM_CATALOG: readonly Cs2ItemMetadata[] = CS2_ITEM_CATALOG_FILE.items;

for (const item of CS2_ITEM_CATALOG) {
  if (
    item.gameDataId !== null &&
    getItem(CS2_ASSETS_GAME_DATA_SNAPSHOT, item.gameDataId, 'valve') === null
  ) {
    throw new Error(
      `@cs2-toolkit/game-data missing item "${item.gameDataId}" for ${item.canonicalKey}`,
    );
  }
}

export const CS2_ITEMS_BY_CANONICAL_KEY = new Map(
  CS2_ITEM_CATALOG.map((item) => [item.canonicalKey, item] as const),
);

export const CS2_ITEMS_BY_GAME_DATA_ID = new Map(
  CS2_ITEM_CATALOG.flatMap((item) =>
    item.gameDataId === null ? [] : ([[item.gameDataId, item]] as const),
  ),
);
