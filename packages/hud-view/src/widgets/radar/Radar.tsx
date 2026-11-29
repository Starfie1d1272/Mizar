import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  checkMapAssetCompatibility,
  loadAssetProvider,
  type RadarAssetProvider,
} from '@cs2-toolkit/assets';
import { getMap, resolveSnapshot } from '@cs2-toolkit/game-data';
import {
  broadcastTheme,
  cleanTheme,
  createRadarMapInfo,
  resolveTheme,
  type RadarDiagnostic,
  type RadarFrameRenderedInfo,
  type RadarStatus,
  type RadarViewSource,
} from '@cs2-toolkit/radar';
import { RadarView, useRealtimeRadarSource } from '@cs2-toolkit/radar/react';
import type { RadarSnapshot } from '@mizar/protocol/radar';
import { useAssetUrl } from '../../assets.js';
import { hudDesignForVariant } from '../../hud-design.js';
import type { RadarHudWidgetRendererProps } from '../../hud-renderer-registry.js';
import { toRadarViewFrame } from './adapter.js';
import './radar.css';

const REALTIME_GAME_DATA_SNAPSHOT = resolveSnapshot({
  mode: 'realtime',
  allowRealtimeFallback: true,
}).snapshot;

function resolveRadarMapInfo(mapId: string) {
  if (!REALTIME_GAME_DATA_SNAPSHOT) return null;
  const mapDef = getMap(REALTIME_GAME_DATA_SNAPSHOT, mapId);
  return mapDef ? createRadarMapInfo(mapDef) : null;
}

export function useRadarAssetProvider(): RadarAssetProvider | null {
  const resolveAssetUrl = useAssetUrl();
  const manifestUrl = resolveAssetUrl('/assets/cs2-radar/manifest.json');
  const baseUrl = manifestUrl.replace(/\/manifest\.json(?:\?.*)?$/, '');
  const [provider, setProvider] = useState<RadarAssetProvider | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadAssetProvider({ baseUrl })
      .then((resolved) => {
        if (!cancelled) setProvider(resolved);
      })
      .catch(() => {
        if (!cancelled) setProvider(null);
      });
    return () => {
      cancelled = true;
    };
  }, [baseUrl]);

  return provider;
}

interface RadarColors {
  readonly ct: string;
  readonly t: string;
  readonly bombCarrier: string;
}

const DEFAULT_RADAR_COLORS: RadarColors = {
  ct: '#6aa8ff',
  t: '#f2bd4f',
  bombCarrier: '#f06f6f',
};

function readRadarColors(element: HTMLElement | null): RadarColors {
  if (!element || typeof getComputedStyle !== 'function') return DEFAULT_RADAR_COLORS;
  const style = getComputedStyle(element);
  return {
    ct: style.getPropertyValue('--mizar-side-ct').trim() || DEFAULT_RADAR_COLORS.ct,
    t: style.getPropertyValue('--mizar-side-t').trim() || DEFAULT_RADAR_COLORS.t,
    bombCarrier:
      style.getPropertyValue('--mizar-hud-objective-bomb').trim() ||
      DEFAULT_RADAR_COLORS.bombCarrier,
  };
}

export interface RadarProps {
  readonly appearance?: 'default' | 'shanghai' | 'esl';
  readonly source?: RadarViewSource | undefined;
  readonly snapshot?: RadarSnapshot | null | undefined;
  readonly staticFrame?: boolean | undefined;
  readonly zoomMode?: 'full-map' | 'auto' | undefined;
  readonly presentationRevision?: number | undefined;
}

