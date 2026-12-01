import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { BpOverlayOwner } from '../src/obs/bp-overlay.js';
import { OBS_COLLECTION, obsBrowserInputName, obsSceneName } from '../src/obs/desired-state.js';
import type { ObsRpc } from '../src/obs/reconcile.js';

const baseUrl = 'http://127.0.0.1:3100';
const sceneName = obsSceneName('gameplay');
const hudName = obsBrowserInputName('gameplay');
const compactName = '禁选紧凑底栏';

function rig(original: boolean, collection = OBS_COLLECTION) {
  const events = new EventEmitter();
  let epoch = 1;
  const owner = new BpOverlayOwner({
    get epoch() {
      return epoch;
    },
    subscribe(event, listener) {
      events.on(event, listener);
      return () => {
        events.off(event, listener);
      };
    },
  });
  const writes: string[] = [];
  const items = [
    {
      sourceName: hudName,
      sourceUuid: 'hud',
      sceneItemId: 1,
      sceneItemEnabled: original,
      sceneItemIndex: 0,
      sceneItemTransform: {},
    },
    {
      sourceName: '游戏画面',
      sourceUuid: 'capture',
      sceneItemId: 2,
      sceneItemEnabled: true,
      sceneItemIndex: 1,
      sceneItemTransform: {},
    },
  ];
  const changeEnabled = (item: (typeof items)[number], enabled: boolean) => {
    item.sceneItemEnabled = enabled;
    events.emit('SceneItemEnableStateChanged', {
      sceneUuid: 'gameplay',
      sceneName,
      sceneItemId: item.sceneItemId,
      sceneItemEnabled: enabled,
    });
  };
  const settings = new Map<string, Record<string, unknown>>([
    ['hud', { url: baseUrl + '/program' }],
  ]);
  const obs: ObsRpc = {
    reportsDispatch: true,
    async call(type, data, onDispatch) {
      onDispatch?.();
      if (type === 'GetSceneCollectionList') return { currentSceneCollectionName: collection };
      if (type === 'GetSceneList')
        return {
          currentProgramSceneName: sceneName,
          scenes: [{ sceneName, sceneUuid: 'gameplay' }],
        };
      if (type === 'GetSceneItemList') return { sceneItems: items.map((item) => ({ ...item })) };
      if (type === 'GetInputList')
        return {
          inputs: items
            .filter((item) => item.sourceUuid !== 'capture')
            .map((item) => ({
              inputUuid: item.sourceUuid,
              inputName: item.sourceName,
              inputKind: 'browser_source',
            })),
        };
      if (type === 'GetInputSettings')
        return { inputSettings: settings.get(String(data?.inputUuid)) };
      expect(data?.sceneUuid).toBe('gameplay');
      if (type === 'CreateInput') {
        expect(data?.inputName).toBe(compactName);
        expect(data?.inputKind).toBe('browser_source');
        expect(data?.sceneItemEnabled).toBe(false);
        settings.set('compact', data?.inputSettings as Record<string, unknown>);
        items.forEach((item) => item.sceneItemIndex++);
        items.push({
          sourceName: compactName,
          sourceUuid: 'compact',
          sceneItemId: 3,
          sceneItemEnabled: false,
          sceneItemIndex: 0,
          sceneItemTransform: {},
        });
        writes.push('compact:create');
        return { inputUuid: 'compact', sceneItemId: 3 };
      }
      const item = items.find((candidate) => candidate.sceneItemId === data?.sceneItemId)!;
      if (type === 'SetSceneItemEnabled') {
        if (item.sourceUuid === 'compact' && data?.sceneItemEnabled)
          expect(items[0]?.sceneItemEnabled).toBe(false);
        changeEnabled(item, data?.sceneItemEnabled === true);
        writes.push(item.sourceUuid + ':' + String(data?.sceneItemEnabled));
        return {};
      }
      if (type === 'SetSceneItemTransform') {
        item.sceneItemTransform = data?.sceneItemTransform as Record<string, unknown>;
        writes.push('compact:position');
        return {};
      }
      if (type === 'SetSceneItemIndex') {
        items.filter((other) => other !== item).forEach((other) => other.sceneItemIndex--);
        item.sceneItemIndex = data?.sceneItemIndex as number;
        writes.push('compact:top');
        return {};
      }
      throw new Error('Unexpected OBS request: ' + type);
    },
  };
  return {
    writes,
    hiddenHud: () => owner.hiddenHud(obs, baseUrl),
    compact: () => owner.set(obs, baseUrl, 'compactBp'),
    normal: () => owner.set(obs, baseUrl, 'normal'),
    changeHud: (enabled: boolean) => changeEnabled(items[0]!, enabled),
    disconnect: () => {
      epoch++;
      events.emit('ConnectionClosed');
    },
    reconnect: () => {
      epoch++;
    },
  };
}

it('hides the HUD before enabling the default topmost compact overlay and restores it on exit', async () => {
  const obs = rig(true);
  await obs.compact();
  expect(obs.writes).toEqual([
    'hud:false',
    'compact:create',
    'compact:position',
    'compact:top',
    'compact:true',
  ]);
  expect(await obs.hiddenHud()).toEqual({ sceneUuid: 'gameplay', inputUuid: 'hud', itemId: 1 });

  await obs.compact();
  expect(obs.writes).toHaveLength(5);
  await obs.normal();
  expect(obs.writes.slice(5)).toEqual(['compact:false', 'hud:true']);
  expect(await obs.hiddenHud()).toBeNull();
});

it('preserves a HUD that was already hidden or was manually changed during compact BP across reconnection', async () => {
  const hidden = rig(false);
  await hidden.compact();
  hidden.disconnect();
  hidden.reconnect();
  await hidden.normal();
  expect(hidden.writes.filter((write) => write.startsWith('hud:'))).toEqual([]);

  const changed = rig(true);
  await changed.compact();
  changed.changeHud(true);
  changed.changeHud(false);
  expect(await changed.hiddenHud()).toBeNull();
  changed.disconnect();
  changed.reconnect();
  await changed.normal();
  expect(changed.writes.filter((write) => write.startsWith('hud:'))).toEqual(['hud:false']);
});

it('restores the originally visible HUD when compact BP exits after reconnection', async () => {
  const obs = rig(true);
  await obs.compact();
  obs.disconnect();
  expect(await obs.hiddenHud()).toBeNull();
  obs.reconnect();
  await obs.normal();
  expect(obs.writes.slice(-2)).toEqual(['compact:false', 'hud:true']);
});

it('leaves a personal collection untouched', async () => {
  const obs = rig(true, '个人');
  await expect(obs.compact()).rejects.toThrow('场景集合已改变');
  expect(obs.writes).toEqual([]);
});
