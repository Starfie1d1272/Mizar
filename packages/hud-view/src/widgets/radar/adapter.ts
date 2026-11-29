import { getMap, resolveSnapshot, type MapLayer } from '@cs2-toolkit/game-data';
import { createRadarMapInfo, type RadarViewFrame } from '@cs2-toolkit/radar';
import type { RadarSnapshot } from '@mizar/protocol/radar';
import {
  defaultMapGeometryProvider,
  projectWorldPosition,
  projectWorldDirection,
  projectWorldRadius,
  selectActiveRadarLayer,
  type RadarLayer,
} from '@mizar/radar';
import { resolveCs2ItemByGsiName } from '@mizar/cs2-assets';
import { observerHotkeyLabel } from '../../observer-hotkey.js';

const REALTIME_GAME_DATA_SNAPSHOT = resolveSnapshot({
  mode: 'realtime',
  allowRealtimeFallback: true,
}).snapshot;

function toToolkitLayer(layer: RadarLayer): MapLayer {
  return layer === 'upper' ? 'default' : layer;
}

function resolveRadarGeometryAndMap(snapshot: RadarSnapshot | null) {
  if (
    !snapshot ||
    snapshot.payload.telemetryFreshness !== 'fresh' ||
    snapshot.payload.identityState === 'mismatch'
  ) {
    return null;
  }
  const geometry = defaultMapGeometryProvider.resolve(snapshot.payload.mapName);
  if (!geometry || !REALTIME_GAME_DATA_SNAPSHOT) return null;
  const mapDef = getMap(REALTIME_GAME_DATA_SNAPSHOT, geometry.mapKey);
  if (!mapDef) return null;
  return { geometry, mapDef };
}

/** Check availability without projecting every player and utility position. */
export function hasRadarViewFrame(snapshot: RadarSnapshot | null): boolean {
  return resolveRadarGeometryAndMap(snapshot) !== null;
}

/** Local protocol and world calibration stay in Mizar's adapter. */
export function toRadarViewFrame(snapshot: RadarSnapshot | null): RadarViewFrame | null {
  const resolved = resolveRadarGeometryAndMap(snapshot);
  if (!snapshot || !resolved) return null;
  const { geometry, mapDef } = resolved;
  const unitRadius = projectWorldRadius(1, geometry)!;
  const project = (position: { x: number; y: number; z: number } | null) => {
    const point = projectWorldPosition(position, geometry);
    return point && position
      ? { x: point.x, y: point.y, layer: toToolkitLayer(point.layer), z: position.z * unitRadius }
      : null;
  };
  const { cursor: c, payload: p } = snapshot;
  return {
    boundary: JSON.stringify([
      c.producerInstanceId,
      c.liveSessionId,
      c.programSourceGeneration,
      c.mapEpoch,
    ]),
    sequence: snapshot.channelSeq,
    sampleSequence: c.programReceiveSequence,
    mapId: geometry.mapKey,
    calibrationRevision: geometry.calibrationRevision,
    mapInfo: createRadarMapInfo(mapDef),
    layers: geometry.layerRule.kind === 'single' ? ['single'] : ['default', 'lower'],
    activeLayer: toToolkitLayer(selectActiveRadarLayer(p, geometry)),
    payload: {
      observedPlayerSourceId: p.observedPlayerSourceId,
      retainEffectAnchors: true,
      playersComplete: p.coverage.allPlayers === 'present',
      players: p.players.map((player) => {
        const item = resolveCs2ItemByGsiName(player.activeWeapon?.name ?? '');
        return {
          sourcePlayerId: player.sourcePlayerId,
          side: player.side,
          lifeState: player.lifeState,
          position: project(player.position),
          facing: projectWorldDirection(player.forward),
          label: observerHotkeyLabel(player.observerSlot),
          health: player.health,
          flashAmount: player.flashAmount,
          activeWeapon: player.activeWeapon
            ? {
                ...player.activeWeapon,
                firearm: item.kind === 'known' && item.item.kind === 'firearm',
              }
            : null,
        };
      }),
      bomb: p.bomb ? { ...p.bomb, position: project(p.bomb.position) } : null,
      grenades: p.grenades.map((g) => ({
        sourceEntityId: g.sourceEntityId,
        kind: g.kind,
        ownerSourceId: g.ownerSourceId,
        position: project(g.position),
        lifetimeSeconds: g.lifetimeSeconds,
        effectTimeSeconds: g.effectTimeSeconds,
        moving:
          g.velocity === null ? null : Math.hypot(g.velocity.x, g.velocity.y, g.velocity.z) > 0.01,
        flames: g.flames.flatMap((f) => {
          const position = project(f.position);
          return position ? [{ sourceFlameId: f.sourceFlameId, position }] : [];
        }),
      })),
    },
  };
}
