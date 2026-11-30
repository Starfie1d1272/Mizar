import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { registerRuntimeHealth } from '../src/runtime/product-runtime.js';
import { cleanupLegacyAutoCaptures, createOffRecorder } from '../src/telemetry/capture-recorder.js';

it('keeps health normal when capture is off and closes without dropping frames', async () => {
  const recorder = createOffRecorder();
  const app = Fastify();
  const source = { getHealth: () => ({ state: 'idle' }) };
  registerRuntimeHealth(app, {
    currentRecorder: () => recorder,
    cstvSources: { program: source, lookahead: source } as never,
    runtimeDegraded: () => false,
    product: undefined,
  });
  expect((await app.inject('/health')).json()).toMatchObject({
    status: 'ok',
    recorder: { state: 'disabled', droppedFrames: 0, incomplete: false },
  });
  expect(recorder.tryRecord({} as never)).toBe(false);
  expect(recorder.getHealth().droppedFrames).toBe(0);
  await recorder.finalize();
  expect(recorder.getHealth().state).toBe('closed');
  await app.close();
});

it('removes legacy production captures while preserving qualification and unrelated directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mizar-captures-'));
  try {
    const names = [
      '20261130120000-abcdef01',
      '20261130120001-abcdef01.partial',
      '20261130120002-abcdef01',
      'manual',
    ];
    for (const name of names) {
      await mkdir(join(root, name));
      await writeFile(join(root, name, 'frames.jsonl'), '');
    }
    await writeFile(
      join(root, names[0]!, 'manifest.json'),
      JSON.stringify({ scenario: 'production-gsi-session' }),
    );
    await writeFile(
      join(root, names[2]!, 'manifest.json'),
      JSON.stringify({ scenario: 'production-gsi-session', provenance: {} }),
    );
    expect(await cleanupLegacyAutoCaptures(root)).toEqual({ removed: 2, failed: 0 });
    expect((await readdir(root)).sort()).toEqual([names[2], names[3]].sort());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
