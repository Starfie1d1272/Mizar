// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopResult } from '@mizar/protocol/desktop-ipc';
import type { ObsStatus } from '../workspace/obs-client';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let mockObsStatus: ObsStatus | null = null;
let mockPreparationState = { phase: 'idle' as const, message: '' };

vi.mock('../workspace/desktop-transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workspace/desktop-transport')>()),
  isDesktopHost: vi.fn(() => true),
}));

vi.mock('../workspace/client', () => ({
  desktopInvoke: vi.fn(),
}));

vi.mock('../workspace/obs-client', () => ({
  useObsStatus: () => mockObsStatus,
  obsCommand: vi.fn().mockResolvedValue({ ok: true }),
  refreshObsStatus: vi.fn().mockResolvedValue(null),
}));

vi.mock('../workspace/obs-preparation', () => ({
  useObsPreparation: () => mockPreparationState,
  prepareObs: vi.fn().mockResolvedValue({ ok: true }),
}));

let mockRivalHubAuth: Record<string, unknown> = {};

vi.mock('../operator/useRivalHubAuth', () => ({
  useRivalHubAuth: () => mockRivalHubAuth,
}));

import { desktopInvoke } from '../workspace/client';
import { obsCommand, refreshObsStatus } from '../workspace/obs-client';
import { prepareObs } from '../workspace/obs-preparation';
import { FirstRunWizard, ONBOARDING_DISMISSED_KEY } from './FirstRunWizard';

function makeGsiStatus(
  overrides: Partial<DesktopResult<'gsi_status'>> = {},
): DesktopResult<'gsi_status'> {
  return {
    detected: true,
    installed: false,
    conflict: false,
    fileConflict: false,
    endpointConflict: false,
    readFailed: false,
    cfgPath: null,
    candidateCount: 1,
    conflictCount: 0,
    issues: [],
    conflictFiles: [],
    lastOperation: null,
    ...overrides,
  };
}

function makeObsStatus(overrides: Partial<ObsStatus> = {}): ObsStatus {
  return {
    connection: 'unavailable',
    currentScene: null,
    port: 4455,
    sceneAligned: null,
    streaming: null,
    recording: null,
    passwordConfigured: false,
    video: null,
    findings: [],
    ...overrides,
  };
}

