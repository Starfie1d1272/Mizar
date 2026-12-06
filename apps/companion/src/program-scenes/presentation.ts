import {
  deriveScheduleNeighborhood,
  type MatchContext,
  type MatchDocumentV1,
  type ScheduleWindow,
  type ScheduleMatchContext,
} from '@mizar/core/match-context';
import {
  completedSeriesMapForProgram,
  matchPlayerDisplayName,
  seriesWinnerSide,
  type ProgramProjection,
} from '@mizar/core/projection';
import {
  programPresentationSchema,
  type MapSummary,
  type ProgramPresentation,
} from '@mizar/protocol/program-scenes';

export const completedMapResult = completedSeriesMapForProgram;

/** Completed presentation facts survive telemetry loss, not a different match or execution. */
export function hasFrozenMapResult(
  p: ProgramProjection,
  presentation?: ProgramPresentation,
): boolean {
  const series = p.series;
  const frozen = presentation?.series;
  if (
    !p.match ||
    !series ||
    !frozen ||
    p.status.context !== 'fresh' ||
    p.status.identity === 'mismatch' ||
    series.bindingState !== 'bound' ||
    presentation?.match?.matchId !== p.match.matchId ||
    frozen.entrants.a.entryId !== series.entrants.a.entryId ||
    frozen.entrants.b.entryId !== series.entrants.b.entryId
  )
    return false;
  const map = completedMapResult(p);
  if (!map?.finalScore) return false;
  return presentation.completed.some(
    (item) =>
      item.mapOrder === map.mapOrder &&
      item.mapName === map.mapName &&
      item.score.a === map.finalScore!.a &&
      item.score.b === map.finalScore!.b &&
      item.cursor.producerInstanceId === p.cursor.producerInstanceId &&
      item.cursor.liveSessionId === p.cursor.liveSessionId &&
      item.cursor.mapEpoch === p.cursor.mapEpoch,
  );
}

export function settledRegulationBreak(
  p: ProgramProjection,
): NonNullable<MapSummary['boundary']> | null {
  const { ct, t } = p.map.score;
  const round = p.map.roundNumber;
  if (ct === null || t === null || p.round?.phase === 'live' || p.clock?.phase === 'live')
    return null;
  const boundary = ct + t === 12 ? 'halftime' : ct === 12 && t === 12 ? 'overtime_break' : null;
  if (boundary === null) return null;
  const settled = boundary === 'halftime' ? 12 : 24;
  if (round !== null && round !== settled && round !== settled - 1) return null;
  const history = p.series?.roundHistory;
  const hasSettled = (rounds: NonNullable<typeof history>['rounds'] | undefined) =>
    rounds?.some((item) => item.roundNumber === settled) &&
    !rounds.some((item) => item.roundNumber > settled);
  return hasSettled(p.map.roundHistory?.rounds) ||
    (history?.mapOrder === p.series?.currentMapOrder && hasSettled(history?.rounds))
    ? boundary
    : null;
}

function sideForEntry(p: ProgramProjection, entryId: string) {
  return p.teams.ct.mode === 'canonical' && p.teams.ct.entryId === entryId
    ? 'CT'
    : p.teams.t.mode === 'canonical' && p.teams.t.entryId === entryId
      ? 'T'
      : null;
}

export function summarizeMap(
  p: ProgramProjection,
  mapOrder: number,
  finalScore?: MapSummary['score'],
  lineupMismatchContext?: MatchContext,
): MapSummary | null {
  if (!p.match || !p.series) return null;
  const players = (entryId: string) => {
    const side = sideForEntry(p, entryId);
    return side === null
      ? []
      : p.players
          .filter((player) => player.side === side && player.lineupEvidence === 'current')
          .slice(0, 5)
          .map((player) => ({
            id: player.sourcePlayerId,
            name:
              lineupMismatchContext && player.canonicalPlayerId !== null
                ? (matchPlayerDisplayName(lineupMismatchContext, player.sourcePlayerId) ??
                  player.displayName)
                : player.displayName,
            avatarUrl:
              lineupMismatchContext && player.canonicalPlayerId === null ? null : player.avatarUrl,
            ...(lineupMismatchContext && player.canonicalPlayerId === null
              ? { identityPending: true as const }
              : {}),
            kills: player.matchStats?.kills ?? null,
            assists: player.matchStats?.assists ?? null,
            deaths: player.matchStats?.deaths ?? null,
            statistics: structuredClone(player.statistics),
          }));
  };
  const score = (entryId: string) =>
    sideForEntry(p, entryId) === 'CT'
      ? p.map.score.ct
      : sideForEntry(p, entryId) === 'T'
        ? p.map.score.t
        : null;
  return {
    matchId: p.match.matchId,
    mapOrder,
    mapName: p.map.name ?? '',
    cursor: { ...p.cursor },
    score: finalScore ?? {
      a: score(p.series.entrants.a.entryId),
      b: score(p.series.entrants.b.entryId),
    },
    players: { a: players(p.series.entrants.a.entryId), b: players(p.series.entrants.b.entryId) },
  };
}

