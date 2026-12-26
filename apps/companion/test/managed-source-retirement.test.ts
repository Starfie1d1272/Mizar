import assert from 'node:assert/strict';
import { test } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify, {
  type FastifyInstance,
  type InjectOptions,
  type LightMyRequestResponse,
} from 'fastify';
import { registerLocalMatchExitRoutes } from '../src/local-tournament/local-match-exit.js';
import { registerManagedSourceRoutes } from '../src/telemetry/managed-source.js';

const TOKEN = 'a'.repeat(64);

async function setup(t: { onTestFinished: (fn: () => Promise<void>) => void }) {
  const app = Fastify();
  let generation = 0;
  let sequence: number | undefined;
  let productionSession = 'session-1';
  let binding: {
    context: {
      matchId: string;
      format: 'bo3';
      maps: never[];
      competition: { competitionId: string };
      entrants: { a: { entryId: string }; b: { entryId: string } };
    };
  } | null = null;
  const runtime = {
    getCurrentState: () => ({
      programSource: {
        generation,
        ...(sequence === undefined
          ? {}
          : {
              lastAccepted: {
                sequence,
                generation,
                receivedMonotonicMs: sequence,
              },
            }),
      },
      map: { epoch: 0 },
    }),
    advanceProgramSourceGeneration: () => {
      generation++;
    },
    resetMapExecution: () => {},
  };
  const controller = {
    getActiveBinding: () =>
      binding && { ...binding, origin: 'local', localAuthoringMode: 'standalone' },
    getActiveRevision: () => 'match-revision',
  };
  const exit = registerLocalMatchExitRoutes(app, {
    controlToken: TOKEN,
    loopback: true,
    controller: controller as never,
    runtime: { getSnapshot: () => ({ current: runtime.getCurrentState() }) } as never,
    eligibleSession: () => true,
    isPreparation: () => true,
    productionSession: () => productionSession,
  });
  const managed = registerManagedSourceRoutes(app, {
    controlToken: TOKEN,
    loopback: true,
    controller: controller as never,
    runtime: runtime as never,
    productionSession: () => productionSession,
    preparationEntered: (id) => id === 'current-preparation',
    preparationCancelled: (id) => id === 'cancelled-preparation',
    onRuntimeCommit: () => {},
    onSessionBound: exit.requireHostConfirmation,
    onSessionDetached: exit.sourceDetached,
  });
  t.onTestFinished(() => app.close());
  return {
    app,
    managed,
    exit,
    getGeneration: () => generation,
    receive: (value: number) => {
      sequence = value;
    },
    setSession: (value: string) => {
      productionSession = value;
    },
    setMatch: (matchId: string | null) => {
      binding = matchId
        ? {
            context: {
              matchId,
              format: 'bo3',
              maps: [],
              competition: { competitionId: 'comp-1' },
              entrants: { a: { entryId: 'team-a' }, b: { entryId: 'team-b' } },
            },
          }
        : null;
    },
  };
}

async function post(
  app: FastifyInstance,
  payload: Record<string, unknown>,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/operator/runtime/managed-source',
    headers: { 'x-runtime-token': TOKEN },
    payload: payload as NonNullable<InjectOptions['payload']>,
  }) as unknown as Promise<LightMyRequestResponse>;
}

function exitPost(app: FastifyInstance, payload: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/operator/runtime/local-match-exit',
    headers: { 'x-runtime-token': TOKEN },
    payload,
  });
}

