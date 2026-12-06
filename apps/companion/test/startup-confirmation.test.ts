import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { registerProductStartupConfirmation } from '../src/runtime/product-runtime.js';

it('only confirms cleanup for the authenticated local Host', async () => {
  const app = Fastify();
  const confirm = vi.fn(async () => {});
  const controlToken = 'a'.repeat(64);
  registerProductStartupConfirmation(app, { controlToken }, confirm);
  const request = { method: 'POST' as const, url: '/runtime/startup-confirmed' };
  const headers = { 'x-runtime-token': controlToken };

  try {
    for (const response of [
      await app.inject(request),
      await app.inject({ ...request, headers: { 'x-runtime-token': 'b'.repeat(64) } }),
      await app.inject({ ...request, headers: { ...headers, origin: 'http://127.0.0.1:3000' } }),
      await app.inject({ ...request, headers, remoteAddress: '192.0.2.1' }),
    ]) {
      expect(response.statusCode).toBe(403);
    }
    expect(confirm).not.toHaveBeenCalled();
    const response = await app.inject({ ...request, headers, remoteAddress: '127.0.0.1' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'confirmed' });
    expect(confirm).toHaveBeenCalledOnce();
  } finally {
    await app.close();
  }
});