/** Scores freeze at map-ended; terminal KAD may settle within that exact execution. */
export class ProgramPresentationStore {
  private key: string | null = null;
  // Keep only identities, including retained ones, to prove later missing entries.
  private readonly finalLineups = new Map<number, { a: string[]; b: string[] }>();
  private value: ProgramPresentation = this.empty();

  private empty(): ProgramPresentation {
    return {
      schemaVersion: 'mizar.program-presentation.v2',
      packageId: 'builtin:mizar-default',
      match: null,
      series: null,
      seriesWinner: null,
      halftime: null,
      completed: [],
      eventLogoUrl: null,
      scheduledAt: null,
      previous: null,
      next: null,
    };
  }
  update(
    p: ProgramProjection,
    _contextRevision: string,
    lineupMismatchContext?: MatchContext,
  ): void {
    void _contextRevision; // Ordinary metadata refreshes do not discard frozen map summaries.
    const key =
      p.match && p.series
        ? JSON.stringify([
            p.cursor.producerInstanceId,
            p.cursor.liveSessionId,
            p.match.matchId,
            p.series.format,
            p.series.entrants.a.entryId,
            p.series.entrants.b.entryId,
          ])
        : null;
    if (key !== this.key) {
      this.key = key;
      this.value = this.empty();
      this.finalLineups.clear();
    }
    const priorBreak = this.value.halftime;
    if (
      priorBreak &&
      (priorBreak.cursor.mapEpoch !== p.cursor.mapEpoch ||
        priorBreak.cursor.liveSessionId !== p.cursor.liveSessionId ||
        priorBreak.cursor.producerInstanceId !== p.cursor.producerInstanceId)
    )
      this.value.halftime = null;
    if (!p.match || !p.series) return;
    const series = p.series;
    const currentMap = series.maps.find((map) => map.mapOrder === series.currentMapOrder);
    const coreBreak =
      p.regulationBreaks?.overtime_break ?? p.regulationBreaks?.halftime ?? undefined;
    const coreBreakReady =
      series.bindingState === 'bound' &&
      currentMap?.status === 'current' &&
      currentMap.mapName === p.map.name &&
      coreBreak !== undefined &&
      coreBreak.mapEpoch === p.cursor.mapEpoch;
    if ((p.status.context !== 'fresh' || p.status.identity === 'mismatch') && !coreBreakReady)
      return;
    this.value.match = structuredClone(p.match);
    this.value.series = programPresentationSchema.shape.series.parse(series);
    this.value.seriesWinner = seriesWinnerSide(series);
    if (coreBreakReady && coreBreak) {
      const entryA = series.entrants.a.entryId;
      const entryB = series.entrants.b.entryId;
      // Only the players frozen in the Core break can prove the historical side.
      const historicalSide = (entryId: string): 'CT' | 'T' | 'missing' | 'conflict' => {
        const sides = new Set(
          coreBreak.players
            .filter((player) => player.entryId === entryId)
            .map((player) => player.side),
        );
        if (sides.size === 0) return 'missing';
        if (sides.size > 1) return 'conflict';
        return [...sides][0]!;
      };
      const historicalA = historicalSide(entryA);
      const historicalB = historicalSide(entryB);
      let sideA: 'CT' | 'T' | null = null;
      let sideB: 'CT' | 'T' | null = null;
      if (historicalA !== 'conflict' && historicalB !== 'conflict' && historicalA !== historicalB) {
        if (historicalA === 'missing' && historicalB !== 'missing') {
          sideA = historicalB === 'CT' ? 'T' : 'CT';
          sideB = historicalB;
        } else if (historicalB === 'missing' && historicalA !== 'missing') {
          sideA = historicalA;
          sideB = historicalA === 'CT' ? 'T' : 'CT';
        } else if (historicalA !== 'missing' && historicalB !== 'missing') {
          sideA = historicalA;
          sideB = historicalB;
        }
      }
      const includeObserved =
        lineupMismatchContext !== undefined &&
        historicalA === sideA &&
        historicalB === sideB &&
        sideA !== null &&
        sideB !== null &&
        coreBreak.players.filter((player) => player.side === sideA).length === 5 &&
        coreBreak.players.filter((player) => player.side === sideB).length === 5;
      const playersFor = (entryId: string, side: 'CT' | 'T' | null) =>
        coreBreak.players
          .filter(
            (player) =>
              player.entryId === entryId ||
              (includeObserved && player.entryId === null && player.side === side),
          )
          .slice(0, 5)
          .map((player) => ({
            id: player.sourcePlayerId,
            name:
              includeObserved && player.entryId !== null
                ? (matchPlayerDisplayName(lineupMismatchContext, player.sourcePlayerId) ??
                  player.displayName)
                : player.displayName,
            avatarUrl: player.avatarUrl,
            ...(player.entryId === null ? { identityPending: true as const } : {}),
            kills: player.kills,
            assists: player.assists,
            deaths: player.deaths,
            statistics: structuredClone(player.statistics),
          }));
      const players = { a: playersFor(entryA, sideA), b: playersFor(entryB, sideB) };
      // Keep a proven ten-player break when subsequent frames lose lineup evidence.
      const previous = this.value.halftime;
      if (
        previous?.boundary !== coreBreak.boundary ||
        ![...previous.players.a, ...previous.players.b].some((player) => player.identityPending) ||
        (players.a.length === 5 && players.b.length === 5)
      )
        this.value.halftime = {
          matchId: p.match.matchId,
          mapOrder: currentMap.mapOrder,
          mapName: p.map.name ?? '',
          cursor: { ...p.cursor },
          boundary: coreBreak.boundary,
          score: {
            a: sideA === 'CT' ? coreBreak.score.ct : sideA === 'T' ? coreBreak.score.t : null,
            b: sideB === 'CT' ? coreBreak.score.ct : sideB === 'T' ? coreBreak.score.t : null,
          },
          players,
        };
    }
    if (p.status.telemetry !== 'fresh' || series.bindingState !== 'bound') return;
    if (
      lineupMismatchContext &&
      currentMap?.status === 'completed' &&
      currentMap.finalScore === null &&
      p.map.phase === 'gameover'
    ) {
      const observed = summarizeMap(
        p,
        currentMap.mapOrder,
        { a: null, b: null },
        lineupMismatchContext,
      );
      if (observed) this.value.intermap = observed;
      return;
    }
    const completed = completedMapResult(p);
    if (!completed?.finalScore) return;
    const snapshot = summarizeMap(p, completed.mapOrder, completed.finalScore);
    if (!snapshot) return;
    const prior = this.value.completed.find((item) => item.mapOrder === completed.mapOrder);
    if (!prior) {
      const ids = (side: 'a' | 'b') => {
        const team = sideForEntry(p, p.series!.entrants[side].entryId);
        return team === null
          ? []
          : p.players
              .filter((player) => player.side === team)
              .map((player) => player.sourcePlayerId);
      };
      const lineup = { a: ids('a'), b: ids('b') };
      if (
        lineup.a.length === 5 &&
        lineup.b.length === 5 &&
        new Set([...lineup.a, ...lineup.b]).size === 10
      )
        this.finalLineups.set(completed.mapOrder, lineup);
      this.value.completed = [...this.value.completed, snapshot].slice(-5);
      return;
    }
    const before = prior.cursor;
    const after = snapshot.cursor;
    if (
      before.producerInstanceId !== after.producerInstanceId ||
      before.liveSessionId !== after.liveSessionId ||
      before.mapEpoch !== after.mapEpoch ||
      before.programSourceGeneration !== after.programSourceGeneration ||
      before.programReceiveSequence === null ||
      after.programReceiveSequence === null ||
      after.programReceiveSequence < before.programReceiveSequence ||
      after.runtimeSeq <= before.runtimeSeq ||
      prior.mapName !== snapshot.mapName ||
      prior.score.a !== snapshot.score.a ||
      prior.score.b !== snapshot.score.b
    )
      return;
    const nextIds = [...snapshot.players.a, ...snapshot.players.b].map((player) => player.id);
    if (new Set(nextIds).size !== nextIds.length) return;
    const lineup = this.finalLineups.get(completed.mapOrder);
    for (const side of ['a', 'b'] as const) {
      const oldPlayers = prior.players[side];
      const newPlayers = snapshot.players[side];
      if (
        newPlayers.length > 5 ||
        oldPlayers.some((player) => !newPlayers.some((item) => item.id === player.id)) ||
        newPlayers.some(
          (player) =>
            !oldPlayers.some((item) => item.id === player.id) &&
            !lineup?.[side].includes(player.id),
        )
      )
        return;
    }
    // Preserve complete metric groups if a later frame loses evidence. Each
    // selected group is an already-computed Core result, including its basis.
    const players = (side: 'a' | 'b') =>
      [
        ...prior.players[side],
        ...snapshot.players[side].filter(
          (player) => !prior.players[side].some((item) => item.id === player.id),
        ),
      ].map((player) => {
        const latest = snapshot.players[side].find((item) => item.id === player.id)!;
        if (!prior.players[side].some((item) => item.id === player.id)) return latest;
        const preserve = <T extends Record<string, { value: number | null }>>(old: T, next: T) =>
          Object.keys(old).some((key) => old[key]!.value !== null && next[key]!.value === null)
            ? old
            : next;
        const scoreboard = preserve(player.statistics.scoreboard, latest.statistics.scoreboard);
        return {
          ...player,
          kills: scoreboard.kills.value,
          assists: scoreboard.assists.value,
          deaths: scoreboard.deaths.value,
          statistics: {
            scoreboard,
            completed: preserve(player.statistics.completed, latest.statistics.completed),
            includingCurrentRound: preserve(
              player.statistics.includingCurrentRound,
              latest.statistics.includingCurrentRound,
            ),
            currentRound: preserve(player.statistics.currentRound, latest.statistics.currentRound),
          },
        };
      });
    const nextPlayers = { a: players('a'), b: players('b') };
    if (JSON.stringify(nextPlayers) === JSON.stringify(prior.players)) return;
    this.value.completed = this.value.completed.map((item) =>
      item === prior ? { ...prior, cursor: after, players: nextPlayers } : item,
    );
  }
  getBreakStatistics(): MapSummary | null {
    return this.value.halftime;
  }

