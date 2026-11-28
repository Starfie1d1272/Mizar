import { expect, it } from 'vitest';
import { readCaptureInitialization } from '../src/obs/capture-initialization.js';
import { OBS_CAPTURE_INPUT, OBS_COLLECTION } from '../src/obs/desired-state.js';
import type { ObsRpc } from '../src/obs/reconcile.js';

function healthyObsRpc(): ObsRpc {
  const windowValue = 'Counter-Strike 2:SDL_app:cs2.exe';
  return {
    async call(requestType: string) {
      switch (requestType) {
        case 'GetSceneCollectionList':
          return { currentSceneCollectionName: OBS_COLLECTION } as never;
        case 'GetInputList':
          return {
            inputs: [
              { inputName: OBS_CAPTURE_INPUT, inputKind: 'game_capture', inputUuid: 'uuid-1' },
            ],
          } as never;
        case 'GetInputSettings':
          return {
            inputSettings: { capture_mode: 'window', window: windowValue },
          } as never;
        case 'GetInputPropertiesListPropertyItems':
          return {
            propertyItems: [{ itemEnabled: true, itemValue: windowValue }],
          } as never;
        case 'GetSceneItemList':
          return {
            sceneItems: [{ sourceName: OBS_CAPTURE_INPUT, sceneItemEnabled: true, sceneItemId: 7 }],
          } as never;
        case 'GetSourceActive':
          return { videoShowing: true } as never;
        case 'GetSceneItemTransform':
          return {
            sceneItemTransform: { sourceWidth: 1920, sourceHeight: 1080 },
          } as never;
        default:
          throw new Error(`Unexpected RPC: ${requestType}`);
      }
    },
  };
}

it('converges to initialized when live OBS RPC confirms valid output and diagnostic is hook_pending or recovered', async () => {
  const pendingResult = await readCaptureInitialization(healthyObsRpc(), {
    state: 'needs_attention',
    reason: 'hook_pending',
    code: null,
    lastFailure: { reason: 'process_open_failed', code: 5 },
    owner: 'unknown',
  });
  expect(pendingResult.state).toBe('initialized');
  expect(pendingResult.reason).toBeNull();

  const recoveredResult = await readCaptureInitialization(healthyObsRpc(), {
    state: 'reported_success',
    reason: null,
    code: null,
    lastFailure: null,
    owner: 'unknown',
  });
  expect(recoveredResult.state).toBe('initialized');
  expect(recoveredResult.reason).toBeNull();
});

it('reports exact RPC reason when inactive and preserves hook_failed for severe log errors', async () => {
  const base = healthyObsRpc();
  const inactiveRpc: ObsRpc = {
    async call(requestType: string, data?: unknown) {
      if (requestType === 'GetSourceActive') return { videoShowing: false } as never;
      return base.call(requestType as never, data as never);
    },
  };
  const inactiveResult = await readCaptureInitialization(inactiveRpc, {
    state: 'needs_attention',
    reason: 'access_denied',
    code: 5,
    lastFailure: null,
    owner: 'unknown',
  });
  expect(inactiveResult.state).toBe('waiting');
  expect(inactiveResult.reason).toBe('source_inactive');

  const severeResult = await readCaptureInitialization(base, {
    state: 'needs_attention',
    reason: 'access_denied',
    code: 5,
    lastFailure: null,
    owner: 'unknown',
  });
  expect(severeResult.state).toBe('failed');
  expect(severeResult.reason).toBe('hook_failed');
});
