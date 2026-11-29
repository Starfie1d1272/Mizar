import {
  MAX_GSI_DIAGNOSTICS,
  parseGsiDecimal,
  parseGsiPayload,
  parseGsiVector,
  type GsiBomb,
  type GsiDiagnostic as ToolkitGsiDiagnostic,
  type GsiGrenade,
  type GsiMap,
  type GsiPhaseCountdowns,
  type GsiPlayer,
  type GsiRound,
  type GsiRoundBombState,
  type GsiTeamInfo,
} from '@cs2-toolkit/gsi';
import type {
  ObservedBomb,
  ObservedGrenade,
  ObservedGrenadeFlame,
  ObservedMap,
  ObservedMapSide,
  ObservedMatchStats,
  ObservedPlayer,
  ObservedPlayerState,
  ObservedPhaseCountdown,
  ObservedRound,
  ObservedRoundWin,
  ObservedTelemetry,
  ObservedWeapon,
  RoundBombState,
  RoundWinCondition,
  SourceSide,
  TelemetryCoverage,
  TelemetryObservation,
  TelemetryReceiveContext,
} from '@mizar/core/telemetry';
import type { GsiDiagnostic, GsiDiagnosticBatch } from './diagnostics/types.js';

export type GsiAdaptResult =
  | {
      readonly ok: true;
      readonly observation: TelemetryObservation;
      readonly diagnostics: GsiDiagnosticBatch;
    }
  | {
      readonly ok: false;
      readonly diagnostics: GsiDiagnosticBatch;
    };

