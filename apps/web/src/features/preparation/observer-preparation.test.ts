import { expect, it } from 'vitest';
import {
  deriveObserverAssistStatus,
  type ConnectionPreparationView,
  type ObserverRuntimeView,
} from '../observer/observer-preparation';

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

it('derives mutually exclusive observer assist states and trusts Core source-ended', () => {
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
  ).toBe('stopped_inactive');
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

  // Even if runtime health is ended with source-hltv-stop, keep buffering/active while Core still has queued hints
  expect(
    deriveObserverAssistStatus(
      baseConfig,
      {
        ...baseRuntime,
        active: false,
        health: { state: 'ended' },
        terminal: { reason: 'source-hltv-stop' },
      },
      {
        state: 'ready',
        waitingReason: 'buffering',
        nextWindowSeconds: 12,
        leadSeconds: 5,
        hints: [],
      },
    ),
  ).toBe('buffering');

  expect(
    deriveObserverAssistStatus(baseConfig, baseRuntime, {
      state: 'unavailable',
      waitingReason: 'source-ended',
      nextWindowSeconds: null,
      leadSeconds: 5,
      hints: [],
    }),
  ).toBe('map_ended');

  // paused_match and connecting do not block returning to game (only paused / stopped_inactive / failed do)
  const pausedMatch = deriveObserverAssistStatus(baseConfig, baseRuntime, {
    state: 'paused',
    waitingReason: 'program-paused',
    nextWindowSeconds: null,
    leadSeconds: 5,
    hints: [],
  });
  expect(pausedMatch).toBe('connecting');
  expect(['paused', 'stopped_inactive', 'failed'].includes(pausedMatch)).toBe(false);

  const connecting = deriveObserverAssistStatus(baseConfig, baseRuntime, undefined);
  expect(connecting).toBe('connecting');
  expect(['paused', 'stopped_inactive', 'failed'].includes(connecting)).toBe(false);
});
