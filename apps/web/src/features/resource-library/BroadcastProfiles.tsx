import { useState } from 'react';
import {
  broadcastProfileSchema,
  LEGACY_PROFILE_PACK_MAX_BYTES,
  type BroadcastActiveSnapshot,
  type BroadcastProfile,
  type ModuleKind,
} from '@mizar/broadcast-config';
import {
  getBuiltinLayouts,
  getBuiltinPresets,
  getBuiltinThemes,
  type HudPreset,
} from '@mizar/hud-config';
import { defaultMusicConfig, MUSIC_GROUPS } from '@mizar/protocol/music';
import { emptyOrchestrationPreset } from '@mizar/protocol/orchestration';
import { Button, Field, Panel, Select, StatusBanner, useConfirmation } from '../../ui';
import { useLocalRead } from '../../api/production-client';
import { openHudTool, saveLhm } from './profile-hud-actions';
import { localFile, type UploadedMusicTrack } from '../music/music-files';
import { CameraModuleEditor } from './CameraModuleEditor';
import { MusicModuleEditor } from './MusicModuleEditor';
import { PresetVisualPreview } from './PresetVisualPreview';

type View = {
  profiles: BroadcastProfile[];
  templates: BroadcastProfile[];
  live: BroadcastActiveSnapshot;
  failures: Partial<Record<ModuleKind, string>>;
  writable: boolean;
  migrationBlocked: boolean;
  assetMigrationBlocked?: boolean;
};
const tabs = { hud: 'HUD', program: '场景', music: '音乐', camera: '运镜' };
const colors = [
  ['pulse.white', '正文'],
  ['pulse.blue', '蓝色'],
  ['pulse.gold', '金色'],
  ['pulse.muted', '次要文字'],
  ['pulse.canvas', '画布'],
  ['pulse.shell', '面板'],
] as const;
const emptyCamera = () => ({
  format: 'mizar.camera-config' as const,
  version: 2 as const,
  name: '运镜配置',
  automaticEnabled: false,
  maps: [],
});
const emptyMusic = (): NonNullable<BroadcastProfile['music']> => {
  const base = defaultMusicConfig();
  const groups = Object.fromEntries(
    MUSIC_GROUPS.map((key) => [key, { ...base.groups[key], tracks: [] }]),
  );
  return broadcastProfileSchema.shape.music.parse({ version: 1, automaticEnabled: false, groups })!;
};
async function fetchProfile<T>(action: string, body: unknown, type = 'application/json') {
  const response = await fetch(`/operator/broadcast-profiles/${action}`, {
    method: 'POST',
    headers: { 'content-type': type },
    body: type === 'application/json' ? JSON.stringify(body) : (body as ArrayBuffer | Blob),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) {
    const result = (await response.json().catch(() => null)) as { message?: string } | null;
    throw new Error(result?.message ?? '操作未完成，请检查方案与素材后重试。');
  }
  return action === 'export' ? ((await response.blob()) as T) : ((await response.json()) as T);
}

function stockHud(preset: HudPreset, visual: BroadcastProfile['hud']): BroadcastProfile['hud'] {
  const layout = getBuiltinLayouts().find((item) => item.id === preset.layoutId)!;
  const theme = getBuiltinThemes().find((item) => item.id === preset.themeId)!;
  return {
    renderer: { kind: 'native', id: 'mizar.hud', apiVersion: 1 },
    preset,
    layout,
    theme,
    overlays:
      'overlays' in visual
        ? visual.overlays
        : {
            pause: { enabled: true, visual: 'legacy' },
            chat: { enabled: true, placement: 'auto' },
          },
    accent: { source: 'fixed', value: theme.brandColor },
  };
}

export function BroadcastProfiles({ query }: { query: string }) {
  const [refresh, setRefresh] = useState(0);
  const view = useLocalRead<View>('/local/v1/broadcast-profiles', 2000, refresh);
  const [selected, select] = useState(new URLSearchParams(window.location.search).get('resource'));
  const [draft, setDraft] = useState<BroadcastProfile | null>(null);
  const [tab, setTab] = useState<ModuleKind>('hud');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const confirm = useConfirmation();
  const current = view && [...view.profiles, ...view.templates].find((p) => p.id === selected);
  const editing = draft && draft.id === selected ? draft : null;
  const shown = editing ?? current;
  const isTemplate = view?.templates.some((template) => template.id === selected);
  const canWrite = Boolean(view?.writable && !busy && !isTemplate);
  const change = (patch: Partial<BroadcastProfile>) => {
    if (shown) setDraft({ ...shown, ...patch });
  };
  async function run(fn: () => Promise<void>) {
    setMessage(undefined);
    setBusy(true);
    try {
      await fn();
      setRefresh((value) => value + 1);
    } catch (error) {
      setMessage({ text: error instanceof Error ? error.message : '操作未完成。', error: true });
    } finally {
      setBusy(false);
    }
  }
  async function pick(id: string) {
    if (editing && !(await confirm.confirm('这份方案有未保存的修改。切换后不保留草稿，继续吗？')))
      return;
    select(id);
    setDraft(null);
  }
  async function save() {
    if (!editing) return;
    await run(async () => {
      await fetchProfile('save', { profile: editing, expectedRevision: editing.revision });
      setDraft(null);
      setMessage({ text: '方案已保存。当前播出保持不变。' });
    });
  }
  const importTracks = async (files: File[]) => {
    const tracks = await Promise.all(
      files.map((file) =>
        localFile<UploadedMusicTrack>('/operator/music/track', file, 'application/octet-stream'),
      ),
    );
    return tracks.map((entry) => entry.portable);
  };
  if (!view)
    return (
      <StatusBanner tone="warning">
        正在读取播出方案。若长期不可用，请检查本机制播服务。
      </StatusBanner>
    );
  const options = [...view.profiles, ...view.templates].filter((profile) =>
    profile.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  return (
    <>
      <div className="resource-library__preset-actions">
        <Button
          disabled={busy || !view.writable || !view.templates.length}
          onClick={() =>
            void run(async () => {
              if (editing && !(await confirm.confirm('放弃未保存的草稿并创建新方案？'))) return;
              const template = view.templates[0]!;
              const id = crypto.randomUUID();
              await fetchProfile('save', {
                profile: { ...template, id, revision: id, name: '新制播方案' },
                expectedRevision: null,
              });
              select(id);
              setDraft(null);
            })
          }
        >
          新建方案
        </Button>
        <Field
          label="导入 ZIP 或旧 .mizarpack"
          type="file"
          accept=".zip,.mizarpack"
          disabled={busy || !view.writable}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (!file) return;
            void run(async () => {
              if (file.size > LEGACY_PROFILE_PACK_MAX_BYTES) throw new Error('备份超过 512 MiB。');
              const imported = await fetchProfile<BroadcastProfile[]>(
                'import',
                file,
                'application/x-mizar-profile-zip',
              );
              if (!editing && imported[0]) select(imported[0].id);
              setMessage({ text: `已导入 ${imported.length} 份独立方案，当前播出保持不变。` });
            });
          }}
        />
      </div>
      {!view.writable && (
        <StatusBanner tone="warning">
          {view.assetMigrationBlocked
            ? '旧素材仍保留。请检查素材是否完整后重新打开 Mizar。'
            : view.migrationBlocked
              ? '旧运镜配置仍保留。请准备运镜工具后重新打开 Mizar。'
              : '正在确认新版启动后迁移旧方案。如果长时间无法保存，请重新打开 Mizar。'}
        </StatusBanner>
      )}
      {message && (
        <StatusBanner tone={message.error ? 'warning' : 'info'}>{message.text}</StatusBanner>
      )}
      <Select
        label="播出方案"
        value={shown?.id ?? ''}
        onChange={(event) => void pick(event.target.value)}
      >
        <option value="" disabled>
          选择方案
        </option>
        {options.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.name}
            {view.live.sourceProfile?.id === profile.id ? ' · 播出中' : ''}
            {view.templates.includes(profile) ? ' · 内置' : ''}
          </option>
        ))}
      </Select>
      {shown && (
        <Panel>
          <Field
            label="方案名称"
            disabled={!canWrite}
            value={shown.name}
            onChange={(event) => change({ name: event.target.value })}
          />
          <div className="resource-library__preset-actions">
            <Button
              disabled={!canWrite || !editing || !editing.name.trim()}
              onClick={() => void save()}
            >
              保存方案
            </Button>
            <Button
              disabled={!canWrite || Boolean(editing) || !current}
              onClick={() =>
                void run(async () => {
                  const result = await fetchProfile<{
                    applied: boolean;
                    failures: View['failures'];
                  }>('apply', {
                    id: shown.id,
                    revision: shown.revision,
                    activeRevision: view.live.revision,
                  });
                  const failed = (Object.keys(result.failures) as ModuleKind[]).map((kind) =>
                    result.failures[kind] === 'camera_busy'
                      ? '运镜正在使用'
                      : `${tabs[kind]}缺少依赖`,
                  );
                  setMessage(
                    result.applied
                      ? { text: '方案已应用。' }
                      : {
                          text: `${failed.join('、')}。这些项目继续使用原设置，其余已应用。`,
                          error: true,
                        },
                  );
                })
              }
            >
              应用方案
            </Button>
            <Button
              disabled={busy || !view.writable}
              onClick={() =>
                void run(async () => {
                  const id = crypto.randomUUID();
                  await fetchProfile('save', {
                    profile: {
                      ...shown,
                      id,
                      revision: id,
                      name: `${shown.name.slice(0, 110)}（副本）`,
                    },
                    expectedRevision: null,
                  });
                  select(id);
                  setDraft(null);
                })
              }
            >
              复制方案
            </Button>
            <Button
              disabled={busy || Boolean(editing)}
              onClick={() =>
                void run(async () => {
                  const blob = await fetchProfile<Blob>('export', {
                    id: shown.id,
                    revision: shown.revision,
                  });
                  const url = URL.createObjectURL(blob);
                  const link = document.createElement('a');
                  link.href = url;
                  link.download = `${shown.name.replace(/[\\/:*?"<>|]/g, '_')}.zip`;
                  link.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1500);
                })
              }
            >
              导出 ZIP
            </Button>
            <Button
              disabled={!canWrite || Boolean(editing)}
              onClick={() =>
                void run(async () => {
                  if (!(await confirm.confirm(`删除已保存的「${shown.name}」？当前播出不会改变。`)))
                    return;
                  await fetchProfile('delete', { id: shown.id, revision: shown.revision });
                  select(null);
                })
              }
            >
              删除方案
            </Button>
          </div>
          <nav aria-label="方案设置" className="resource-library__categories">
            {(Object.keys(tabs) as ModuleKind[]).map((id) => (
              <Button
                key={id}
                variant={tab === id ? 'primary' : 'secondary'}
                aria-pressed={tab === id}
                onClick={() => setTab(id)}
              >
                {tabs[id]}
              </Button>
            ))}
          </nav>
          {tab === 'hud' && (
            <>
              <Select
                label="从内置 HUD 复制"
                disabled={!canWrite}
                value=""
                onChange={(event) => {
                  const picked = getBuiltinPresets().find(
                    (preset) => preset.id === event.target.value,
                  );
                  if (picked) change({ hud: stockHud(picked, shown.hud) });
                }}
              >
                <option value="">选择 HUD</option>
                {getBuiltinPresets().map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.name}
                  </option>
                ))}
              </Select>
              {!isTemplate && (
                <div className="resource-library__preset-actions">
                  <Button
                    disabled={busy || Boolean(editing)}
                    onClick={() => void run(() => openHudTool(shown.id))}
                  >
                    打开 HUD 编辑器
                  </Button>
                  <Button
                    disabled={busy || Boolean(editing)}
                    onClick={() => void run(() => saveLhm(shown))}
                  >
                    导出为 LHM
                  </Button>
                </div>
              )}
            </>
          )}
          {tab === 'program' &&
            colors.map(([key, label]) => (
              <Field
                key={key}
                label={label}
                disabled={!canWrite}
                value={String(shown.program.tokens[key] ?? '')}
                placeholder="默认"
                onChange={(event) => {
                  const tokens = { ...shown.program.tokens };
                  if (event.target.value) tokens[key] = event.target.value;
                  else delete tokens[key];
                  change({ program: { ...shown.program, tokens } });
                }}
              />
            ))}
          {tab === 'program' && (
            <Field
              label="背景图片"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              disabled={!canWrite}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (!file) return;
                void run(async () => {
                  const ref = await fetchProfile<BroadcastProfile['program']['assets'][string]>(
                    'image?name=' + encodeURIComponent(file.name),
                    await file.arrayBuffer(),
                    'application/x-mizar-profile-image',
                  );
                  change({
                    program: {
                      ...shown.program,
                      assets: { ...shown.program.assets, 'pulse.background': ref },
                    },
                  });
                });
              }}
            />
          )}
          {tab === 'program' && shown.program.assets['pulse.background'] && (
            <Button
              disabled={!canWrite}
              onClick={() => {
                const assets = { ...shown.program.assets };
                delete assets['pulse.background'];
                change({ program: { ...shown.program, assets } });
              }}
            >
              恢复默认背景
            </Button>
          )}
          {tab === 'music' &&
            (shown.music ? (
              <>
                <MusicModuleEditor
                  value={shown.music}
                  onChange={(music) => change({ music })}
                  onSave={() => void save()}
                  busy={!canWrite}
                  importTracks={importTracks}
                />
                <Button disabled={!canWrite} onClick={() => change({ music: null })}>
                  关闭方案音乐
                </Button>
              </>
            ) : (
              <Button disabled={!canWrite} onClick={() => change({ music: emptyMusic() })}>
                添加音乐配置
              </Button>
            ))}
          {tab === 'camera' &&
            (shown.camera ? (
              <>
                <CameraModuleEditor
                  value={shown.camera}
                  onChange={(camera) => change({ camera })}
                  onSave={() => void save()}
                  busy={!canWrite}
                  sources={view.profiles.flatMap(
                    (profile) => profile.camera?.maps.map((map) => map.source) ?? [],
                  )}
                />
                <Button disabled={!canWrite} onClick={() => change({ camera: null })}>
                  关闭方案运镜
                </Button>
              </>
            ) : (
              <Button
                disabled={!canWrite}
                onClick={() =>
                  change({ camera: { ...emptyCamera(), name: emptyOrchestrationPreset().name } })
                }
              >
                添加运镜配置
              </Button>
            ))}
          {(tab === 'hud' || tab === 'program') && (
            <PresetVisualPreview profile={shown} mode={tab} />
          )}
        </Panel>
      )}
      {confirm.dialog}
    </>
  );
}
