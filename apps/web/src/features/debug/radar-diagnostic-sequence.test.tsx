// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RadarFrameRenderedInfo } from '@cs2-toolkit/radar';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = vi.hoisted(() => ({
  renderedInfos: [] as RadarFrameRenderedInfo[],
}));

vi.mock('@cs2-toolkit/assets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cs2-toolkit/assets')>();
  return {
    ...actual,
    loadAssetProvider: vi.fn().mockResolvedValue(null),
  };
});

vi.mock('@cs2-toolkit/radar/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cs2-toolkit/radar/react')>();
  return {
    ...actual,
    RadarView: ({
      onFrameRendered,
      className,
    }: {
      readonly onFrameRendered?: (info: RadarFrameRenderedInfo) => void;
      readonly className?: string;
    }) => {
      useEffect(() => {
        for (const info of mockState.renderedInfos) {
          onFrameRendered?.(info);
        }
      }, [onFrameRendered]);
      return <canvas className={className} />;
    },
  };
});

import { Radar } from '@mizar/hud-view';

describe('Radar diagnostic sequence attribute', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockState.renderedInfos = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('prefers sampleSequence over sequence when updating data-radar-drawn-sequence', async () => {
    mockState.renderedInfos = [{ sequence: 42, sampleSequence: 7, mapId: 'de_mirage' }];

    await act(async () => {
      root.render(<Radar />);
    });

    const canvas = container.querySelector('canvas');
    expect(canvas?.dataset.radarDrawnSequence).toBe('7');
  });

  it('falls back to sequence when sampleSequence is null', async () => {
    mockState.renderedInfos = [{ sequence: 42, sampleSequence: null, mapId: 'de_mirage' }];

    await act(async () => {
      root.render(<Radar />);
    });

    const canvas = container.querySelector('canvas');
    expect(canvas?.dataset.radarDrawnSequence).toBe('42');
  });
});
