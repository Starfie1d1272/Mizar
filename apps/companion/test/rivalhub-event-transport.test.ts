import { expect, it } from 'vitest';
import type { LiveSnapshotV1 } from '@mizar/protocol/output';
import { RivalHubEventTransport } from '../src/match-context/rivalhub-event-transport.js';
import type { RivalHubTransportSource } from '../src/match-context/rivalhub-event-transport.js';

function makeSnapshot(matchId = 'match-1'): LiveSnapshotV1 {
  return {
    schemaVersion: 1,
    matchId,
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
      return new Response('{}', { status: 200 });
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
    requireSourceState: () => {},
    isCurrentInstallation: () => true,
    business: (_stage, _payload, fields) => businessEvents.push(fields),
    onDiagnostic: () => {},
    originalError: () => {},
    failureExecutionKey: (p) => p.matchId,
  });

  // Other device active -> skips cleanly without throwing or logging source_missing
  await expect(transport.sendLive(makeSnapshot())).resolves.toBeUndefined();
  expect(fetchCalls).toHaveLength(0);
  expect(businessEvents).toHaveLength(0);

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
});
