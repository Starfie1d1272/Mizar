import { expect, it } from 'vitest';
import { adaptGsiPayload, MAX_DIAGNOSTICS_PER_FRAME } from '../src/index.js';

const receive = {
  sequence: 1,
  receivedAt: '2026-11-30T00:00:00.000Z',
  receivedMonotonicMs: 1000,
};

it('reports root error path as $ without trailing dot', () => {
  const result = adaptGsiPayload(null, receive);
  expect(result.ok).toBe(false);
  expect(result.diagnostics).toEqual({
    entries: [{ code: 'INVALID_ROOT', severity: 'fatal', path: '$' }],
    suppressedCount: 0,
  });
});

it('accumulates exact suppressedCount when diagnostics exceed MAX_DIAGNOSTICS_PER_FRAME', () => {
  const allplayers: Record<string, unknown> = {};
  for (let i = 0; i < 70; i += 1) {
    allplayers[`p${i}`] = { state: { health: 'bad' } };
  }

  const withoutExtra = adaptGsiPayload({ allplayers }, receive);
  expect(withoutExtra.ok).toBe(true);
  expect(withoutExtra.diagnostics.entries).toHaveLength(MAX_DIAGNOSTICS_PER_FRAME);
  expect(withoutExtra.diagnostics.suppressedCount).toBe(6);

  // Missing $.player.steamid adds 1 adapter-level diagnostic on top of 64 upstream entries.
  const withExtra = adaptGsiPayload({ player: { name: 'NoSteamId' }, allplayers }, receive);
  expect(withExtra.ok).toBe(true);
  if (!withExtra.ok) return;
  expect(withExtra.observation.coverage.player).toBe('degraded');
  expect(withExtra.observation.telemetry.player).toBeUndefined();
  expect(withExtra.diagnostics.entries).toHaveLength(MAX_DIAGNOSTICS_PER_FRAME);
  expect(withExtra.diagnostics.suppressedCount).toBe(7);
});