  get(document?: MatchDocumentV1 | null, schedule?: ScheduleWindow | null): ProgramPresentation {
    const value = programPresentationSchema.parse(this.value);
    if (!document || document.matchId !== value.match?.matchId) return value;
    value.eventLogoUrl = document.competition?.logoUrl ?? null;
    value.scheduledAt = document.scheduledAt;
    const neighborhood = deriveScheduleNeighborhood(
      schedule &&
        document.competition &&
        schedule.competition.competitionId === document.competition.competitionId
        ? schedule
        : null,
      document.matchId,
    );
    const card = (match: ScheduleMatchContext | null): ProgramPresentation['next'] =>
      match
        ? {
            matchId: match.matchId,
            a: match.entrants.a.name,
            b: match.entrants.b.name,
            scheduledAt: match.scheduledAt,
            stage: match.stage,
            format: match.format,
            score:
              match.scoreA !== null && match.scoreB !== null
                ? `${match.scoreA} : ${match.scoreB}`
                : null,
          }
        : null;
    value.previous = card(neighborhood.previous);
    value.next = card(neighborhood.next);
    this.value.eventLogoUrl = value.eventLogoUrl;
    this.value.scheduledAt = value.scheduledAt;
    this.value.previous = value.previous;
    this.value.next = value.next;
    return value;
  }
}
