import { expect, it } from 'vitest';
import { adaptGsiPayload } from '../src/index.js';

const receive = {
  sequence: 1,
  receivedAt: '2026-11-29T00:00:00.000Z',
  receivedMonotonicMs: 1000,
};

function makePayload(stateOverrides: Record<string, unknown>) {
  return {
    provider: {
      name: 'Counter-Strike Global Offensive',
      appid: 730,
      version: 1,
      steamid: '1',
      timestamp: 1,
    },
    allplayers: {
      '76561198000000001': {
        name: 'Player1',
        team: 'CT',
        state: {
          health: 100,
          armor: 100,
          ...stateOverrides,
        },
      },
    },
  };
}

it('parses health_c4_preview including 0 lethal value', () => {
  const normal = adaptGsiPayload(makePayload({ health_c4_preview: 37 }), receive);
  expect(normal.ok).toBe(true);
  if (!normal.ok) return;
  expect(normal.observation.telemetry.allPlayers?.[0]?.state?.healthC4Preview).toBe(37);
  expect(normal.diagnostics.entries).toHaveLength(0);

  const lethal = adaptGsiPayload(makePayload({ health_c4_preview: 0 }), receive);
  expect(lethal.ok).toBe(true);
  if (!lethal.ok) return;
  expect(lethal.observation.telemetry.allPlayers?.[0]?.state?.healthC4Preview).toBe(0);
  expect(lethal.diagnostics.entries).toHaveLength(0);
});

it('omits healthC4Preview without diagnostics when field is absent', () => {
  const result = adaptGsiPayload(makePayload({}), receive);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.observation.telemetry.allPlayers?.[0]?.state?.healthC4Preview).toBeUndefined();
  expect(result.diagnostics.entries).toHaveLength(0);
});