export function Radar({
  source,
  staticFrame = false,
  snapshot,
  zoomMode,
  presentationRevision,
  appearance = 'default',
}: RadarProps) {
  const resolveAssetUrl = useAssetUrl();
  const assetProvider = useRadarAssetProvider();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [colors, setColors] = useState<RadarColors>(DEFAULT_RADAR_COLORS);
  const [eslFontVersion, setEslFontVersion] = useState(0);
  const drawnSequenceRef = useRef<number | null>(null);
  const diagnosticRef = useRef<string>('none');

  const frame = useMemo(() => toRadarViewFrame(snapshot ?? null), [snapshot]);

  const subscribedMapId = useSyncExternalStore(
    useCallback((onStoreChange) => (source ? source.subscribe(onStoreChange) : () => {}), [source]),
    () => (source ? (source.getSnapshot()?.mapId ?? null) : null),
    () => null,
  );
  const activeMapId = source ? subscribedMapId : (frame?.mapId ?? null);

  const renderSource = useRealtimeRadarSource({
    source: source ?? null,
    ...(source ? {} : { frame }),
    autoZoom: zoomMode === 'auto',
    revision: presentationRevision ?? null,
    resolveMap: resolveRadarMapInfo,
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const updateColors = () => setColors(readRadarColors(host));
    const rafId =
      typeof requestAnimationFrame === 'function' ? requestAnimationFrame(updateColors) : 0;
    if (typeof MutationObserver === 'undefined') {
      return rafId ? () => cancelAnimationFrame(rafId) : undefined;
    }
    const observer = new MutationObserver(updateColors);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class', 'data-hud-design'],
    });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [appearance]);

  useEffect(() => {
    if (appearance !== 'esl' || typeof document === 'undefined' || !document.fonts) {
      return undefined;
    }
    const eslFonts = document.fonts;
    let cancelled = false;
    let bundledLegend: FontFace | null = null;
    if (!Array.from(eslFonts).some((face) => face.family === 'ESLLegend')) {
      bundledLegend = new FontFace(
        'Mizar Radar Legend',
        `url(${JSON.stringify(resolveAssetUrl('/brand/fonts/esl/legend-bold.woff2'))})`,
        { weight: '900' },
      );
      eslFonts.add(bundledLegend);
    }
    void (bundledLegend?.load() ?? eslFonts.load('900 48px ESLLegend')).then(() => {
      if (!cancelled) setEslFontVersion((version) => version + 1);
    });
    return () => {
      cancelled = true;
      if (bundledLegend) eslFonts.delete(bundledLegend);
    };
  }, [appearance, resolveAssetUrl]);

  const theme = useMemo(() => {
    const colorOverrides = {
      ct: colors.ct,
      t: colors.t,
      bombCarrier: colors.bombCarrier,
    };
    if (appearance === 'shanghai') {
      return resolveTheme({ colors: colorOverrides }, broadcastTheme);
    }
    if (appearance === 'esl') {
      void eslFontVersion;
      return resolveTheme(
        {
          id: 'esl',
          layout: 'canonical',
          siteBadges: false,
          colors: colorOverrides,
          typography: {
            playerFont: '900 48px ESLLegend, "Mizar Radar Legend", SourceHanSans, sans-serif',
          },
          artwork: {
            filter: 'none',
            singleAlpha: 1,
          },
        },
        cleanTheme,
      );
    }
    return resolveTheme({ colors: colorOverrides }, cleanTheme);
  }, [appearance, colors, eslFontVersion]);

  const verifiedAssets = useMemo(() => {
    if (!activeMapId || !assetProvider || !REALTIME_GAME_DATA_SNAPSHOT) return null;
    const mapDef = getMap(REALTIME_GAME_DATA_SNAPSHOT, activeMapId);
    if (!mapDef) return null;
    const compat = checkMapAssetCompatibility(mapDef, assetProvider);
    return compat.compatible ? compat.verifiedAssets : null;
  }, [activeMapId, assetProvider]);

  const syncCanvasAttributes = useCallback(() => {
    const canvas = hostRef.current?.querySelector('canvas');
    if (!canvas) return;
    canvas.dataset.radarSource = source ? 'client' : 'snapshot';
    canvas.dataset.radarStatic = String(staticFrame);
    canvas.dataset.radarPaused = 'false';
    canvas.dataset.radarDrawnSequence =
      drawnSequenceRef.current !== null ? String(drawnSequenceRef.current) : '';
    canvas.dataset.radarDiagnostic = diagnosticRef.current;
  }, [source, staticFrame]);

  useEffect(() => {
    syncCanvasAttributes();
  }, [syncCanvasAttributes]);

  const handleFrameRendered = useCallback(
    (info: RadarFrameRenderedInfo) => {
      drawnSequenceRef.current = info.sampleSequence ?? info.sequence;
      syncCanvasAttributes();
    },
    [syncCanvasAttributes],
  );

  const handleStatusChange = useCallback(
    (status: RadarStatus) => {
      if (status === 'ready') diagnosticRef.current = 'none';
      syncCanvasAttributes();
    },
    [syncCanvasAttributes],
  );

  const handleDiagnostic = useCallback(
    (diagnostic: RadarDiagnostic) => {
      diagnosticRef.current = diagnostic.code;
      syncCanvasAttributes();
    },
    [syncCanvasAttributes],
  );

  return (
    <div ref={hostRef} style={{ display: 'contents' }}>
      <RadarView
        source={renderSource}
        assetProvider={assetProvider}
        verifiedAssets={verifiedAssets}
        theme={theme}
        staticFrame={staticFrame}
        className="mizar-radar-view radar"
        ariaLabel="比赛雷达"
        onFrameRendered={handleFrameRendered}
        onStatusChange={handleStatusChange}
        onDiagnostic={handleDiagnostic}
      />
    </div>
  );
}

export function RadarWidget({
  radarSource,
  staticFrame,
  radarSnapshot,
  settings,
  presentationRevision,
}: RadarHudWidgetRendererProps) {
  return (
    <Radar
      staticFrame={staticFrame}
      appearance={
        hudDesignForVariant(settings.variant) === 'perfectworld'
          ? 'shanghai'
          : hudDesignForVariant(settings.variant) === 'esl'
            ? 'esl'
            : 'default'
      }
      source={radarSource}
      snapshot={radarSnapshot}
      presentationRevision={presentationRevision}
      zoomMode={settings.settings.zoomMode === 'auto' ? 'auto' : 'full-map'}
    />
  );
}
