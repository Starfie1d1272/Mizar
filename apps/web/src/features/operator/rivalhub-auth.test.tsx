// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockOpenAuth = vi.fn().mockResolvedValue(undefined);

vi.mock('../../api/desktop-transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/desktop-transport')>()),
  isDesktopHost: vi.fn(() => false),
}));

vi.mock('../../api/production-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/production-client')>()),
  openRivalHubAuthorization: (...args: unknown[]) => mockOpenAuth(...args),
}));

vi.mock('../../api/bp-client', () => ({
  switchToRivalhubBp: vi.fn().mockResolvedValue(undefined),
  useBpWorkspace: () => ({ workspace: null }),
}));

vi.mock('./RivalHubSyncControls', () => ({
  RivalHubSyncControls: () => <div data-testid="sync-controls" />,
}));

vi.mock('./RivalHubMatchLibrary', () => ({
  RivalHubMatchLibrary: ({
    schedule,
    onRefresh,
  }: {
    schedule: { competition: { name: string }; matches: unknown[] };
    onRefresh: () => void;
  }) => (
    <div data-testid="match-library">
      <span>{schedule.competition.name}</span>
      <button type="button" onClick={onRefresh}>
        库内刷新
      </button>
    </div>
  ),
}));

import { RivalHubAuthCard } from './RivalHubAuthCard';
import { RivalHubPreparationPanel } from './RivalHubPreparationPanel';

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 500) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
}

