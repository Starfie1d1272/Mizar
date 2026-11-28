import { expect, it } from 'vitest';
import {
  deriveObserverAssistStatus,
  type ConnectionPreparationView,
  type ObserverRuntimeView,
} from './observer-preparation';

const baseConfig: ConnectionPreparationView = {
  revision: '00000000-0000-4000-8000-000000000001',
  settings: { enabled: true, nicknameSource: 'game', leadSeconds: 5, delaySeconds: 120 },
  connection: { earlyEndpoint: '127.0.0.1:27025', programEndpoint: '127.0.0.1:27026' },
  mapConnection: { id: 'map-1', mode: 'register-current', nextMap: false },
};

const baseRuntime: ObserverRuntimeView = {
  gameReady: true,
  programCommandQueued: false,
  active: true,
  failed: false,
  pending: false,
  stopReason: null,
  error: null,
  retryAvailable: true,
  health: { state: 'live' },
};

it('derives mutually exclusive observer assist states', () => {
  expect(deriveObserverAssistStatus(null, baseRuntime, undefined)).toBe('disabled');
  expect(
    deriveObserverAssistStatus({ ...baseConfig, mapConnection: null }, baseRuntime, undefined),
  ).toBe('unregistered');
  expect(
    deriveObserverAssistStatus(
      baseConfig,
      {
        ...baseRuntime,
        active: false,
        stopReason: 'production-ended',
        health: { state: 'stopped' },
      },
      undefined,
    ),
  ).toBe('stopped_new_production');
  expect(
    deriveObserverAssistStatus({ ...baseConfig, receiverPaused: true }, baseRuntime, undefined),
  ).toBe('paused');
  expect(deriveObserverAssistStatus(baseConfig, { ...baseRuntime, pending: true }, undefined)).toBe(
    'pending',
  );
  expect(
    deriveObserverAssistStatus(
      baseConfig,
      { ...baseRuntime, active: false, stopReason: 'lease-expired', health: { state: 'stopped' } },
      undefined,
    ),
  ).toBe('failed');
  expect(
    deriveObserverAssistStatus(baseConfig, baseRuntime, {
      state: 'unavailable',
      waitingReason: 'source-ended',
      nextWindowSeconds: null,
      leadSeconds: 5,
      hints: [],
    }),
  ).toBe('map_ended');
  expect(
    deriveObserverAssistStatus(baseConfig, baseRuntime, {
      state: 'ready',
      waitingReason: 'waiting-event',
      nextWindowSeconds: null,
      leadSeconds: 5,
      hints: [],
    }),
  ).toBe('waiting_event');
  expect(
    deriveObserverAssistStatus(baseConfig, baseRuntime, {
      state: 'ready',
      waitingReason: 'buffering',
      nextWindowSeconds: 12,
      leadSeconds: 5,
      hints: [],
    }),
  ).toBe('buffering');
});
