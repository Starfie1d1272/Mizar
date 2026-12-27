// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ObsSettings } from '../preparation/ObsSettings';
import { ObsOutputControls } from './ObsOutputControls';
import { WorkspaceDock } from '../../pages/WorkspacePage';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.showModal ??= function () {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close ??= function () {
    this.removeAttribute('open');
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(node: React.ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(node);
  });
  return container;
}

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

describe('Stage 1 OBS & finish UX', () => {
  it('warns in ObsOutputControls when streamDestination is unconfigured and idle', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/local/v1/obs/outputs') {
          return new Response(
            JSON.stringify({
              streamDestination: 'unconfigured',
              preparation: null,
              stream: { active: false, phase: 'idle', pending: null, revision: 's1' },
              record: { active: false, phase: 'idle', pending: null, revision: 'r1' },
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const el = render(<ObsOutputControls onError={() => {}} connected startWarning={null} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(el.textContent).toContain('OBS 尚未配置推流地址');
  });

  it.each([
    ['aborts finish if stopping the selected output fails', false],
    ['requires fresh confirmation and retains both stop selections after OBS restarts', true],
  ] as const)('%s', async (_, restartOutputs) => {
    let failStop = false;
    let restarted = false;
    let readRestarted = false;
    const stopCalls: unknown[] = [];
    const finishCalls: unknown[] = [];
    const stopped = { stream: false, record: false };
    const outputs = () => ({
      streamDestination: 'configured',
      preparation: null,
      stream: {
        active: !stopped.stream,
        ownedBySession: !restarted && !stopped.stream,
        phase: stopped.stream ? 'idle' : 'active',
        pending: null,
        revision: stopped.stream ? 's-stopped' : restarted ? 's2' : 's1',
      },
      record: {
        active: !stopped.record,
        ownedBySession: false,
        phase: stopped.record ? 'idle' : 'active',
        pending: null,
        revision: stopped.record ? 'r-stopped' : restarted ? 'r2' : 'r1',
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/local/v1/obs/outputs') {
          readRestarted = restarted;
          return new Response(JSON.stringify(outputs()), { status: 200 });
        }
        if (url === '/local/v1/mixer') {
          return new Response(
            JSON.stringify({
              revision: 'm1',
              connected: true,
              mode: 'desktop',
              channels: {
                microphone: { control: 'available', name: '麦克风', volume: 0.8, muted: false },
                game: { control: 'available', name: '游戏声音', volume: 0.7, muted: false },
                remoteCommentary: {
                  control: 'hidden',
                  name: '其他解说',
                  volume: null,
                  muted: null,
                },
                bgm: { control: 'available', name: 'BGM', volume: 0.5, muted: false },
              },
            }),
            { status: 200 },
          );
        }
        if (url === '/local/v1/orchestration') {
          return new Response(JSON.stringify({ status: { connected: false } }), { status: 200 });
        }
        if (url === '/local/v1/production') {
          return new Response(JSON.stringify({ mode: 'live', revision: 'prod-1' }), {
            status: 200,
          });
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
              recording: true,
              passwordConfigured: false,
              video: null,
              findings: [],
            }),
            { status: 200 },
          );
        }
        if (url === '/operator/production') {
          const request = JSON.parse(String(init?.body)) as {
            action: string;
            expectedRevision: string;
            outputIntent: {
              expectedRevision: string;
              stream: { stop: boolean; revision: string | null };
              record: { stop: boolean; revision: string | null };
            };
          };
          const intent = request.outputIntent;
          expect(intent.expectedRevision).toBe('prod-1');
          for (const output of ['stream', 'record'] as const) {
            const command = intent[output];
            if (!command.stop) continue;
            stopCalls.push({ output, action: 'stop', expectedRevision: command.revision });
            if (failStop) {
              return new Response(JSON.stringify({ message: '停止直播失败，请重试。' }), {
                status: 500,
              });
            }
            stopped[output] = true;
          }
          finishCalls.push(request);
          return new Response(JSON.stringify({ mode: 'preparation', revision: 'prod-2' }), {
            status: 200,
          });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const el = render(<WorkspaceDock />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const exitBtn = el.querySelector('button.workspace-exit') as HTMLButtonElement;
    await act(async () => {
      exitBtn.click();
    });

    const checkboxes = [...el.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0]!.checked).toBe(true);
    expect(checkboxes[1]!.checked).toBe(false);
    expect(el.textContent).toContain('同时停止当前录像（由 OBS 外部启动）');

    const confirmBtn = el.querySelector('button.workspace-exit-confirm') as HTMLButtonElement;
    expect(confirmBtn.textContent).toBe('下播并结束制作');

    if (restartOutputs) {
      await act(async () => checkboxes[1]!.click());
      expect(checkboxes[1]!.checked).toBe(true);
      restarted = true;
      await act(async () => {
        await vi.waitFor(() => expect(readRestarted).toBe(true), { timeout: 2000 });
      });
      expect(checkboxes.map(({ checked }) => checked)).toEqual([true, true]);
      expect(confirmBtn.textContent).toBe('重新确认 OBS 输出');
      await act(async () => confirmBtn.click());
      expect(stopCalls).toEqual([]);
      expect(finishCalls).toHaveLength(0);
      expect(confirmBtn.textContent).toBe('下播并结束制作');

      await act(async () => confirmBtn.click());
      expect(stopCalls).toEqual([
        { output: 'stream', action: 'stop', expectedRevision: 's2' },
        { output: 'record', action: 'stop', expectedRevision: 'r2' },
      ]);
      expect(finishCalls).toHaveLength(1);
      return;
    }

    // Case 1: stop fails -> abort finish
    failStop = true;
    await act(async () => {
      confirmBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(stopCalls).toHaveLength(1);
    expect(finishCalls).toHaveLength(0);
    expect(el.textContent).toContain('停止直播失败，请重试。');

    // Case 2: stop succeeds -> finish runs
    failStop = false;
    await act(async () => {
      confirmBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(stopCalls).toHaveLength(2);
    expect(stopCalls[1]).toEqual({ output: 'stream', action: 'stop', expectedRevision: 's1' });
    expect(finishCalls).toHaveLength(1);
  });

  it('allows resetting Mizar default scenes in ObsSettings even while streaming and recording, without technical details', async () => {
    const resetCalls: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/local/v1/obs') {
          return new Response(
            JSON.stringify({
              connection: 'connected',
              currentScene: '游戏画面',
              expectedScene: '游戏画面',
              port: 4455,
              sceneAligned: true,
              streaming: true,
              recording: true,
              passwordConfigured: false,
              video: null,
              findings: [{ code: 'scene_missing', message: '赛前等待 场景缺失。' }],
              preparationTask: null,
            }),
            { status: 200 },
          );
        }
        if (url === '/local/v1/production') {
          return new Response(JSON.stringify({ mode: 'preparation', revision: 'prod-1' }), {
            status: 200,
          });
        }
        if (url === '/operator/obs/reset') {
          resetCalls.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ findings: [] }), { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const el = render(<ObsSettings />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(el.textContent).not.toContain('技术详情');
    expect(el.textContent).not.toContain('归属记录');

    const resetBtn = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === '重置 Mizar 默认场景',
    ) as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    expect(resetBtn.disabled).toBe(false);

    await act(async () => {
      resetBtn.click();
    });
    expect(el.textContent).toContain('将清空「Mizar 制播」场景集合内的自定义来源并恢复默认配置。');

    const confirmReset = [...el.querySelectorAll('button')].find(
      (b) => b.textContent === '确认重置',
    ) as HTMLButtonElement;
    await act(async () => {
      confirmReset.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(resetCalls).toHaveLength(1);
    expect(resetCalls[0]).toEqual({ expectedRevision: 'prod-1' });
  });
});