describe('RivalHub direct auth (useRivalHubAuth, RivalHubAuthCard, RivalHubPreparationPanel)', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'open',
      vi.fn(() => ({ closed: false, close: vi.fn() })),
    );
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.unstubAllGlobals();
  });

  async function render(ui: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(ui);
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it('compact card completes pairing and invokes onAuthorized', async () => {
    let paired = false;
    const onAuthorized = vi.fn();
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/local/v1/rivalhub-connection') {
        return jsonResponse({
          paired,
          displayName: paired ? 'StarCraft Cup' : null,
          authorizedUser: paired ? { userId: 'u1', displayName: 'CasterA' } : null,
          activeMatchId: null,
          activeSourceMatchId: null,
          activeDeviceName: null,
        });
      }
      if (url === '/operator/rivalhub/pairing/start') {
        return jsonResponse({ authorizeUrl: 'https://rivalhub.example/auth?code=1' });
      }
      if (url === '/operator/rivalhub/pairing/poll') {
        paired = true;
        return jsonResponse({ status: 'authorized' });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await render(<RivalHubAuthCard variant="compact" onAuthorized={onAuthorized} />);

    const connectBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('连接 RivalHub'),
    );
    expect(connectBtn).toBeTruthy();

    await act(async () => {
      connectBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockOpenAuth).toHaveBeenCalledWith(
      'https://rivalhub.example/auth?code=1',
      expect.anything(),
    );
    expect(onAuthorized).toHaveBeenCalledTimes(1);
    expect(container!.textContent).toContain('已连接 RivalHub');
    expect(container!.textContent).toContain('CasterA');
  });

  it('matches mode embeds inline auth without redirecting to settings and loads schedule after auth', async () => {
    let paired = false;
    let pollCalls = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/local/v1/rivalhub-connection') {
        return jsonResponse({
          paired,
          displayName: paired ? 'Mizar Open' : null,
          activeMatchId: null,
          activeSourceMatchId: null,
          activeDeviceName: null,
        });
      }
      if (url === '/operator/rivalhub/pairing/start') {
        return jsonResponse({ authorizeUrl: 'https://rivalhub.example/auth?code=2' });
      }
      if (url === '/operator/rivalhub/pairing/poll') {
        pollCalls += 1;
        if (pollCalls === 1) return jsonResponse({ status: 'pending' });
        paired = true;
        return jsonResponse({ status: 'authorized' });
      }
      if (url === '/local/v1/rivalhub-schedule') {
        return jsonResponse({
          competition: { name: 'Mizar Open' },
          matches: [],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await render(<RivalHubPreparationPanel mode="matches" />);

    expect(container!.textContent).toContain('连接 RivalHub 赛事');
    const connectBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('连接 RivalHub'),
    );
    expect(connectBtn).toBeTruthy();

    vi.useFakeTimers();
    try {
      await act(async () => {
        connectBtn!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(container!.textContent).toContain('正在等待 RivalHub 授权');
      expect(container!.textContent).toContain('重新打开授权页面');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
    } finally {
      vi.useRealTimers();
    }

    expect(container!.querySelector('[data-testid="match-library"]')?.textContent).toContain(
      'Mizar Open',
    );
  });

  it('matches mode shows re-authorize and refresh buttons directly on refreshError', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/local/v1/rivalhub-connection') {
        return jsonResponse({
          paired: true,
          displayName: 'Mizar Open',
          activeMatchId: null,
          activeSourceMatchId: null,
          activeDeviceName: null,
          refreshError: 'RivalHub 授权已失效，请重新授权。',
        });
      }
      if (url === '/local/v1/rivalhub-schedule' || url === '/operator/rivalhub/schedule/refresh') {
        return jsonResponse({
          competition: { name: 'Mizar Open' },
          matches: [],
        });
      }
      if (url === '/operator/rivalhub/pairing/start') {
        return jsonResponse({ authorizeUrl: 'https://rivalhub.example/reauth' });
      }
      if (url === '/operator/rivalhub/pairing/poll') {
        return jsonResponse({ status: 'pending' });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await render(<RivalHubPreparationPanel mode="matches" />);

    expect(container!.textContent).toContain('RivalHub 授权已失效，请重新授权。');
    const reAuthBtn = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === '重新授权',
    );
    const refreshBtn = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === '刷新比赛',
    );
    expect(reAuthBtn).toBeTruthy();
    expect(refreshBtn).toBeTruthy();

    await act(async () => {
      refreshBtn!.click();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/operator/rivalhub/schedule/refresh',
      expect.objectContaining({ method: 'POST' }),
    );

    await act(async () => {
      reAuthBtn!.click();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/operator/rivalhub/pairing/start',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('settings mode supports re-pairing cancel and disconnect via shared hook', async () => {
    let paired = true;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/local/v1/rivalhub-connection') {
        return jsonResponse({
          paired,
          displayName: paired ? 'Mizar Open' : null,
          authorizedUser: paired ? { userId: 'u1', displayName: 'CasterA' } : null,
          activeMatchId: null,
          activeSourceMatchId: null,
          activeDeviceName: null,
        });
      }
      if (url === '/local/v1/rivalhub-schedule') {
        return jsonResponse({
          competition: { name: 'Mizar Open' },
          viewer: { userId: 'u1', displayName: 'CasterA' },
          matches: [],
        });
      }
      if (url === '/local/v1/broadcast-stats-status') {
        return jsonResponse({ fetchedAt: null });
      }
      if (url === '/local/v1/broadcast-stats-program') {
        return jsonResponse(null, false, 404);
      }
      if (url === '/operator/rivalhub/disconnect') {
        paired = false;
        return jsonResponse({ ok: true });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await render(<RivalHubPreparationPanel mode="settings" />);

    expect(container!.textContent).toContain('CasterA');

    const rePairBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重新授权 / 更换连接'),
    );
    expect(rePairBtn).toBeTruthy();
    await act(async () => {
      rePairBtn!.click();
    });
    expect(container!.textContent).toContain('取消');

    const cancelBtn = Array.from(container!.querySelectorAll('button')).find(
      (b) => b.textContent === '取消',
    );
    await act(async () => {
      cancelBtn!.click();
    });

    const disconnectBtn = Array.from(container!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('断开 RivalHub'),
    );
    await act(async () => {
      disconnectBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/operator/rivalhub/disconnect',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(container!.textContent).toContain('连接 RivalHub 赛事');
  });
});