describe('FirstRunWizard', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    window.localStorage.clear();
    vi.clearAllMocks();
    mockObsStatus = makeObsStatus({ connection: 'unavailable' });
    mockPreparationState = { phase: 'idle', message: '' };
    mockRivalHubAuth = {
      connection: {
        paired: false,
        displayName: null,
        activeMatchId: null,
        activeSourceMatchId: null,
        activeDeviceName: null,
      },
      loading: false,
      pairing: false,
      pairingStarting: false,
      rePairing: false,
      disconnecting: false,
      authorizeUrl: null,
      loadError: null,
      error: null,
      message: null,
      statusText: '未连接',
      refreshConnection: vi.fn().mockResolvedValue(null),
      startPairing: vi.fn().mockResolvedValue(undefined),
      openAuthorizePage: vi.fn().mockResolvedValue(undefined),
      startRePairing: vi.fn(),
      cancelRePairing: vi.fn(),
      disconnect: vi.fn().mockResolvedValue(undefined),
      clearFeedback: vi.fn(),
    };

    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '');
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
      };
    }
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
  });

  async function renderWizard(props: { desktopHost?: boolean; onDismiss?: () => void } = {}) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(<FirstRunWizard {...props} />);
    });
    // 等待 gsi_status 异步状态更新
    await act(async () => {
      await Promise.resolve();
    });
  }

  function findButton(label: string): HTMLButtonElement | undefined {
    return [...(container?.querySelectorAll('button') ?? [])].find((btn) =>
      btn.textContent?.includes(label),
    ) as HTMLButtonElement | undefined;
  }

  it('does not render when not desktop host or already dismissed', async () => {
    vi.mocked(desktopInvoke).mockResolvedValue(makeGsiStatus({ installed: false }) as never);
    await renderWizard({ desktopHost: false });
    expect(container?.querySelector('dialog')).toBeNull();

    await act(async () => {
      root?.unmount();
    });
    root = null;
    container?.remove();

    window.localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    await renderWizard({ desktopHost: true });
    expect(container?.querySelector('dialog')).toBeNull();
  });

  it('stays hidden silently when both GSI and OBS are already ready on startup', async () => {
    vi.mocked(desktopInvoke).mockResolvedValue(makeGsiStatus({ installed: true }) as never);
    mockObsStatus = makeObsStatus({ connection: 'connected' });

    await renderWizard({ desktopHost: true });
    expect(container?.querySelector('dialog')).toBeNull();
  });

  it('shows step 1 when GSI is not ready and supports selecting directory and configuring GSI', async () => {
    vi.mocked(desktopInvoke)
      .mockResolvedValueOnce(makeGsiStatus({ detected: false, installed: false }) as never)
      .mockResolvedValueOnce('C:\\CS2' as never)
      .mockResolvedValueOnce(makeGsiStatus({ detected: true, installed: false }) as never)
      .mockResolvedValueOnce(undefined as never)
      .mockResolvedValueOnce(makeGsiStatus({ detected: true, installed: true }) as never);

    await renderWizard({ desktopHost: true });

    expect(container?.textContent).toContain('步骤 1：CS2 与 GSI');
    expect(container?.textContent).toContain('未自动发现 CS2 安装目录');

    const selectBtn = findButton('选择 CS2 目录');
    expect(selectBtn).toBeDefined();
    await act(async () => {
      selectBtn?.click();
    });
    expect(desktopInvoke).toHaveBeenCalledWith('select_cs2_installation', { executable: false });

    const configBtn = findButton('一键配置 GSI');
    expect(configBtn).toBeDefined();
    await act(async () => {
      configBtn?.click();
    });
    expect(desktopInvoke).toHaveBeenCalledWith('configure_gsi', {
      restore: false,
      choose: false,
    });
    expect(container?.textContent).toContain('已就绪');
  });

  it('opens step 2 directly when GSI is ready but OBS is unavailable, and supports local connection & preparation', async () => {
    vi.mocked(desktopInvoke).mockResolvedValue(makeGsiStatus({ installed: true }) as never);
    mockObsStatus = makeObsStatus({ connection: 'unavailable' });

    await renderWizard({ desktopHost: true });

    expect(container?.textContent).toContain('步骤 2：OBS 连接');
    expect(container?.textContent).toContain('开启 WebSocket 服务');

    const useLocalBtn = findButton('采用本机 OBS');
    expect(useLocalBtn).toBeDefined();
    await act(async () => {
      useLocalBtn?.click();
    });
    expect(obsCommand).toHaveBeenCalledWith('use-local-connection', { useLocalSettings: true });
    expect(refreshObsStatus).toHaveBeenCalled();

    // 模拟 OBS 已连接，进入场景准备
    mockObsStatus = makeObsStatus({
      connection: 'connected',
      readiness: { ready: false, reason: '待准备' },
    });
    await act(async () => {
      root?.render(<FirstRunWizard desktopHost />);
    });

    const prepareBtn = findButton('准备 Mizar 制播场景');
    expect(prepareBtn).toBeDefined();
    await act(async () => {
      prepareBtn?.click();
    });
    expect(prepareObs).toHaveBeenCalledTimes(1);

    const finishBtn = findButton('开始使用');
    expect(finishBtn).toBeDefined();
    await act(async () => {
      finishBtn?.click();
    });
    expect(window.localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe('1');
    expect(container?.querySelector('dialog')).toBeNull();
  });

  it('dismisses immediately and records localStorage when clicking skip', async () => {
    vi.mocked(desktopInvoke).mockResolvedValue(makeGsiStatus({ installed: false }) as never);
    const onDismiss = vi.fn();

    await renderWizard({ desktopHost: true, onDismiss });

    const skipBtn = findButton('跳过，稍后在设置中配置');
    expect(skipBtn).toBeDefined();
    await act(async () => {
      skipBtn?.click();
    });

    expect(window.localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe('1');
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(container?.querySelector('dialog')).toBeNull();
  });

  it('renders optional RivalHub connection section without blocking wizard completion', async () => {
    vi.mocked(desktopInvoke).mockResolvedValue(makeGsiStatus({ installed: true }) as never);
    mockObsStatus = makeObsStatus({ connection: 'unavailable' });

    await renderWizard({ desktopHost: true });

    expect(container?.textContent).toContain('可选 · 在线赛事平台');
    expect(container?.textContent).toContain('如使用 RivalHub 线上赛事，可在此直接完成授权');
    const connectBtn = findButton('连接 RivalHub');
    expect(connectBtn).toBeDefined();
    await act(async () => {
      connectBtn?.click();
    });
    expect(mockRivalHubAuth.startPairing).toHaveBeenCalledTimes(1);

    const finishBtn = findButton('开始使用');
    expect(finishBtn).toBeDefined();
    expect(finishBtn?.disabled).toBe(false);
    await act(async () => {
      finishBtn?.click();
    });
    expect(window.localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe('1');
    expect(container?.querySelector('dialog')).toBeNull();
  });
});
