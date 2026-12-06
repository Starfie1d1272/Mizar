import { expect, it } from 'vitest';
import { assistPayloadSchema } from '../src/assist.js';

it('accepts ten hints and enforces the resource cap', () => {
  const hint = {
    id: '1',
    remainingSeconds: 1,
    attacker: { name: 'A', observerSlot: null },
    victim: { name: 'B', observerSlot: null },
  };
  const payload = {
    availability: 'available',
    observer: {
      state: 'ready',
      waitingReason: null,
      nextWindowSeconds: null,
      leadSeconds: 5,
      hints: Array.from({ length: 10 }, () => hint),
    },
  };
  expect(assistPayloadSchema.safeParse(payload).success).toBe(true);
  expect(
    assistPayloadSchema.safeParse({
      ...payload,
      observer: { ...payload.observer, hints: Array.from({ length: 129 }, () => hint) },
    }).success,
  ).toBe(false);
});