function compareSourceKeys(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function mapDiagnostic(diagnostic: ToolkitGsiDiagnostic): GsiDiagnostic {
  const path = diagnostic.path === '' || diagnostic.path === '$' ? '$' : `$.${diagnostic.path}`;
  switch (diagnostic.code) {
    case 'invalid_root':
      return { code: 'INVALID_ROOT', severity: 'fatal', path };
    case 'invalid_block':
      return { code: 'UNEXPECTED_BLOCK_SHAPE', severity: 'error', path };
    case 'unknown_enum':
      return { code: 'UNKNOWN_GSI_ENUM', severity: 'warning', path };
    case 'invalid_field':
      return { code: 'INVALID_FIELD', severity: 'error', path };
  }
}

function toDiagnosticBatch(
  entries: readonly ToolkitGsiDiagnostic[],
  suppressedCount: number,
  extraEntries: readonly GsiDiagnostic[] = [],
): GsiDiagnosticBatch {
  const mapped = entries.map(mapDiagnostic);
  const combined = [...mapped, ...extraEntries];
  const capped = combined.slice(0, MAX_GSI_DIAGNOSTICS);
  const overflowCount = Math.max(0, combined.length - MAX_GSI_DIAGNOSTICS);
  return {
    entries: capped,
    suppressedCount: suppressedCount + overflowCount,
  };
}

function mapMapSide(side: GsiTeamInfo): ObservedMapSide {
  return {
    ...(side.name === undefined ? {} : { name: side.name }),
    ...(side.score === undefined ? {} : { score: side.score }),
    ...(side.timeouts_remaining === undefined
      ? {}
      : { timeoutsRemaining: side.timeouts_remaining }),
    ...(side.consecutive_round_losses === undefined
      ? {}
      : { consecutiveRoundLosses: side.consecutive_round_losses }),
  };
}

function parseRoundWinReason(value: string): {
  readonly winnerSide: SourceSide;
  readonly winCondition: RoundWinCondition;
} {
  const match = /^(ct|t)_win_(elimination|bomb|defuse|time)$/i.exec(value.trim());
  if (match === null) return { winnerSide: 'unknown', winCondition: 'unknown' };
  return {
    winnerSide: match[1]!.toUpperCase() as 'CT' | 'T',
    winCondition: match[2]!.toLowerCase() as Exclude<RoundWinCondition, 'unknown'>,
  };
}

function mapRoundWins(roundWins: Record<string, string>): readonly ObservedRoundWin[] {
  const wins: ObservedRoundWin[] = [];
  for (const [rawRoundNumber, rawReason] of Object.entries(roundWins)) {
    const roundNumber = Number(rawRoundNumber);
    if (!Number.isSafeInteger(roundNumber) || roundNumber <= 0) continue;
    wins.push({
      roundNumber,
      ...parseRoundWinReason(rawReason),
    });
  }
  return wins.sort((left, right) => left.roundNumber - right.roundNumber);
}

function mapMap(map: GsiMap): ObservedMap {
  const ct = map.team_ct === undefined ? undefined : mapMapSide(map.team_ct);
  const t = map.team_t === undefined ? undefined : mapMapSide(map.team_t);
  const hasSides = ct !== undefined || t !== undefined;
  return {
    ...(map.name === undefined ? {} : { name: map.name }),
    ...(map.mode === undefined ? {} : { mode: map.mode }),
    ...(map.phase === undefined ? {} : { phase: map.phase }),
    ...(map.round === undefined ? {} : { roundNumber: map.round }),
    ...(map.round_wins === undefined ? {} : { roundWins: mapRoundWins(map.round_wins) }),
    ...(hasSides
      ? {
          sides: {
            ...(ct === undefined ? {} : { ct }),
            ...(t === undefined ? {} : { t }),
          },
        }
      : {}),
  };
}

function mapRoundBombState(state: GsiRoundBombState): RoundBombState {
  switch (state) {
    case 'planted':
    case 'exploded':
    case 'defused':
    case 'unknown':
      return state;
    case 'exploding':
    case 'dropped':
      return 'unknown';
  }
}

function mapRound(round: GsiRound): ObservedRound {
  return {
    ...(round.phase === undefined ? {} : { phase: round.phase }),
    ...(round.win_team == null ? {} : { winnerSide: round.win_team }),
    ...(round.bomb == null ? {} : { bomb: { state: mapRoundBombState(round.bomb) } }),
  };
}

function mapPhaseCountdowns(phaseCountdowns: GsiPhaseCountdowns): ObservedPhaseCountdown {
  const endsInSeconds = parseGsiDecimal(phaseCountdowns.phase_ends_in);
  return {
    ...(phaseCountdowns.phase === undefined ? {} : { phase: phaseCountdowns.phase }),
    ...(endsInSeconds === undefined ? {} : { endsInSeconds }),
  };
}

function mapPlayerState(state: NonNullable<GsiPlayer['state']>): ObservedPlayerState {
  return {
    ...(state.health === undefined ? {} : { health: state.health }),
    ...(state.armor === undefined ? {} : { armor: state.armor }),
    ...(state.helmet === undefined ? {} : { hasHelmet: state.helmet }),
    ...(state.defusekit === undefined ? {} : { hasDefuser: state.defusekit }),
    ...(state.flashed === undefined ? {} : { flashed: state.flashed }),
    ...(state.smoked === undefined ? {} : { smoked: state.smoked }),
    ...(state.burning === undefined ? {} : { burning: state.burning }),
    ...(state.money === undefined ? {} : { money: state.money }),
    ...(state.round_totaldmg === undefined ? {} : { roundTotalDamage: state.round_totaldmg }),
    ...(state.round_kills === undefined ? {} : { roundKills: state.round_kills }),
    ...(state.round_killhs === undefined ? {} : { roundKillHeadshots: state.round_killhs }),
    ...(state.equip_value === undefined ? {} : { equipValue: state.equip_value }),
    ...(state.health_c4_preview === undefined ? {} : { healthC4Preview: state.health_c4_preview }),
  };
}

function mapMatchStats(stats: NonNullable<GsiPlayer['match_stats']>): ObservedMatchStats {
  return {
    ...(stats.kills === undefined ? {} : { kills: stats.kills }),
    ...(stats.assists === undefined ? {} : { assists: stats.assists }),
    ...(stats.deaths === undefined ? {} : { deaths: stats.deaths }),
    ...(stats.mvps === undefined ? {} : { mvps: stats.mvps }),
    ...(stats.score === undefined ? {} : { score: stats.score }),
  };
}

function mapWeapons(weapons: NonNullable<GsiPlayer['weapons']>): readonly ObservedWeapon[] {
  const result: ObservedWeapon[] = [];
  for (const [sourceWeaponId, weapon] of Object.entries(weapons).sort(([left], [right]) =>
    compareSourceKeys(left, right),
  )) {
    result.push({
      sourceWeaponId,
      ...(weapon.name === undefined ? {} : { name: weapon.name }),
      ...(weapon.paintkit === undefined ? {} : { paintKit: weapon.paintkit }),
      ...(weapon.type === undefined ? {} : { type: weapon.type }),
      ...(weapon.ammo_clip === undefined ? {} : { ammoClip: weapon.ammo_clip }),
      ...(weapon.ammo_clip_max === undefined ? {} : { ammoClipMax: weapon.ammo_clip_max }),
      ...(weapon.ammo_reserve === undefined ? {} : { ammoReserve: weapon.ammo_reserve }),
      ...(weapon.state === undefined ? {} : { state: weapon.state }),
    });
  }
  return result;
}

function mapPlayer(player: GsiPlayer, sourcePlayerId: string): ObservedPlayer {
  const position = parseGsiVector(player.position);
  const forward = parseGsiVector(player.forward);
  return {
    sourcePlayerId,
    ...(player.name === undefined ? {} : { displayName: player.name }),
    ...(player.team === undefined ? {} : { side: player.team }),
    ...(player.observer_slot === undefined ? {} : { observerSlot: player.observer_slot }),
    ...(player.activity === undefined ? {} : { activity: player.activity }),
    ...(player.state === undefined ? {} : { state: mapPlayerState(player.state) }),
    ...(player.match_stats === undefined ? {} : { matchStats: mapMatchStats(player.match_stats) }),
    ...(player.weapons === undefined ? {} : { weapons: mapWeapons(player.weapons) }),
    ...(position === undefined ? {} : { position }),
    ...(forward === undefined ? {} : { forward }),
  };
}

function mapAllPlayers(allPlayers: Record<string, GsiPlayer>): readonly ObservedPlayer[] {
  const players: ObservedPlayer[] = [];
  for (const [sourcePlayerId, entry] of Object.entries(allPlayers).sort(([left], [right]) =>
    compareSourceKeys(left, right),
  )) {
    players.push(mapPlayer(entry, sourcePlayerId));
  }
  return players;
}

function mapBomb(bomb: GsiBomb): ObservedBomb {
  const position = parseGsiVector(bomb.position);
  const countdownSeconds = parseGsiDecimal(bomb.countdown);
  return {
    ...(bomb.state === undefined ? {} : { state: bomb.state }),
    ...(position === undefined ? {} : { position }),
    ...(bomb.player === undefined ? {} : { sourcePlayerId: bomb.player }),
    ...(countdownSeconds === undefined ? {} : { countdownSeconds }),
  };
}

function mapFlames(flames: Record<string, string>): readonly ObservedGrenadeFlame[] {
  const result: ObservedGrenadeFlame[] = [];
  for (const [sourceFlameId, rawPos] of Object.entries(flames).sort(([left], [right]) =>
    compareSourceKeys(left, right),
  )) {
    const position = parseGsiVector(rawPos);
    if (position !== undefined) result.push({ sourceFlameId, position });
  }
  return result;
}

function mapGrenades(grenades: Record<string, GsiGrenade>): readonly ObservedGrenade[] {
  const result: ObservedGrenade[] = [];
  for (const [sourceEntityId, grenade] of Object.entries(grenades).sort(([left], [right]) =>
    compareSourceKeys(left, right),
  )) {
    const position = parseGsiVector(grenade.position);
    const velocity = parseGsiVector(grenade.velocity);
    const lifetimeSeconds = parseGsiDecimal(grenade.lifetime);
    const effectTimeSeconds = parseGsiDecimal(grenade.effecttime);
    result.push({
      sourceEntityId,
      ...(grenade.type === undefined ? {} : { kind: grenade.type }),
      ...(grenade.owner === undefined ? {} : { ownerSourceId: grenade.owner }),
      ...(position === undefined ? {} : { position }),
      ...(velocity === undefined ? {} : { velocity }),
      ...(lifetimeSeconds === undefined ? {} : { lifetimeSeconds }),
      ...(effectTimeSeconds === undefined ? {} : { effectTimeSeconds }),
      ...(grenade.flames === undefined ? {} : { flames: mapFlames(grenade.flames) }),
    });
  }
  return result;
}

export function adaptGsiPayload(
  payload: unknown,
  receiveContext: TelemetryReceiveContext,
): GsiAdaptResult {
  const parsed = parseGsiPayload(payload);
  if (!parsed.ok) {
    return {
      ok: false,
      diagnostics: toDiagnosticBatch(parsed.diagnostics, parsed.suppressedCount),
    };
  }

  const gsi = parsed.payload;
  const extraDiagnostics: GsiDiagnostic[] = [];

  let mappedPlayer: ObservedPlayer | undefined;
  let playerCoverage = parsed.coverage.player;
  if (gsi.player !== undefined) {
    if (gsi.player.steamid === undefined || gsi.player.steamid.length === 0) {
      playerCoverage = 'degraded';
      extraDiagnostics.push({ code: 'INVALID_FIELD', severity: 'error', path: '$.player.steamid' });
    } else {
      mappedPlayer = mapPlayer(gsi.player, gsi.player.steamid);
    }
  }

  const mappedAllPlayers = gsi.allplayers === undefined ? undefined : mapAllPlayers(gsi.allplayers);
  const rawBomb = gsi.bomb === undefined ? undefined : mapBomb(gsi.bomb);

  // CS2 demo GSI can label a holstered, inventory-owned C4 as dropped.
  // Reconcile only explicit ownership in this same, fully parsed observation.
  const inventoryCarriers =
    rawBomb?.state === 'dropped' &&
    parsed.coverage.bomb !== 'degraded' &&
    parsed.coverage.allplayers !== 'degraded'
      ? mappedAllPlayers?.filter(
          (candidate) =>
            (candidate.state?.health ?? 0) > 0 &&
            candidate.weapons?.some(
              (weapon) =>
                weapon.name === 'weapon_c4' &&
                (weapon.state === 'active' || weapon.state === 'holstered'),
            ),
        )
      : undefined;
  const bombValue =
    rawBomb?.state === 'dropped' &&
    parsed.coverage.bomb !== 'degraded' &&
    parsed.coverage.allplayers !== 'degraded' &&
    inventoryCarriers?.length === 1 &&
    inventoryCarriers[0]?.sourcePlayerId === rawBomb.sourcePlayerId
      ? { ...rawBomb, state: 'carried' as const }
      : rawBomb;

  const telemetry: ObservedTelemetry = {
    ...(gsi.map === undefined ? {} : { map: mapMap(gsi.map) }),
    ...(gsi.round === undefined ? {} : { round: mapRound(gsi.round) }),
    ...(gsi.phase_countdowns === undefined
      ? {}
      : { phaseCountdowns: mapPhaseCountdowns(gsi.phase_countdowns) }),
    ...(mappedPlayer === undefined ? {} : { player: mappedPlayer }),
    ...(mappedAllPlayers === undefined ? {} : { allPlayers: mappedAllPlayers }),
    ...(bombValue === undefined ? {} : { bomb: bombValue }),
    ...(gsi.grenades === undefined ? {} : { grenades: mapGrenades(gsi.grenades) }),
  };

  const coverage: TelemetryCoverage = {
    provider: parsed.coverage.provider,
    map: parsed.coverage.map,
    round: parsed.coverage.round,
    phaseCountdowns: parsed.coverage.phase_countdowns,
    player: playerCoverage,
    allPlayers: parsed.coverage.allplayers,
    bomb: parsed.coverage.bomb,
    grenades: parsed.coverage.grenades,
  };

  const providerTimestampSeconds = gsi.provider?.timestamp;
  const source = {
    kind: 'cs2-gsi' as const,
    ...(providerTimestampSeconds === undefined ? {} : { providerTimestampSeconds }),
  };

  return {
    ok: true,
    observation: {
      receive: { ...receiveContext },
      source,
      coverage,
      telemetry,
    },
    diagnostics: toDiagnosticBatch(parsed.diagnostics, parsed.suppressedCount, extraDiagnostics),
  };
}
