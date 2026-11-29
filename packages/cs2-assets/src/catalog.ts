import { getItem, resolveSnapshot } from '@cs2-toolkit/game-data';
import catalogFile from '../catalog/items.json' with { type: 'json' };

import type { Cs2ItemCatalogEntry, Cs2ItemCatalogFile, Cs2ItemMetadata } from './types.js';

const gameDataResolution = resolveSnapshot({
  mode: 'realtime',
  allowRealtimeFallback: true,
});
if (gameDataResolution.snapshot === null) {
  throw new Error('Failed to resolve @cs2-toolkit/game-data snapshot for cs2-assets');
}
export const CS2_ASSETS_GAME_DATA_SNAPSHOT = gameDataResolution.snapshot;

const rawCatalog = catalogFile as {
  readonly schemaVersion: Cs2ItemCatalogFile['schemaVersion'];
  readonly items: readonly Cs2ItemCatalogEntry[];
};

const hydratedItems: readonly Cs2ItemMetadata[] = rawCatalog.items.map((entry) => {
  if (entry.gameDataId === null) {
    return { ...entry, gsiWeaponNames: [], aliases: [] };
  }
  const gameDataItem = getItem(CS2_ASSETS_GAME_DATA_SNAPSHOT, entry.gameDataId, 'valve');
  if (gameDataItem === null) {
    throw new Error(
      `@cs2-toolkit/game-data missing item "${entry.gameDataId}" for ${entry.canonicalKey}`,
    );
  }
  const gsiWeaponNames = gameDataItem.aliases.gsi;
  const gsiSet = new Set(gsiWeaponNames);
  const aliases = [...gameDataItem.aliases.demo, ...gameDataItem.aliases.short].filter(
    (alias) => !gsiSet.has(alias),
  );
  return { ...entry, gsiWeaponNames, aliases };
});

export const CS2_ITEM_CATALOG_FILE: Cs2ItemCatalogFile = {
  schemaVersion: rawCatalog.schemaVersion,
  items: hydratedItems,
};
export const CS2_ITEM_CATALOG: readonly Cs2ItemMetadata[] = hydratedItems;

export const CS2_ITEMS_BY_CANONICAL_KEY = new Map(
  CS2_ITEM_CATALOG.map((item) => [item.canonicalKey, item] as const),
);

export const CS2_ITEMS_BY_GAME_DATA_ID = new Map(
  CS2_ITEM_CATALOG.flatMap((item) =>
    item.gameDataId === null ? [] : ([[item.gameDataId, item]] as const),
  ),
);

const gsiWeaponNameIndex = new Map<string, Cs2ItemMetadata>();
for (const item of CS2_ITEM_CATALOG) {
  for (const gsiWeaponName of [...item.gsiWeaponNames, ...item.aliases]) {
    gsiWeaponNameIndex.set(gsiWeaponName, item);
  }
}

export const CS2_ITEMS_BY_GSI_WEAPON_NAME = gsiWeaponNameIndex;
