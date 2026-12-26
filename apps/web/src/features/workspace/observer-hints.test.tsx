// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ObserverHints } from './ObserverHints';

vi.mock('../../api/production-client', () => ({
  useLocalRead: (path: string) =>
    path.endsWith('observer-assist')
      ? { settings: { enabled: true }, receiverPaused: false, mapConnection: null }
      : { active: false, pending: false, health: { state: 'stopped' } },
  openTool: vi.fn(),
  command: vi.fn(),
}));
vi.mock('./observer-hint-evidence', () => ({ useObserverHintEvidence: vi.fn() }));
const state = {
  state: 'live',
  current: {
    payload: {
      observer: {
        state: 'ready',
        hints: Array.from({ length: 10 }, (_, i) => ({
          id: String(i),
          remainingSeconds: 10 - i,
          attacker: { name: `A${i}`, observerSlot: null },
          victim: { name: `V${i}`, observerSlot: null },
        })),
      },
    },
  },
};
vi.mock('../../api/realtime', () => ({
  useLocalChannelClient: () => ({ subscribe: () => () => {}, getSnapshot: () => state }),
}));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

it('shows all published hints in ascending order despite an unregistered derived status', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  act(() => root.render(<ObserverHints />));
  const rows = [...container.querySelectorAll('.observer-hints li')];
  expect(rows).toHaveLength(10);
  expect(rows.map((row) => row.querySelector('strong')?.textContent)).toEqual([
    'A9',
    'A8',
    'A7',
    'A6',
    'A5',
    'A4',
    'A3',
    'A2',
    'A1',
    'A0',
  ]);
  act(() => root.unmount());
});
