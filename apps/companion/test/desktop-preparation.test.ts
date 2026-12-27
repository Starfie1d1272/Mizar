import Fastify from 'fastify';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { registerDesktopPreparationRoutes } from '../src/program-scenes/desktop-preparation.js';

it('rejects renderer requests and checks the same native session after a lost launch response', async () => {
  const routes: string[] = [];
  let id = randomUUID();
  let liveId: string | undefined;
  let captures = 0;
  let releaseObs!: () => void;
  const obsBarrier = new Promise<void>((resolve) => {
    releaseObs = resolve;
  });
  const revision = randomUUID();
  const runtimeToken = 'a'.repeat(64);
  const desktopToken = 'b'.repeat(64);
  let launched = false;
  let conflict = false;
  const cancelled = new Set<string>();
  let cameraLeaseReady = false;
  const desktop = createServer((request, response) => {
    expect(request.headers['x-mizar-native-control']).toBe(desktopToken);
    expect(request.headers.origin).toBeUndefined();
    const action = request.url?.split('/').at(-1) ?? '';
    routes.push(action);
    if (action === 'camera') {
      cameraLeaseReady = true;
      request.socket.destroy();
      return;
    }
    if (action === 'launch') {
      launched = true;
      request.socket.destroy();
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify(
        action === 'gsi-status'
          ? { detected: true, installed: true, conflict: false, readFailed: false }
          : action === 'replace-status'
            ? conflict
              ? { target: { pid: 2000, created: '1339900200408', managed: false } }
              : {}
            : {
                running: launched,
                pending: false,
                cameraLeaseReady,
                ...(launched ? { preparationId: id } : {}),
              },
      ),
    );
  });
  await new Promise<void>((resolve) => desktop.listen(0, '127.0.0.1', resolve));
  const app = Fastify();
  try {
    const address = desktop.address();
    if (!address || typeof address === 'string') throw new Error('missing test listener');
    app.get('/local/v1/obs', () => ({
      connection: 'connected',
      sceneAligned: true,
      readiness: { ready: true },
      streaming: true,
      recording: false,
    }));
    app.get('/local/v1/obs/outputs', () => ({ stream: { active: true } }));
    app.post('/operator/obs/ensure', async () => {
      await obsBarrier;
      return {};
    });
    app.get('/local/v1/observer-assist', () => ({ mapConnection: { id }, revision }));
    app.post('/operator/obs/capture-initialization', () => {
      captures++;
      return { state: 'initialized' };
    });
    const view = () => ({
      mode: liveId ? ('live' as const) : ('preparation' as const),
      sessionId: revision,
      revision,
      obsExitState: 'idle' as const,
      canEnter: true,
    });
    registerDesktopPreparationRoutes(app, {
      runtimeToken,
      desktop: { address: `127.0.0.1:${address.port}`, token: desktopToken },
      production: {
        get: view,
        change: async (body) => {
          liveId = body.preparationId ?? undefined;
          return { ok: true, value: view() };
        },
        entered: (entryId) => entryId === liveId,
        preparationValid: (value) => () => value === revision,
        isPreparationCancelled: (value) => cancelled.has(value),
        cancelPreparation: (value) => {
          cancelled.add(value);
          return { entered: liveId === value };
        },
      },
    });
    const base = { method: 'POST' as const, url: '/runtime/desktop-preparation' };
    const post = (payload: Record<string, unknown>) =>
      app.inject({ ...base, headers: { 'x-runtime-token': runtimeToken }, payload });
    const read = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/runtime/desktop-preparation/status',
          headers: { 'x-runtime-token': runtimeToken },
        })
      ).json().task;
    const start = {
      action: 'start',
      id,
      revision,
      externalPid: 2000,
      externalCreated: '1339900200407',
    };
    expect((await app.inject({ ...base, payload: start })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          ...base,
          headers: { origin: 'http://127.0.0.1:3000', 'x-runtime-token': runtimeToken },
          payload: start,
        })
      ).statusCode,
    ).toBe(403);
    expect(routes).toEqual([]);
    // No native commits if the operator already cancelled this intent.
    const cancelledId = randomUUID();
    expect((await post({ action: 'cancel', id: cancelledId })).statusCode).toBe(200);
    expect((await post({ ...start, id: cancelledId })).statusCode).toBe(409);
    expect(routes).toEqual([]);
    // Reused external PID, different creation time: do not replace it.
    conflict = true;
    expect((await post(start)).statusCode).toBe(200);
    await vi.waitFor(() => expect(routes).toContain('replace-status'));
    expect(routes).not.toContain('replace');
    expect(routes).not.toContain('launch');
    // Simulate a confirmed finish. Outstanding old completions cannot publish to the next flight.
    liveId = undefined;
    expect(await read()).toBeNull();
    conflict = false;
    id = randomUUID();
    const own = { action: 'start', id, revision };
    expect((await post(own)).statusCode).toBe(200);
    expect((await post(own)).statusCode).toBe(200);
    await vi.waitFor(() => expect(routes).toContain('camera'));
    expect(routes).toContain('present-game');
    expect(routes).toContain('observer');
    expect(captures).toBe(0);
    expect((await post({ action: 'cancel', id })).statusCode).toBe(409);
    expect((await read()).running).toBe(true);
    releaseObs();
    await vi.waitFor(async () => expect((await read()).running).toBe(false));
    expect(await read()).toMatchObject({
      id,
      entered: true,
      steps: { game: true, obs: true, camera: false },
    });
    expect((await post({ action: 'retry', id })).statusCode).toBe(200);
    await vi.waitFor(async () =>
      expect(await read()).toMatchObject({
        id,
        running: false,
        steps: { capture: true, camera: true },
      }),
    );
    expect(routes.filter((action) => action === 'launch')).toHaveLength(1);
    expect(routes.filter((action) => action === 'camera')).toHaveLength(1);
    expect(JSON.stringify(await read())).not.toContain(desktopToken);
  } finally {
    releaseObs();
    await app.close();
    desktop.closeAllConnections();
    await new Promise<void>((resolve) => desktop.close(() => resolve()));
  }
});