test('stop proof preserves final managed GSI qualification without allowing late input or match changes', async (t) => {
  const { app, setMatch, setSession, exit, managed, receive, getGeneration } = await setup(t);
  setMatch('match-1');
  const intent = {
    action: 'session',
    sourceId: randomUUID(),
    managedSessionIdentity: { pid: 100, created: '1', executable: 'cs2.exe' },
  };
  const detach = { action: 'forget-session', sourceId: intent.sourceId };
  assert.equal((await post(app, intent)).statusCode, 200);
  receive(1);
  const q1 = (await exitPost(app, { action: 'prepare' })).json().qualification;
  receive(2); // final gameover frame arrives while verified native exit is in progress
  const generation = getGeneration();
  assert.equal((await post(app, detach)).statusCode, 200);
  assert.equal((await post(app, detach)).statusCode, 200);
  assert.equal(getGeneration(), generation + 1);
  assert.equal(managed.classify(intent.sourceId), 'drop');
  assert.equal((await exitPost(app, { action: 'settle', qualification: q1 })).statusCode, 200);
  assert.equal((await exitPost(app, { action: 'confirm', qualification: q1 })).statusCode, 200);
  assert.equal(exit.canReleaseLocalSelection(), true);
  receive(3); // untagged external ingress revokes the exact final witness
  assert.equal(exit.canReleaseLocalSelection(), false);

  const next = {
    ...intent,
    sourceId: randomUUID(),
    managedSessionIdentity: { pid: 101, created: '2', executable: 'cs2.exe' },
  };
  assert.equal((await post(app, next)).statusCode, 200);
  // A delayed old cleanup may never detach the new process.
  assert.equal((await post(app, detach)).statusCode, 409);
  assert.equal(managed.classify(next.sourceId), 'managed');
  const q2 = (await exitPost(app, { action: 'prepare' })).json().qualification;
  assert.equal(
    (await post(app, { action: 'forget-session', sourceId: next.sourceId })).statusCode,
    200,
  );
  receive(4); // late untagged frame even before settle: fail closed
  assert.equal((await exitPost(app, { action: 'settle', qualification: q2 })).statusCode, 409);
  const q3 = (await exitPost(app, { action: 'prepare' })).json().qualification;
  setSession('session-2');
  assert.equal((await exitPost(app, { action: 'settle', qualification: q3 })).statusCode, 409);
  assert.equal(exit.canReleaseLocalSelection(), false);
});

test('a stable verified native source never accepts late preparation or process identities', async (t) => {
  const { app, setSession, managed } = await setup(t);
  const sourceId = randomUUID();
  const intent = {
    action: 'session',
    sourceId,
    preparationId: 'current-preparation',
    managedSessionIdentity: {
      pid: 7001,
      created: '1339900200407',
      executable: 'C:/Steam/CS2/game/bin/win64/cs2.exe',
    },
  };
  const denied = await app.inject({
    method: 'POST',
    url: '/operator/runtime/managed-source',
    headers: { 'x-runtime-token': TOKEN, origin: 'http://127.0.0.1:3000' },
    payload: intent,
  });
  assert.equal(denied.statusCode, 403);
  assert.equal(
    (await post(app, { ...intent, preparationId: 'cancelled-preparation' })).statusCode,
    409,
  );
  assert.equal(managed.classify(sourceId), 'drop');
  assert.equal((await post(app, intent)).statusCode, 200);
  assert.equal((await post(app, intent)).statusCode, 200);
  assert.equal(managed.classify(sourceId), 'managed');
  assert.equal(managed.classify(undefined), 'drop');
  assert.equal(
    (
      await post(app, {
        ...intent,
        managedSessionIdentity: {
          ...intent.managedSessionIdentity,
          created: '1339900200408',
        },
        rebind: true,
      })
    ).statusCode,
    409,
  );
  setSession('after-exit');
  assert.equal(managed.classify(sourceId), 'drop');
  assert.equal((await post(app, intent)).statusCode, 409);
  assert.equal((await post(app, { ...intent, rebind: true })).statusCode, 200);
  assert.equal(managed.classify(sourceId), 'managed');
  assert.equal(
    (await post(app, { action: 'forget-session', sourceId: randomUUID() })).statusCode,
    409,
  );
  assert.equal((await post(app, { action: 'forget-session', sourceId })).statusCode, 200);
  assert.equal(managed.classify(sourceId), 'drop');
  assert.equal((await post(app, { action: 'forget-session', sourceId })).statusCode, 200);
  assert.equal((await post(app, { action: 'forget-session', sourceId })).statusCode, 200);
  assert.equal((await post(app, intent)).statusCode, 409);
});
