import type { BroadcastProfile } from '@mizar/broadcast-config';
import { openTool } from '../../api/production-client';

export const openHudTool = (id: string) => openTool('hud', id);

export async function saveLhm(profile: BroadcastProfile) {
  const response = await fetch('/operator/hud-config/export-lhm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ moduleId: profile.id, moduleRevision: profile.revision }),
  });
  if (!response.ok) throw new Error('HUD 未能导出，请检查方案后重试。');
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = 'mizar-hud.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
