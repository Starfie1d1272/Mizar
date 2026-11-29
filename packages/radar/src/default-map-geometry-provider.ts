import { getMap, resolveSnapshot, type MapDefinition } from '@cs2-toolkit/game-data';
import { canonicalizeCs2MapName } from '@mizar/core/map-name';
import type { MapGeometry, MapGeometryProvider } from './map-geometry.js';

export const SUPPORTED_RADAR_MAP_KEYS = [
  'de_dust2',
  'de_mirage',
  'de_inferno',
  'de_nuke',
  'de_ancient',
  'de_anubis',
  'de_cache',
  'de_overpass',
  'de_train',
  'de_vertigo',
] as const;

export type SupportedRadarMapKey = (typeof SUPPORTED_RADAR_MAP_KEYS)[number];

const gameDataResolution = resolveSnapshot({
  mode: 'realtime',
  allowRealtimeFallback: true,
});
if (gameDataResolution.snapshot === null) {
  throw new Error('Failed to resolve @cs2-toolkit/game-data snapshot for radar');
}
const gameDataSnapshot = gameDataResolution.snapshot;

/** Preserved external compatibility revision for the 10-map radar contract (e.g. RivalHub radar-view). */
export const RADAR_CALIBRATION_REVISION = 'cs2-overview/2026-09-16' as const;

function toMapGeometry(map: MapDefinition, calibrationRevision: string): MapGeometry {
  const { posX, posY, scale, referenceSize, splitZ } = map.calibration;
  return Object.freeze({
    mapKey: map.id,
    calibrationRevision,
    originWorld: Object.freeze({ x: posX, y: posY }),
    scaleWorldUnitsPerPixel: scale,
    referenceSize: Object.freeze({
      width: referenceSize,
      height: referenceSize,
    }),
    layerRule: Object.freeze(
      splitZ === null ? { kind: 'single' as const } : { kind: 'z-threshold' as const, splitZ },
    ),
  });
}

const MAP_GEOMETRIES = Object.freeze(
  Object.fromEntries(
    SUPPORTED_RADAR_MAP_KEYS.map((mapKey) => {
      const map = getMap(gameDataSnapshot, mapKey);
      if (map === null) {
        throw new Error(`Missing @cs2-toolkit/game-data calibration for ${mapKey}`);
      }
      return [mapKey, toMapGeometry(map, RADAR_CALIBRATION_REVISION)];
    }),
  ) as Record<SupportedRadarMapKey, MapGeometry>,
);

function canonicalMapKey(mapName: string): SupportedRadarMapKey | undefined {
  const canonical = canonicalizeCs2MapName(mapName);
  return canonical !== null && SUPPORTED_RADAR_MAP_KEYS.includes(canonical as SupportedRadarMapKey)
    ? (canonical as SupportedRadarMapKey)
    : undefined;
}

export const defaultMapGeometryProvider: MapGeometryProvider = Object.freeze({
  resolve(mapName: string | null): MapGeometry | null {
    if (mapName === null) {
      return null;
    }

    const mapKey = canonicalMapKey(mapName);
    return mapKey === undefined ? null : MAP_GEOMETRIES[mapKey];
  },
});
