import { expect, it } from 'vitest';
import { resolveSyncPresentation } from './RivalHubLiveSourcePanel';

type Connection = NonNullable<Parameters<typeof resolveSyncPresentation>[0]>;

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    sourceCommandPending: false,
    paired: true,
    activeMatchId: null,
    activeSourceMatchId: null,
    activeDeviceName: null,
    ...overrides,
  };
}

it('aligns compact button and detail text across sync states', () => {
  expect(resolveSyncPresentation(makeConnection({ sourceCommandPending: true }), false)).toEqual({
    compactLabel: '比赛同步 · 同步中',
    detailText: '正在处理网站同步…',
  });

  expect(
    resolveSyncPresentation(
      makeConnection({
        syncHealth: {
          status: 'attention',
          reason: 'authorization_expired',
          incidentId: null,
          deviceName: null,
        },
      }),
      false,
    ),
  ).toEqual({
    compactLabel: '比赛同步 · 需要处理',
    compactTone: 'warning',
    detailText: '网站授权已失效，请重新连接',
  });

  expect(
    resolveSyncPresentation(
      makeConnection({
        activeMatchId: 'm1',
        activeSourceMatchId: 'm1',
        syncHealth: { status: 'inactive', reason: null, incidentId: null, deviceName: null },
      }),
      false,
    ),
  ).toEqual({
    compactLabel: '比赛同步 · 同步中',
    detailText: '已开启网站同步，等待正式比赛数据。',
  });

  expect(
    resolveSyncPresentation(
      makeConnection({
        activeMatchId: 'm1',
        activeDeviceName: 'OBS-PC-2',
        syncHealth: {
          status: 'other_device',
          reason: null,
          incidentId: null,
          deviceName: 'OBS-PC-2',
        },
      }),
      false,
    ),
  ).toEqual({
    compactLabel: '比赛同步 · 他机占用',
    compactTone: 'warning',
    detailText: '当前由 OBS-PC-2 提供实时数据。',
  });
});
