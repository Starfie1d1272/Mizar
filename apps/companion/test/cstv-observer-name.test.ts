import { expect, it } from 'vitest';
import { normalizeObserverGameEvent } from '../src/telemetry/cstv/normalize/observer.js';

const fixture = {
  kind: 'event',
  name: 'weapon_fire',
  fields: {
    userid: 0,
    weapon: 'ak47',
    silenced: false,
  },
  players: {
    userid: {
      domain: 'player-controller-slot',
      slot: 0,
      steamId: '76561198000000123',
      userId: 42,
      controller: {
        index: 1,
        serial: 1,
      },
    },
  },
  eventTick: 100,
  committedTick: 99,
  tickInterval: 0.015625,
  map: 'de_test',
  warmup: null,
  round: null,
  channel: 1,
  world: 2,
  sequence: 8,
};
const context = {
  cursor: {
    kind: 'cs2-cstv' as const,
    role: 'lookahead' as const,
    generation: 1,
    sequence: 8,
    tick: 100,
    observedAt: '2026-01-01T00:00:00Z',
    observedMonotonicMs: 1000,
  },
};
const owner = { role: 'ahead' as const, channel: 1, world: 2 };

it('accepts old observer identities and trims optional names', () => {
  const old = normalizeObserverGameEvent(fixture, owner, context);
  expect(old.kind).toBe('weapon-fire');
  if (old.kind !== 'weapon-fire') throw new Error('unexpected event');
  expect(old.player.displayName).toBeUndefined();
  const row = structuredClone(fixture);
  const namedRow = {
    ...row,
    players: { userid: { ...row.players.userid, name: `  ${'a'.repeat(300)}  ` } },
  };
  const named = normalizeObserverGameEvent(namedRow, owner, context);
  if (named.kind !== 'weapon-fire') throw new Error('unexpected event');
  expect(named.player.displayName).toBe('a'.repeat(256));
});
