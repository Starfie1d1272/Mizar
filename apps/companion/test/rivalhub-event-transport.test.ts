import { expect, it } from 'vitest';
import type { LiveSnapshotV1 } from '@mizar/protocol/output';
import { RivalHubEventTransport } from '../src/match-context/rivalhub-event-transport.js';
import type { RivalHubTransportSource } from '../src/match-context/rivalhub-event-transport.js';

function makeSnapshot(matchId = 'match-1'): LiveSnapshotV1 {
  return {
    schemaVersion: 1,
    matchId,
    map: { mapId: 'map-1', name: 'de_inferno' },
    cursor: {
      producerInstanceId: 'prod-1',
      liveSessionId: 'sess-1',
      runtimeSeq: 1,
      programSourceGeneration: 1,
      programReceiveSequence: 1,
      mapEpoch: 1,
    },
  } as unknown as LiveSnapshotV1;
}

it('skips LIVE send without error when other device occupies match, and resumes after takeover claim', async () => {
  let suppressed = true;
  let source: RivalHubTransportSource | null = null;
  const fetchCalls: string[] = [];
  const businessEvents: Record<string, unknown>[] = [];

  const transport = new RivalHubEventTransport({
    authorization: { request: async () => new Response('{}', { status: 200 }) },
    fetchImpl: (async (url) => {
      fetchCalls.push(String(url));
      return new Response('{"accepted":true}', { status: 200 });
    }) as typeof fetch,
    installation: () => ({
      baseUrl: 'https://rivalhub.example',
      credential: 'token',
      installationId: 'inst-1',
    }),
    source: () => source,
    stoppedMatchId: () => null,
    isLiveSuppressed: () => suppressed,
    monotonicNow: () => 1000,
    isCurrentInstallation: () => true,
    business: (_stage, _payload, fields) => businessEvents.push(fields),
    onDiagnostic: () => {},
    originalError: () => {},
    failureExecutionKey: (p) => p.matchId,
  });

  // Suppression is observable without starting a network request.
  await expect(transport.sendLive(makeSnapshot())).resolves.toBeUndefined();
  expect(fetchCalls).toHaveLength(0);
  expect(businessEvents).toMatchObject([
    {
      reason: 'another_producer_active',
      liveOutcome: 'suppressed',
      liveCounters: { attempted: 0, suppressed: 1 },
    },
  ]);

  // Takeover claim succeeded -> resumes LIVE delivery immediately
  suppressed = false;
  source = {
    installationId: 'inst-1',
    baseUrl: 'https://rivalhub.example',
    competitionId: 'comp-1',
    matchId: 'match-1',
    producerInstanceId: 'prod-1',
    liveSessionId: 'sess-1',
    authorityRevision: 1,
  };
  await expect(transport.sendLive(makeSnapshot())).resolves.toBeUndefined();
  expect(fetchCalls).toEqual(['https://rivalhub.example/api/mizar/live']);
  expect(businessEvents.at(-1)).toMatchObject({
    reason: 'receiver_accepted',
    liveOutcome: 'accepted',
    recovered: true,
    liveCounters: { attempted: 1, accepted: 1, suppressed: 1, recovered: 1 },
  });
});
