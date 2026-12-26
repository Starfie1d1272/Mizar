import { pulseTokenStyle } from '../api/broadcast-display';
import { useBroadcastDisplayConfig } from '../api/realtime/broadcast-display-client';
import { ProgramView } from '@mizar/hud-view';
import { useProgramScenes } from '../api/desktop-client';
import { useBpSession } from '../api/bp-client';
import '@mizar/hud-view/bp.css';

export function BpPage({ compact = false }: { readonly compact?: boolean }) {
  const { snapshot, animate } = useBpSession();
  const scenes = useProgramScenes();
  const display = useBroadcastDisplayConfig(true, 'bp');
  if (display.current === null) return null;
  return (
    <ProgramView
      kind="bp"
      sceneStyle={
        display.current ? (pulseTokenStyle(display.current.program) ?? undefined) : undefined
      }
      compact={compact}
      snapshot={compact && scenes?.bpCompact !== 'on' ? null : snapshot}
      animate={animate}
    />
  );
}
