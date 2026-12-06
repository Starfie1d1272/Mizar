import type { ProgramProjection } from '@mizar/core/projection';
import type { ProgramPhase, ProgramSceneId } from '@mizar/protocol/program-scenes';
import type { MusicGroup, MusicStatus, MusicTrack } from '@mizar/protocol/music';
import { musicMapScope, musicOpeningScope } from '../scope/identities.js';
import type { MusicDevice, MusicMediaState, MusicMonitorMode } from './device.js';

export interface MusicTruth {
  program: ProgramProjection;
  active: ProgramSceneId;
  production: boolean;
  phase: ProgramPhase;
}
export interface MusicCue {
  group: MusicGroup;
  key: string;
  track?: MusicTrack;
  scope?: string;
}
export const musicMapKey = musicMapScope;
export function musicPause(p: ProgramProjection) {
  return ['paused', 'timeout_ct', 'timeout_t'].includes(p.clock?.phase ?? '');
}
/** Map the Director phase and confirmed scene to music groups. */
export function musicCue(truth: MusicTruth, pauseId: string | null): MusicCue | null {
  if (!truth.production) return null;
  const { program, active } = truth;
  const phase = truth.phase;
  const match = program.match?.matchId ?? '';
  const map = musicMapKey(program);
  if (phase === 'postmatch')
    return active === 'map_result' || active === 'match_result'
      ? { group: 'matchVictory', key: `matchVictory:${match}` }
      : null;
  if (phase === 'intermap' && (active === 'map_result' || active === 'intermap'))
    return { group: 'mapVictory', key: `mapVictory:${map}` };
  if (phase === 'halftime' || phase === 'overtime_break')
    return { group: 'halftime', key: `${phase}:${map}` };
  if (phase === 'gameplay') {
    if (!musicPause(program) || !pauseId) return null;
    return {
      group:
        program.clock?.phase === 'timeout_ct' || program.clock?.phase === 'timeout_t'
          ? 'tactical'
          : 'technical',
      key: `pause:${pauseId}`,
    };
  }
  return { group: 'waiting', key: `waiting:${match}` };
}

export function desiredMusicMonitorMode(wanted: boolean): MusicMonitorMode {
  return wanted ? 'monitor-and-output' : 'off';
}

export function isStoppedMediaState(state: MusicMediaState): boolean {
  return ['stopped', 'ended', 'empty', 'error'].includes(state);
}

export async function stopMediaAndWait(
  obs: MusicDevice,
  sourceId: string,
  valid: () => boolean,
  beforeStop?: () => void,
): Promise<MusicMediaState> {
  if (!valid()) throw new Error('music_cancelled');
  beforeStop?.();
  await obs.controlMedia({ sourceId, action: 'stop' });
  if (!valid()) throw new Error('music_cancelled');
  let read = await obs.mediaStatus({ sourceId });
  for (let attempt = 0; attempt < 10 && !isStoppedMediaState(read.state); attempt++) {
    if (!valid()) throw new Error('music_cancelled');
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!valid()) throw new Error('music_cancelled');
    read = await obs.mediaStatus({ sourceId });
  }
  if (!valid()) throw new Error('music_cancelled');
  return read.state;
}

export function observedPlayback(state: MusicMediaState): MusicStatus['playback'] {
  if (state === 'playing') return 'playing';
  if (state === 'paused') return 'paused';
  if (state === 'stopped' || state === 'ended') return 'stopped';
  return 'unknown';
}

export function tailVolume(
  track: MusicTrack,
  cursor: number | null,
  duration: number | null,
  volume: number,
  fadeOutMs: number,
): number {
  if (cursor === null || fadeOutMs <= 0) return volume;
  const end = Math.min(
    track.endMs ?? Infinity,
    duration !== null && duration > 0 ? duration : Infinity,
  );
  if (!Number.isFinite(end)) return volume;
  return volume * Math.min(1, Math.max(0, (end - cursor) / fadeOutMs));
}

export function resolveEffectiveBgmCue(
  truth: MusicTruth,
  map: string,
  pauseId: string | null,
  current: { readonly group: MusicGroup; readonly key: string; readonly finished: boolean } | null,
  consumed: readonly string[],
): MusicCue | null {
  let cue = musicCue(truth, pauseId);
  const waitingKey = `waiting:${truth.program.match?.matchId ?? ''}`;
  if (
    cue?.group === 'waiting' &&
    truth.phase === 'intermap' &&
    current?.group === 'mapVictory' &&
    !current.finished &&
    current.key === `mapVictory:${map}`
  )
    cue = { group: current.group, key: current.key };
  if (cue?.group === 'mapVictory' && truth.active === 'intermap' && current?.key !== cue.key)
    cue = { group: 'waiting', key: waitingKey };
  if (cue?.key.startsWith('pause:') && current?.key === cue.key)
    cue = { ...cue, group: current.group };
  if (cue?.group === 'mapVictory' && current?.key === cue.key && current.finished)
    cue = { group: 'waiting', key: waitingKey };
  if (cue && consumed.includes(cue.key))
    cue = cue.group === 'mapVictory' ? { group: 'waiting', key: waitingKey } : null;
  return cue;
}

export function resolveRetainedStingerCue(
  truth: MusicTruth,
  manual: boolean,
  held: boolean,
  stinger: {
    readonly key: string;
    readonly scope?: string | undefined;
    readonly track: MusicTrack;
    readonly finished: boolean;
  } | null,
): MusicCue | null {
  const safe = !manual && truth.production && truth.phase === 'gameplay' && !held;
  return safe &&
    stinger &&
    !stinger.finished &&
    (!stinger.scope || stinger.scope === musicOpeningScope(truth.program))
    ? { group: 'opening', key: stinger.key, track: stinger.track }
    : null;
}
