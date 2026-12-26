import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { registerStaticHost } from '../src/local-web/static-host.js';

it('serves declared pages and static prefixes while unknown APIs keep native 404 responses', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-static-'));
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'index.html'), '<html>Mizar</html>');
  await mkdir(join(root, 'assets'));
  await writeFile(join(root, 'assets', 'entry.js'), 'export {};');
  await mkdir(join(root, 'brand'));
  await writeFile(join(root, 'brand', 'logo.svg'), '<svg/>');
  registerStaticHost(app, { webRoot: root });
  app.get('/local/v1/example', async () => ({ ok: true }));
  for (const path of ['/', '/workspace', '/program', '/program/stats', '/operator/hud']) {
    const result = await app.inject(path);
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toBe('<html>Mizar</html>');
  }
  expect((await app.inject('/assets/entry.js')).headers['cache-control']).toContain('immutable');
  expect((await app.inject('/brand/logo.svg')).statusCode).toBe(200);
  expect((await app.inject('/local/v1/example')).json()).toEqual({ ok: true });
  for (const path of ['/local/v1/missing', '/operator/missing', '/unknown']) {
    const result = await app.inject({ url: path, headers: { accept: 'text/html' } });
    expect(result.statusCode).toBe(404);
    expect(result.headers['content-type']).toContain('application/json');
  }
});

it('keeps resource range streaming inside its explicit public prefix', async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-resource-static-'));
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(root, 'index.html'), '<html/>');
  const file = join(root, 'clip.mp4');
  await writeFile(file, 'abcdef');
  registerStaticHost(app, {
    webRoot: root,
    readResource: async (path, range) => {
      expect(path).toBe('fixture-media/clip.mp4');
      expect(range).toBe('bytes=1-3');
      return {
        stream: createReadStream(file, { start: 1, end: 3 }),
        contentLength: 3,
        contentType: 'video/mp4',
        partial: true,
        start: 1,
        end: 3,
        totalBytes: 6,
      };
    },
  });
  const result = await app.inject({
    url: '/fixture-media/clip.mp4',
    headers: { range: 'bytes=1-3' },
  });
  expect(result.statusCode).toBe(206);
  expect(result.body).toBe('bcd');
  expect(result.headers['content-range']).toBe('bytes 1-3/6');
  expect(result.headers['cache-control']).toBe('no-store');
});
