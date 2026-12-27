import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { BroadcastProfile } from '@mizar/broadcast-config';
import { getBuiltinResolvedPreset, resolveHudPreset } from '@mizar/hud-config';
import {
  pulseBackgroundUrl,
  pulseTokenStyle,
  supportsProgramScene,
} from '../../api/broadcast-display';
import { PROGRAM_SCENES, type ProgramSceneId } from '@mizar/protocol/program-scenes';
import { ProgramView } from '@mizar/hud-view';
import { bpPreviewSnapshot } from '../bp/preview';
import { HudCanvasPreview } from '../operator/HudCanvasPreview';
import { getHudEditorFixture } from '../program/fixtures';
import { radarSnapshotForProgramFixture } from '../program/fixtures/radar-fixtures';
import { presentationPreview, programPreviewSnapshot } from '../program/presentation-preview';
import { Select } from '../../ui';
import '../operator/hud-console.css';

const motionQuery = '(prefers-reduced-motion: reduce)';
const subscribeMotion = (notify: () => void) => {
  const query = window.matchMedia(motionQuery);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const readReducedMotion = () => window.matchMedia(motionQuery).matches;

/** Read saved visual modules only; no device or active-configuration operation is needed. */
export function PresetVisualPreview({
  profile,
  mode = 'preset',
  staticFrame = false,
}: {
  profile: Pick<BroadcastProfile, 'hud' | 'program'>;
  mode?: 'preset' | 'hud' | 'program';
  staticFrame?: boolean;
}) {
  const [scene, setScene] = useState<ProgramSceneId>(mode === 'program' ? 'waiting' : 'gameplay');
  const reducedMotion = useSyncExternalStore(subscribeMotion, readReducedMotion, () => false);
  const visuals = useMemo(() => {
    const { hud, program } = profile;
    let resolvedHud = null;
    if ('preset' in hud) {
      try {
        resolvedHud = {
          config: resolveHudPreset(hud.preset, hud.layout, hud.theme),
          overlays: hud.overlays,
          accent: hud.accent,
        };
      } catch {
        // Other scenes can still be previewed when the HUD is unavailable.
      }
    }
    return { hud: resolvedHud, program };
  }, [profile]);
  const backgroundUrl = visuals.program
    ? pulseBackgroundUrl(visuals.program)?.replace(
        '/local/v1/broadcast-assets',
        '/operator/broadcast-profiles/asset',
      )
    : null;
  const sceneStyle = pulseTokenStyle(visuals.program);
  const previewStyle =
    sceneStyle && backgroundUrl
      ? { ...sceneStyle, '--pulse-background-image': `url("${backgroundUrl}")` }
      : (sceneStyle ?? undefined);
  const [backgroundStatus, setBackgroundStatus] = useState<{ url: string; ready: boolean } | null>(
    null,
  );
  useEffect(() => {
    if (!backgroundUrl) return;
    let active = true;
    setBackgroundStatus(null);
    void fetch(backgroundUrl)
      .then((response) => {
        if (active)
          setBackgroundStatus({
            url: backgroundUrl,
            ready: response.ok && !!response.headers.get('content-type')?.startsWith('image/'),
          });
      })
      .catch(() => {
        if (active) setBackgroundStatus({ url: backgroundUrl, ready: false });
      });
    return () => {
      active = false;
    };
  }, [backgroundUrl]);
  const fixture = useMemo(() => getHudEditorFixture('epl-live'), []);
  const radar = useMemo(() => radarSnapshotForProgramFixture('epl-live'), []);
  const supported =
    scene === 'gameplay'
      ? visuals.hud !== null
      : visuals.program !== null && supportsProgramScene(visuals.program, scene);

  return (
    <section
      className="resource-library__preview"
      aria-label="方案画面预览"
      data-static-preview={staticFrame}
    >
      <div className="resource-library__preview-heading" hidden={staticFrame}>
        <div>
          <h3>画面预览</h3>
          <p>模拟画面 · 示例比赛数据</p>
        </div>
        <Select
          label="节目场景"
          value={scene}
          onChange={(event) => setScene(event.currentTarget.value as ProgramSceneId)}
        >
          {PROGRAM_SCENES.filter(
            (item) =>
              mode === 'preset' ||
              (mode === 'hud' ? item.id === 'gameplay' : item.id !== 'gameplay'),
          ).map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </Select>
      </div>
      {scene === 'gameplay' && (!visuals.hud || !fixture) ? (
        <p>画面配置暂不可预览。</p>
      ) : scene !== 'gameplay' && backgroundUrl && backgroundStatus?.url !== backgroundUrl ? (
        <p>正在读取场景背景。</p>
      ) : scene !== 'gameplay' && backgroundUrl && !backgroundStatus?.ready ? (
        <p>场景背景不可用，请重新导入或恢复资源。</p>
      ) : !supported ? (
        <p>
          {visuals.program &&
          Object.keys(visuals.program.assets).some((name) => name !== 'pulse.background')
            ? `不支持的场景图片槽：${Object.keys(visuals.program.assets)
                .filter((name) => name !== 'pulse.background')
                .join('、')}。`
            : visuals.program && pulseTokenStyle(visuals.program) === null
              ? '场景颜色包含不支持的字段或无效颜色，请检查资源。'
              : '此场景暂不支持预览。'}
        </p>
      ) : (
        <div className="resource-library__preview-frame" aria-label="示例画面" data-scene={scene}>
          {scene === 'gameplay' ? (
            <HudCanvasPreview
              staticFrame={staticFrame}
              resolvedPreset={visuals.hud!.config}
              overlays={visuals.hud!.overlays}
              accent={visuals.hud!.accent}
              snapshot={fixture!}
              radarSnapshot={radar}
              mapBackground
              connectionState="live"
              liveSource={false}
              editorMode="preview"
              editorInteractive={false}
              selectedWidgetId={null}
              showGrid={false}
              showCenter={false}
              showSafeArea={false}
            />
          ) : (
            <div className="resource-library__preview-canvas">
              {scene === 'bp' ? (
                <ProgramView
                  kind="bp"
                  sceneStyle={previewStyle}
                  snapshot={bpPreviewSnapshot}
                  animate={false}
                  compact={false}
                />
              ) : (
                <ProgramView
                  kind="scene"
                  sceneStyle={previewStyle}
                  sceneId={scene}
                  data={presentationPreview(scene, null)}
                  snapshot={programPreviewSnapshot(scene, null)}
                  scenes={null}
                  resolvedPreset={visuals.hud?.config ?? getBuiltinResolvedPreset()}
                  overlays={visuals.hud?.overlays}
                  accent={visuals.hud?.accent}
                  preview
                  shortIntro={false}
                  previewBackground={!backgroundUrl}
                  reducedMotion={staticFrame || reducedMotion}
                />
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
