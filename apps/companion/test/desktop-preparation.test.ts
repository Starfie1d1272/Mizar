import Fastify from 'fastify';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { registerDesktopPreparationRoutes } from '../src/program-scenes/desktop-preparation.js';

it('rejects renderer requests and checks the same native session after a lost launch response', async () => {
  const routes: string[] = [];
  const id = randomUUID();
  const revision = randomUUID();
  const runtimeToken = 'a'.repeat(64);
  const desktopToken = 'b'.repeat(64);
  let launched = false;
  let conflict = false;
  let cancelled = false;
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
    registerDesktopPreparationRoutes(app, {
      runtimeToken,
      desktop: { address: `127.0.0.1:${address.port}`, token: desktopToken },
      production: {
        entered: (entryId) => entryId === id,
        preparationValid: (value) => () => value === revision,
        isPreparationCancelled: () => cancelled,
      },
    });
    const launch = {
      method: 'POST' as const,
      url: '/runtime/desktop-preparation',
      payload: { id, revision, stage: 'game' },
    };
    expect((await app.inject(launch)).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          ...launch,
          headers: { origin: 'http://127.0.0.1:3000', 'x-runtime-token': runtimeToken },
        })
      ).statusCode,
    ).toBe(403);
    expect(routes).toEqual([]);
    const request = { ...launch, headers: { 'x-runtime-token': runtimeToken } };
    conflict = true;
    const protectedGame = await app.inject({
      ...request,
      payload: { ...launch.payload, externalPid: 2000, externalCreated: '1339900200407' },
    });
    expect(protectedGame.json().message).toContain('所选游戏实例已变化');
    expect(routes).toEqual(['game-status', 'game', 'replace-status']);
    routes.length = 0;
    cancelled = true;
    const denied = await app.inject(request);
    expect(denied.json().message).toContain('本次准备已取消');
    expect(routes).toEqual([]);
    cancelled = false;
    conflict = false;
    const accepted = await app.inject(request);
    expect(accepted.json()).toMatchObject({ gsi: true, game: true });
    expect(routes.slice(-2)).toEqual(['launch', 'game-status']);
    expect(routes.filter((action) => action === 'launch')).toHaveLength(1);
    expect(accepted.body).not.toContain(desktopToken);
    const camera = { ...request, payload: { ...launch.payload, stage: 'camera' } };
    expect((await app.inject(camera)).json()).toMatchObject({
      camera: false,
      cameraUncertain: true,
    });
    expect(
      (
        await app.inject({
          ...camera,
          payload: { ...camera.payload, cameraUncertain: true },
        })
      ).json(),
    ).toMatchObject({ camera: true, cameraUncertain: false });
    expect(routes.filter((action) => action === 'camera')).toHaveLength(1);
  } finally {
    await app.close();
    desktop.closeAllConnections();
    await new Promise<void>((resolve) => desktop.close(() => resolve()));
  }
});
