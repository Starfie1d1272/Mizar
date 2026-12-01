// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MixerStatus } from '@mizar/protocol/mixer';
import { Mixer, type MixerState } from '../audio/Mixer';
import { ObsOutputControls } from './ObsOutputControls';
import { WorkspaceDock } from './WorkspacePage';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeMixerStatus(overrides: Partial<MixerStatus['channels']> = {}): MixerStatus {
  return {
    revision: 'rev-1',
    channels: {
      microphone: {
        control: 'available',
        name: '麦克风',
        volume: 0.8,
        muted: false,
      },
      game: {
        control: 'available',
        name: '游戏声音',
        volume: 0.6,
        muted: false,
      },
      remoteCommentary: {
        control: 'available',
        name: '其他解说',
        volume: 0.7,
        muted: false,
      },
      music: {
        control: 'available',
        name: '音乐',
        volume: 0.5,
        muted: false,
      },
      ...overrides,
    },
  };
}

describe('Workbench mixer, mic alerts, and in-place OBS repair', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    HTMLDialogElement.prototype.showModal ??= function () {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.show ??= function () {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close ??= function () {
      this.removeAttribute('open');
    };
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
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
    vi.restoreAllMocks();
  });

  function render(element: React.ReactElement) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(element);
    });
    return container;
  }

  it('renders compact Mixer in desktop mix (3 channels) and independent (4 channels) modes with mic mute highlight', () => {
    const update = vi.fn(async () => ({ ok: true as const }));
    const desktopMixer: MixerState = {
      state: makeMixerStatus({
        microphone: { control: 'available', name: '麦克风', volume: 0.85, muted: true },
        game: { control: 'available', name: '桌面混音', volume: 0.65, muted: false },
        remoteCommentary: { control: 'unbound', name: '其他解说', volume: null, muted: null },
      }),
      busy: false,
      error: '',
      update,
    };
    const el = render(<Mixer compact mixer={desktopMixer} />);
    const titles = [...el.querySelectorAll('.audio-mixer__title strong')].map((n) => n.textContent);
    expect(titles).toEqual(['麦克风', '桌面混音', 'BGM']);
    expect(el.querySelector('.audio-mixer__title strong')?.getAttribute('data-muted')).toBe('true');
    expect(el.querySelector('.audio-mixer__mute-icon')?.getAttribute('data-muted')).toBe('true');

    const independentMixer: MixerState = {
      state: makeMixerStatus({
        music: { control: 'unbound', name: '音乐', volume: null, muted: null },
      }),
      busy: false,
      error: '',
      update,
    };
    act(() => {
      root?.render(<Mixer compact mixer={independentMixer} />);
    });
    const indTitles = [...el.querySelectorAll('.audio-mixer__title strong')].map(
      (n) => n.textContent,
    );
    expect(indTitles).toEqual(['麦克风', '游戏声音', '其他解说', 'BGM']);
    const sliders = [...el.querySelectorAll('input[type="range"]')] as HTMLInputElement[];
    expect(sliders[3]?.disabled).toBe(true);
  });

  it('shows non-blocking pre-stream confirmation when mic is muted or unavailable', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/local/v1/obs/outputs') {
        return new Response(
          JSON.stringify({
            preparation: null,
            stream: { active: false, phase: 'idle', pending: null, revision: 's1' },
            record: { active: false, phase: 'idle', pending: null, revision: 'r1' },
          }),
          { status: 200 },
        );
      }
      if (url === '/operator/obs/output') {
        return new Response(
          JSON.stringify({
            outputs: {
              preparation: null,
              stream: { active: true, phase: 'active', pending: null, revision: 's2' },
              record: { active: false, phase: 'idle', pending: null, revision: 'r1' },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onUnmute = vi.fn(async () => ({ ok: true as const }));
    const el = render(
      <ObsOutputControls
        onError={() => {}}
        connected
        startWarning={null}
        audioRepair={null}
        microphone={{ control: 'available', name: '麦克风', volume: 0.8, muted: true }}
        onUnmuteMicrophone={onUnmute}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const streamBtn = el.querySelector('button[aria-label="开始直播"]') as HTMLButtonElement;
    expect(streamBtn).toBeTruthy();
    await act(async () => {
      streamBtn.click();
    });

    expect(el.textContent).toContain('麦克风当前已静音');
    expect(el.textContent).toContain('解除静音并开播');
    expect(el.textContent).toContain('保持静音继续开播');

    const unmuteAndGo = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === '解除静音并开播',
    ) as HTMLButtonElement;
    await act(async () => {
      unmuteAndGo.click();
      await Promise.resolve();
    });
    expect(onUnmute).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(([u]) => u === '/operator/obs/output')).toBe(true);

    // Unavailable mic shows '仍然开始直播'
    await act(async () => {
      root?.unmount();
    });
    root = createRoot(container!);
    act(() => {
      root?.render(
        <ObsOutputControls
          onError={() => {}}
          connected
          startWarning={null}
          audioRepair={null}
          microphone={{ control: 'unbound', name: '麦克风', volume: null, muted: null }}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const streamBtn2 = el.querySelector('button[aria-label="开始直播"]') as HTMLButtonElement;
    await act(async () => {
      streamBtn2.click();
    });
    expect(el.textContent).toContain('麦克风当前不可用');
    expect(el.textContent).toContain('仍然开始直播');
  });

  it('renders 现场控制 with single mixer poll, clickable mic mute alert, and in-place OBS repair', async () => {
    let mixerPollCount = 0;
    const mixerCalls: unknown[] = [];
    const ensureCalls: unknown[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/local/v1/mixer') {
        mixerPollCount++;
        return new Response(
          JSON.stringify(
            makeMixerStatus({
              microphone: { control: 'available', name: '麦克风', volume: 0.8, muted: true },
              game: { control: 'available', name: '桌面混音', volume: 0.7, muted: false },
            }),
          ),
          { status: 200 },
        );
      }
      if (url === '/operator/mixer') {
        mixerCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ status: 'confirmed' }), { status: 200 });
      }
      if (url === '/local/v1/obs') {
        return new Response(
          JSON.stringify({
            connection: 'connected',
            currentScene: null,
            port: 4455,
            sceneAligned: false,
            streaming: false,
            recording: false,
            passwordConfigured: false,
            video: null,
            findings: [{ code: 'scene_missing', message: '赛前等待 场景缺失。' }],
            readiness: {
              ready: false,
              reason: '赛前等待 场景缺失。',
              blockingFindings: [{ code: 'scene_missing', message: '赛前等待 场景缺失。' }],
              warnings: [],
            },
          }),
          { status: 200 },
        );
      }
      if (url === '/local/v1/orchestration') {
        return new Response(JSON.stringify({ status: { connected: false } }), { status: 200 });
      }
      if (url === '/local/v1/production') {
        return new Response(JSON.stringify({ mode: 'live', revision: 'prod-1' }), { status: 200 });
      }
      if (url === '/operator/obs/ensure') {
        ensureCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ findings: [] }), { status: 200 });
      }
      if (url === '/local/v1/obs/outputs') {
        return new Response(
          JSON.stringify({
            preparation: null,
            stream: { active: false, phase: 'idle', pending: null, revision: 's1' },
            record: { active: false, phase: 'idle', pending: null, revision: 'r1' },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const el = render(<WorkspaceDock />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(mixerPollCount).toBe(1);
    expect(el.querySelector('section[aria-label="现场控制"]')).toBeTruthy();
    expect(el.textContent).toContain('麦克风已静音');
    expect(el.textContent).toContain('赛前等待 场景缺失。');

    const micBtn = el.querySelector('.workspace-mic-muted') as HTMLButtonElement;
    await act(async () => {
      micBtn.click();
      await Promise.resolve();
    });
    expect(mixerCalls[0]).toMatchObject({ channel: 'microphone', muted: false });

    const repairBtn = [...el.querySelectorAll('.workspace-obs-repair button')].find(
      (b) => b.textContent === '一键修复',
    ) as HTMLButtonElement;
    expect(repairBtn.disabled).toBe(false);
    await act(async () => {
      repairBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ensureCalls).toHaveLength(1);
    expect(el.textContent).toContain('OBS 场景已就绪，可以开始制作');
  });

  it('blocks streaming when unmute fails and supports retry', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/local/v1/obs/outputs') {
        return new Response(
          JSON.stringify({
            preparation: null,
            stream: { active: false, phase: 'idle', pending: null, revision: 's1' },
            record: { active: false, phase: 'idle', pending: null, revision: 'r1' },
          }),
          { status: 200 },
        );
      }
      if (url === '/operator/obs/output') {
        return new Response(
          JSON.stringify({
            ok: true,
            outputs: {
              preparation: null,
              stream: { active: true, phase: 'active', pending: null, revision: 's2' },
              record: { active: false, phase: 'idle', pending: null, revision: 'r1' },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onUnmute = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, message: '已有音频操作正在进行，请稍候重试。' })
      .mockResolvedValueOnce({ ok: true });

    const el = render(
      <ObsOutputControls
        onError={() => {}}
        connected
        startWarning={null}
        audioRepair={null}
        microphone={{ control: 'available', name: '麦克风', volume: 0.8, muted: true }}
        onUnmuteMicrophone={onUnmute}
      />,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const streamBtn = el.querySelector('button[aria-label="开始直播"]') as HTMLButtonElement;
    await act(async () => {
      streamBtn.click();
    });

    const unmuteAndGo = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === '解除静音并开播',
    ) as HTMLButtonElement;
    await act(async () => {
      unmuteAndGo.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onUnmute).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some(([u]) => u === '/operator/obs/output')).toBe(false);
    expect(el.textContent).toContain('已有音频操作正在进行，请稍候重试。');
    expect(el.textContent).toContain('保持静音继续开播');

    const retryBtn = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === '重试',
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onUnmute).toHaveBeenCalledTimes(2);
    const outputCalls = fetchMock.mock.calls.filter(([u]) => u === '/operator/obs/output');
    expect(outputCalls).toHaveLength(1);
  });

  it('shows blocking findings on HTTP 200 and supports live repair confirmation', async () => {
    const ensureCalls: unknown[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/local/v1/mixer') {
        return new Response(JSON.stringify(makeMixerStatus()), { status: 200 });
      }
      if (url === '/local/v1/obs') {
        return new Response(
          JSON.stringify({
            connection: 'connected',
            currentScene: '游戏画面',
            expectedScene: '游戏画面',
            port: 4455,
            sceneAligned: true,
            streaming: true,
            recording: false,
            passwordConfigured: false,
            video: null,
            findings: [{ code: 'video_settings', message: 'OBS 分辨率与 1920×1080 不一致。' }],
            readiness: {
              ready: false,
              reason: 'OBS 分辨率与 1920×1080 不一致。',
              blockingFindings: [
                { code: 'video_settings', message: 'OBS 分辨率与 1920×1080 不一致。' },
              ],
              warnings: [],
            },
          }),
          { status: 200 },
        );
      }
      if (url === '/local/v1/orchestration') {
        return new Response(JSON.stringify({ status: { connected: false } }), { status: 200 });
      }
      if (url === '/local/v1/production') {
        return new Response(JSON.stringify({ mode: 'live', revision: 'prod-1' }), { status: 200 });
      }
      if (url === '/operator/obs/ensure') {
        ensureCalls.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            ok: true,
            findings: [{ code: 'video_settings', message: 'OBS 分辨率与 1920×1080 不一致。' }],
            blockingFindings: [
              { code: 'video_settings', message: 'OBS 分辨率与 1920×1080 不一致。' },
            ],
            warnings: [],
          }),
          { status: 200 },
        );
      }
      if (url === '/local/v1/obs/outputs') {
        return new Response(
          JSON.stringify({
            preparation: null,
            stream: { active: true, phase: 'active', pending: null, revision: 's1' },
            record: { active: false, phase: 'idle', pending: null, revision: 'r1' },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const el = render(<WorkspaceDock />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const repairBtn = [...el.querySelectorAll('.workspace-obs-repair button')].find(
      (b) => b.textContent === '一键修复',
    ) as HTMLButtonElement;
    expect(repairBtn.disabled).toBe(false);

    await act(async () => {
      repairBtn.click();
    });
    expect(el.textContent).toContain('确认播中修复 OBS 场景？');
    expect(ensureCalls).toHaveLength(0);

    const confirmBtn = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === '确认播中修复',
    ) as HTMLButtonElement;
    await act(async () => {
      confirmBtn.click();
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(ensureCalls).toHaveLength(1);
    expect(el.textContent).not.toContain('OBS 场景已就绪');
    expect(el.textContent).toContain('OBS 分辨率与 1920×1080 不一致。');
  });
});
