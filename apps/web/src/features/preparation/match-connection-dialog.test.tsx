// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { isDesktopHost } from '../../api/desktop-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ConnectionPreparationView,
  ObserverRuntimeView,
} from '../observer/observer-preparation';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let mockView: ConnectionPreparationView;
let mockRuntime: ObserverRuntimeView;
let mockAssistState: {
  state: 'live' | 'connecting';
  current: {
    payload: {
      observer?: {
        state: 'live' | 'paused' | 'connecting' | 'unavailable';
        waitingReason: string | null;
        hints: unknown[];
      };
    };
  } | null;
};

vi.mock('../../api/desktop-transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/desktop-transport')>()),
  isDesktopHost: vi.fn(() => false),
}));

vi.mock('../../api/production-client', () => ({
  command: vi.fn().mockResolvedValue({ command: 'connect 127.0.0.1:27026' }),
  useLocalRead: (path: string | null) => (path === '/local/v1/observer' ? mockRuntime : null),
  useLocalReadWithTime: () => ({ value: mockView, updatedAt: 100 }),
}));

vi.mock('./AutomaticPreparation', () => ({
  usePreparationStatus: () => ({ running: false }),
}));

vi.mock('../../api/realtime', () => ({
  useLocalChannelClient: () => ({
    subscribe: () => () => {},
    getSnapshot: () => mockAssistState,
  }),
}));

vi.mock('../../api/desktop-client', () => ({
  desktopInvoke: vi.fn().mockResolvedValue(true),
}));

import { desktopInvoke } from '../../api/desktop-client';
import { MatchConnectionDialog } from './MatchConnectionDialog';

function makeView(overrides: Partial<ConnectionPreparationView> = {}): ConnectionPreparationView {
  return {
    revision: '11111111-1111-4111-8111-111111111111',
    settings: { enabled: true, nicknameSource: 'game', leadSeconds: 5, delaySeconds: 120 },
    suggestedConnectionMode: 'connect',
    mapConnection: {
      id: 'conn-1',
      mode: 'connect',
      nextMap: false,
    },
    connection: { earlyEndpoint: '127.0.0.1:27025', programEndpoint: '127.0.0.1:27026' },
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<ObserverRuntimeView> = {}): ObserverRuntimeView {
  return {
    gameReady: true,
    programCommandQueued: false,
    active: false,
    failed: false,
    error: null,
    pending: false,
    retryAvailable: true,
    health: { state: 'stopped' },
    ...overrides,
  };
}

describe('MatchConnectionDialog return-to-game decoupling', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
  });

  async function renderDialog() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<MatchConnectionDialog />);
    });
    return [...container.querySelectorAll('button')].map((button) => button.textContent?.trim());
  }

  it('allows returning when observer assist is paused, stopped_inactive, failed, or match is paused', async () => {
    // 1. paused
    mockView = makeView({ receiverPaused: true });
    mockRuntime = makeRuntime();
    mockAssistState = { state: 'connecting', current: null };
    let labels = await renderDialog();
    expect(labels).toContain('返回工作台');
    expect(labels).toContain('恢复提前提示接收');

    // 2. stopped_inactive
    await act(async () => root?.unmount());
    root = null;
    mockView = makeView({ receiverPaused: false });
    mockRuntime = makeRuntime({ active: false, pending: false });
    labels = await renderDialog();
    expect(labels).toContain('返回工作台');
    expect(labels).toContain('开启提前提示接收');

    // 3. failed
    await act(async () => root?.unmount());
    root = null;
    mockView = makeView({ receiverPaused: false });
    mockRuntime = makeRuntime({
      failed: true,
      health: { state: 'failed', lastErrorCode: 'connect_timeout' },
    });
    labels = await renderDialog();
    expect(labels).toContain('返回工作台');
    expect(labels).toContain('重试提前提示接收');

    // 4. paused_match
    await act(async () => root?.unmount());
    root = null;
    mockView = makeView({ receiverPaused: false });
    mockRuntime = makeRuntime({
      active: true,
      health: { state: 'live' },
    });
    mockAssistState = {
      state: 'live',
      current: {
        payload: {
          observer: { state: 'paused', waitingReason: 'program-paused', hints: [] },
        },
      },
    };
    labels = await renderDialog();
    expect(labels).toContain('返回工作台');
    expect(labels).not.toContain('恢复提前提示接收');
    expect(labels).not.toContain('开启提前提示接收');
    expect(labels).not.toContain('重试提前提示接收');
  });

  it('keeps "返回游戏" clickable and invokes restore_cs2_focus in desktop mode', async () => {
    vi.mocked(isDesktopHost).mockReturnValue(true);
    vi.mocked(desktopInvoke).mockResolvedValueOnce(true as never);
    try {
      mockView = makeView({ receiverPaused: true });
      mockRuntime = makeRuntime();
      mockAssistState = { state: 'connecting', current: null };
      await renderDialog();

      const returnButton = [...container!.querySelectorAll('button')].find(
        (button) => button.textContent?.trim() === '返回游戏',
      );
      expect(returnButton).toBeDefined();
      expect(returnButton!.disabled).toBe(false);

      await act(async () => {
        returnButton!.click();
      });
      expect(desktopInvoke).toHaveBeenCalledWith('restore_cs2_focus');
    } finally {
      vi.mocked(isDesktopHost).mockReturnValue(false);
    }
  });
});
