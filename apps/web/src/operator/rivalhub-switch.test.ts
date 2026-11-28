import { expect, it } from 'vitest';
import { finishOldProductionBeforeSwitch, readCurrentProductionStrict } from './rivalhub-switch';
import type { Production } from '../preparation/client';

const liveProduction: Production = {
  mode: 'live',
  revision: 'rev-1',
  canEnter: false,
};

it('aborts match switch when /local/v1/production read fails', async () => {
  await expect(
    readCurrentProductionStrict(async () => new Response(null, { status: 503 })),
  ).rejects.toThrow('无法确认当前制作状态，请重试。');
});

it('aborts loading new match when finishing old production returns unconfirmed or non-preparation', async () => {
  await expect(
    finishOldProductionBeforeSwitch(liveProduction, {
      finish: async () => 'unconfirmed',
      readProduction: async () => ({ mode: 'preparation', revision: 'rev-2', canEnter: true }),
    }),
  ).rejects.toThrow('旧制作尚未确认完全退出');

  await expect(
    finishOldProductionBeforeSwitch(liveProduction, {
      finish: async () => 'confirmed',
      readProduction: async () => ({ mode: 'live', revision: 'rev-2', canEnter: false }),
    }),
  ).rejects.toThrow('旧制作仍在进行中');
});
