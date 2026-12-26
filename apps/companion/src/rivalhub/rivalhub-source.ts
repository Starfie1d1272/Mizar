import type { LiveSnapshotV1 } from '@mizar/protocol/output';

export interface SourceScope {
  baseUrl: string;
  competitionId: string;
  installationId: string;
  matchId: string;
  producerInstanceId: string;
  liveSessionId: string;
}

export interface ExactSource extends SourceScope {
  authorityRevision: number;
}

export function executionKey(cursor: LiveSnapshotV1['cursor']): string {
  return JSON.stringify([
    cursor.producerInstanceId,
    cursor.liveSessionId,
    cursor.programSourceGeneration,
    cursor.mapEpoch,
  ]);
}
