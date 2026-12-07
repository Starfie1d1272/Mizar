import { expect, it, vi } from 'vitest';
import type { LiveSnapshotV1 } from '@mizar/protocol/output';
import { RivalHubEventTransport } from '../src/match-context/rivalhub-event-transport.js';
import type { RivalHubTransportSource } from '../src/match-context/rivalhub-event-transport.js';
import { createLatestWinsConsumer } from '../src/runtime/latest-wins.js';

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

it('sends only the latest RivalHub LIVE snapshot at 4 Hz with one in-flight request', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const source: RivalHubTransportSource = {
    installationId: 'inst-1',
    baseUrl: 'https://rivalhub.example',
    competitionId: 'comp-1',
    matchId: 'match-1',
    producerInstanceId: 'prod-1',
    liveSessionId: 'sess-1',
    authorityRevision: 1,
  };
  const posted: { time: number; snapshot: LiveSnapshotV1 }[] = [];
  let inFlight = 0;
  const transport = new RivalHubEventTransport({
    authorization: { request: async () => Response.json({}) },
    fetchImpl: async (_url, init) => {
      expect(++inFlight).toBe(1);
      posted.push({ time: Date.now(), snapshot: JSON.parse(String(init?.body)) });
      // Force one response to take longer than the pacing interval.
      if (posted.length === 3) await new Promise((resolve) => setTimeout(resolve, 300));
      inFlight--;
      return Response.json({ accepted: true });
    },
    installation: () => ({
      baseUrl: source.baseUrl,
      credential: 'token',
      installationId: source.installationId,
    }),
    source: () => source,
    stoppedMatchId: () => null,
    isLiveSuppressed: () => false,
    monotonicNow: Date.now,
    isCurrentInstallation: () => true,
    business: () => {},
    onDiagnostic: () => {},
    originalError: () => {},
    failureExecutionKey: (p) => p.matchId,
  });
  const live = createLatestWinsConsumer<LiveSnapshotV1>({
    id: 'rivalhub-live',
    getSendDelayMs: () => transport.liveSendDelayMs(),
    send: (snapshot) => transport.sendLive(snapshot),
  });
  const initial = makeSnapshot();
  for (let i = 0; i <= 28; i++) {
    const changed = i >= 18;
    live.offer({
      ...initial,
      cursor: { ...initial.cursor, runtimeSeq: i, mapEpoch: changed ? 2 : 1 },
      map: { ...initial.map, mapId: changed ? 'map-2' : 'map-1', scoreCT: changed ? 1 : 0 },
      roundPhase: changed ? 'freezetime' : 'live',
    });
    await vi.advanceTimersByTimeAsync(40);
  }
  expect(posted.map(({ time }) => time)).toEqual([0, 250, 500, 800, 1050]);
  expect(posted[3]?.snapshot).toMatchObject({
    cursor: { runtimeSeq: 19, mapEpoch: 2 },
    map: { mapId: 'map-2', scoreCT: 1 },
    roundPhase: 'freezetime',
  });
  expect(live.getHealth()).toMatchObject({ offered: 29, sent: 5, failed: 0 });

  // Pending pacing work can be invalidated before any stale snapshot reaches HTTP.
  live.discardPending();
  await vi.advanceTimersByTimeAsync(250);
  expect(posted).toHaveLength(5);
  await live.close();
});
