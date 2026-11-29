import { describe, expect, it } from 'vitest';
import { canonicalizeCs2MapName } from '@mizar/core/map-name';
import { projectTeamEconomy } from '@mizar/core/projection';
import {
  RADAR_CALIBRATION_REVISION,
  SUPPORTED_RADAR_MAP_KEYS,
  classifyRadarLayer,
  defaultMapGeometryProvider,
  projectWorldPosition,
} from '../src/index.js';

describe('@cs2-toolkit/game-data host adoption', () => {
  it('preserves 10-map scope, cs2-overview/2026-09-16 revision, and Mizar layer semantics', () => {
    expect(RADAR_CALIBRATION_REVISION).toBe('cs2-overview/2026-09-16');
    expect(SUPPORTED_RADAR_MAP_KEYS).toHaveLength(10);
    expect(defaultMapGeometryProvider.resolve('de_cbble')).toBeNull();

    const mirage = defaultMapGeometryProvider.resolve('Mirage')!;
    expect(mirage.mapKey).toBe('de_mirage');
    expect(classifyRadarLayer(null, mirage)).toBe('single');

    const nuke = defaultMapGeometryProvider.resolve('de_nuke')!;
    expect(classifyRadarLayer(-400, nuke)).toBe('upper');
    expect(classifyRadarLayer(-600, nuke)).toBe('lower');
    expect(classifyRadarLayer(null, nuke)).toBe('unknown');

    const projected = projectWorldPosition(
      { x: -3453 + 7 * 512, y: 2887 - 7 * 512, z: -400 },
      nuke,
    );
    expect(projected).toEqual({
      x: 0.5,
      y: 0.5,
      outOfBounds: false,
      layer: 'upper',
    });
  });

  it('normalizes Dust II natively and retains unknown map names', () => {
    expect(canonicalizeCs2MapName('Dust II')).toBe('de_dust2');
    expect(canonicalizeCs2MapName('  de_custom_map  ')).toBe('de_custom_map');
    expect(canonicalizeCs2MapName('   ')).toBeNull();
  });

  it('resolves competitive loss bonus from @cs2-toolkit/game-data', () => {
    const bonuses = [0, 1, 2, 3, 4, 5].map(
      (losses) => projectTeamEconomy([], 'freezetime', losses).lossBonus,
    );
    expect(bonuses).toEqual([1400, 1900, 2400, 2900, 3400, 3400]);
  });
});
