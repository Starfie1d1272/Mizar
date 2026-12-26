import { RepeatedDiagnostic } from '../infrastructure/logging/repeated-diagnostic.js';
import { diagnosticValue } from '../infrastructure/logging/session-journal.js';
import { musicFailure } from './failure.js';
import { randomUUID } from 'node:crypto';
import type {
  MusicGroup,
  MusicStatus,
  MusicTrack,
  MusicPreviewRequest,
} from '@mizar/protocol/music';
import { musicOpeningScope, type MusicOpeningScope } from '../scope/identities.js';
import type {
  MusicDevice,
  MusicDeviceProvider,
  MusicLayer,
  MusicMediaState,
  MusicMonitorMode,
  MusicMixerControl,
} from './device.js';
import {
  desiredMusicMonitorMode,
  isStoppedMediaState,
  musicCue,
  musicMapKey,
  musicPause,
  observedPlayback,
  resolveEffectiveBgmCue,
  resolveRetainedStingerCue,
  stopMediaAndWait,
  tailVolume,
  type MusicCue,
  type MusicTruth,
} from './cues.js';
import { looping, type MusicStore, type Playback } from './store.js';
import { MusicPreview } from './preview.js';

interface Fade {
  sourceId: string;
  from: number;
  to: number;
  at: number;
  ms: number;
  stop: boolean;
}
type LayerMediaSnapshot = {
  media: Awaited<ReturnType<MusicDevice['mediaStatus']>>;
  mute: boolean | undefined;
  volume: number | undefined;
};
export class MusicDirector implements MusicMixerControl {
  private readonly preview: MusicPreview;
  private generation = 0;
  private commandRevision = 0;
  private desiredKey = '';
  private observedCollectionRevision: number | undefined;
  private activeWork: Promise<void> | null = null;
  private closed = false;
  private readonly operationFailures = new RepeatedDiagnostic((stage, evidence) =>
    this.store.previewEvent(stage, evidence),
  );
  private pendingHold: 'external' | 'stop' | null = null;
  private yieldedPhase: { phase: MusicTruth['phase']; map: string } | null = null;
  private yieldedStingerPhase: { phase: MusicTruth['phase']; map: string } | null = null;
  private legacyExternalHoldChecked = false;
  private pendingOpening: {
    key: string;
    expires: number;
    scope: MusicOpeningScope;
    collectionRevision: number | undefined;
    track?: MusicTrack;
  } | null = null;
  private fades: Partial<Record<MusicLayer, Fade>> = {};
  private expectedStops = new Map<MusicLayer, string>();
  private appliedVolumes = new Map<MusicLayer, number>();
  private externalDriftCounts = new Map<MusicLayer, { count: number; tick: number }>();
  private driftTick = 0;
  private failed = new Map<string, Set<string>>();
  private status: MusicStatus = {
    held: false,
    connection: 'idle',
    message: null,
    bgm: null,
    stinger: null,
    playback: 'unknown',
    intent: 'automatic',
    cursorMs: null,
    durationMs: null,
    segmentStartMs: null,
    segmentEndMs: null,
    monitor: 'unknown',
    monitorPreference: true,
  };
  private epoch = 0;
  private lastPoll = -Infinity;
  private nextRequested = false;
  private manual: {
    cue: MusicCue;
    paused: boolean;
    pausedAt: number | null;
    epoch: number | null;
  } | null = null;
  private unknownControl = false;
  private resumeLayers = new Set<MusicLayer>();
  constructor(
    readonly store: MusicStore,
    private readonly provider: MusicDeviceProvider,
    private readonly truth: () => MusicTruth,
    private readonly now = Date.now,
    private readonly random = Math.random,
  ) {
    this.preview = new MusicPreview(store, now);
  }
  /** Explicit operator preparation; reads and playback never enter this structural path. */
  async prepare(
    valid: () => boolean = () => true,
    session: (run: (device: MusicDevice) => Promise<void>) => Promise<void> = (run) =>
      this.provider.session(run),
  ): Promise<void> {
    if (!this.store.ready || this.store.failure) throw new Error('music_unavailable');
    const revision = ++this.commandRevision;
    this.invalidate();
    const active = () => !this.closed && valid() && revision === this.commandRevision;
    await this.acquireCommand(active, async () => {
      const needsLayer = (layer: MusicLayer) =>
        Object.entries(this.store.state.config.groups).some(
          ([group, config]) =>
            config.tracks.length > 0 && (layer === 'stinger' || group !== 'opening'),
        );
      const failures: unknown[] = [];
      await session(async (obs) => {
        for (const layer of ['bgm', 'stinger'] as const) {
          if (!active()) throw new Error('music_cancelled');
          if (!needsLayer(layer) && !this.store.state.sources[layer]) continue;
          try {
            await obs.prepareResources(this.store, layer, active);
          } catch (error) {
            failures.push(error);
          }
        }
        if (active()) await this.syncMonitors(obs, active);
      });
      if (failures.length) throw new AggregateError(failures, 'music_preparation_incomplete');
    });
  }
  private isHeld() {
    return this.pendingHold !== null || this.store.state.held || this.yieldedPhase !== null;
  }
  private isExternalHold() {
    if ((this.pendingHold ?? this.store.state.holdReason) === 'stop') return false;
    return (
      this.yieldedPhase !== null ||
      (this.isHeld() &&
        (this.pendingHold ?? this.store.state.holdReason ?? 'external') === 'external')
    );
  }
  private isStingerHeld() {
    return (
      (Boolean(this.store.state.stingerHeld) || this.yieldedStingerPhase !== null) &&
      !(this.isHeld() && (this.pendingHold ?? this.store.state.holdReason) === 'stop')
    );
  }
  private yieldScope(truth: MusicTruth = this.truth()) {
    return { phase: truth.phase, map: musicMapKey(truth.program) };
  }
  private expireObsYields(truth: MusicTruth, map: string) {
    if (
      this.yieldedPhase !== null &&
      (this.yieldedPhase.phase !== truth.phase || this.yieldedPhase.map !== map)
    ) {
      this.yieldedPhase = null;
      if (this.store.state.sources.bgm) this.resumeLayers.add('bgm');
    }
    if (
      this.yieldedStingerPhase !== null &&
      (this.yieldedStingerPhase.phase !== truth.phase || this.yieldedStingerPhase.map !== map)
    ) {
      this.yieldedStingerPhase = null;
      if (this.store.state.sources.stinger) this.resumeLayers.add('stinger');
    }
  }
  private resetPlaybackIntent() {
    this.pendingOpening = null;
    this.fades = {};
    this.nextRequested = false;
    this.resumeLayers.clear();
    this.invalidate();
  }
  private effectiveVolume(group: MusicGroup, track: MusicTrack) {
    const state = this.store.state;
    const spec = state.config.groups[group];
    const entry = track.entryId
      ? spec.tracks.find((item) => item.entryId === track.entryId)
      : undefined;
    return (state.muted ? 0 : state.master) * ((entry ? entry.gain : track.gain) ?? spec.volume);
  }
  get(): MusicStatus {
    return {
      ...this.status,
      monitorPreference: this.store.state.monitorPreference,
      message: this.status.message,
      held: this.isHeld(),
      stingerHeld: Boolean(this.isStingerHeld()),
      intent: this.isHeld() ? 'held' : this.manual ? 'manual' : 'automatic',
      ...(this.preview.status ? { preview: this.preview.status } : {}),
    };
  }
  private queueWork<T>(run: () => Promise<T>): Promise<T> {
    const work = (this.activeWork ?? Promise.resolve()).then(run).finally(() => {
      if (this.activeWork === active) this.activeWork = null;
    });
    const active = work.then(
      () => undefined,
      () => undefined,
    );
    this.activeWork = active;
    return work;
  }
  private acquireCommand<T>(
    valid: () => boolean,
    run: () => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const work = this.queueWork(async () => {
      clearTimeout(timer);
      if (!valid()) throw new Error('music_cancelled');
      if (expired) throw new Error('music_control_pending');
      return run();
    });
    if (timeoutMs === undefined) return work;
    return Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new Error(valid() ? 'music_control_pending' : 'music_cancelled'));
        }, timeoutMs);
      }),
    ]);
  }
  private async readVerifiedBgmLayer(
    obs: MusicDevice,
    trackId: string,
    current: () => boolean,
    holdOnPathMismatch = false,
  ) {
    const name = await obs.hasSource(this.store, 'bgm', current);
    const uuid = this.store.state.sources.bgm;
    if (!name || !uuid || !current()) throw new Error('music_source_missing');
    const [layerRead, path] = await Promise.all([
      this.readLayerMedia(obs, uuid),
      this.store.trackPath(trackId),
    ]);
    if (!current()) throw new Error('music_cancelled');
    if (layerRead.settings !== path) {
      if (holdOnPathMismatch) {
        this.unknownControl = true;
        await this.holdForObsControl();
      }
      throw new Error('music_source_changed');
    }
    if (current() && (await this.yieldToObsControl('bgm', layerRead, true))) {
      throw new Error('music_source_changed');
    }
    return { uuid, ...layerRead };
  }
  private async readLayerMedia(
    obs: MusicDevice,
    sourceId: string,
    observed?: LayerMediaSnapshot,
    readFile = true,
  ) {
    const args = { sourceId };
    const [media, mute, volume, settings] = await Promise.all([
      observed ? observed.media : obs.mediaStatus(args),
      observed ? observed.mute : obs.mute(args),
      observed ? observed.volume : obs.volume(args),
      readFile ? obs.mediaFile(args) : undefined,
    ]);
    return { media, mute, volume, settings };
  }
  private async markUnknownObsControl(): Promise<void> {
    this.manual = null;
    this.unknownControl = true;
  }
  private async refreshBgmPlaybackStatus(
    obs: MusicDevice,
    current: () => boolean,
    withDetails = false,
  ) {
    if ((await obs.hasSource(this.store, 'bgm', current)) && current()) {
      const sourceId = this.store.state.sources.bgm!;
      const read = await obs.mediaStatus({ sourceId });
      if (!current()) return;
      this.status.playback = observedPlayback(read.state);
      if (withDetails) {
        this.status.cursorMs = read.cursorMs;
        const volume = await obs.volume({ sourceId });
        if (current() && typeof volume === 'number' && Number.isFinite(volume))
          this.appliedVolumes.set('bgm', volume);
      }
    }
  }
  private async startLayerPlayback(
    obs: MusicDevice,
    layer: MusicLayer,
    sourceId: string,
    fadeInMs: number,
    targetVolume: number,
    startMs: number,
    valid: () => boolean,
  ): Promise<boolean> {
    const initial = fadeInMs ? 0 : targetVolume;
    await obs.setVolume({ sourceId, gain: initial });
    this.appliedVolumes.set(layer, initial);
    await obs.controlMedia({ sourceId, action: 'restart' });
    if (layer === 'stinger') this.expectedStops.delete(layer);
    if (!(await this.waitAfterRestart(obs, layer, sourceId, startMs, valid))) return false;
    this.fades[layer] = {
      sourceId,
      from: fadeInMs ? 0 : 1,
      to: 1,
      at: this.now(),
      ms: fadeInMs,
      stop: false,
    };
    return true;
  }
  private resolveAutomaticCue(truth: MusicTruth, map: string): MusicCue | null {
    if (!this.store.automaticEnabled || this.isHeld()) return null;
    return (
      this.manual?.cue ??
      resolveEffectiveBgmCue(
        truth,
        map,
        this.store.state.pause?.id ?? null,
        this.store.state.bgm,
        this.store.state.consumed,
      )
    );
  }
  private computedLayerGain(
    layer: MusicLayer,
    saved: Playback,
    media: { cursorMs: number | null; durationMs: number | null },
    targetVolume: number,
    fadeOutMs: number,
    at: number,
    clearOnComplete = false,
  ): number {
    const fade = this.fades[layer];
    let gain = targetVolume;
    if (fade && !fade.stop) {
      const progress = fade.ms ? Math.min(1, Math.max(0, (at - fade.at) / fade.ms)) : 1;
      gain = targetVolume * (fade.from + (fade.to - fade.from) * progress);
      if (clearOnComplete && progress === 1) delete this.fades[layer];
    } else if (clearOnComplete && fade?.stop) {
      delete this.fades[layer];
    }
    return Math.min(
      gain,
      tailVolume(saved.track, media.cursorMs, media.durationMs, targetVolume, fadeOutMs),
    );
  }
  private setBgmStatus(
    media: { state: MusicMediaState; cursorMs: number | null; durationMs: number | null },
    track?: MusicTrack | null,
  ): void {
    this.status.playback = observedPlayback(media.state);
    this.status.cursorMs = media.cursorMs;
    this.status.durationMs = media.durationMs;
    this.status.segmentStartMs = track?.startMs ?? null;
    this.status.segmentEndMs = track?.endMs ?? null;
  }

  /** Explicit controls only touch media/mixer fields, never route or monitor fields. */
  private async immediateControl(
    current: () => boolean,
    run: (obs: MusicDevice, layer: MusicLayer, uuid: string) => Promise<void>,
  ): Promise<void> {
    if (this.provider.managed === false) return;
    return this.acquireCommand(
      current,
      async () => {
        try {
          await this.provider.session(async (obs) => {
            let failure: unknown;
            for (const layer of ['bgm', 'stinger'] as const) {
              try {
                const name = await obs.hasSource(this.store, layer, current);
                if (!current()) throw new Error('music_cancelled');
                const uuid = this.store.state.sources[layer];
                if (name && uuid) await run(obs, layer, uuid);
              } catch (error) {
                failure ??= error;
              }
            }
            if (failure) throw failure;
          });
          if (!current()) throw new Error('music_cancelled');
          this.status.connection = 'connected';
          this.status.message = null;
        } catch (error) {
          if (error instanceof Error && error.message === 'music_cancelled') return;
          if (current()) {
            this.status.playback = 'unknown';
            this.status.message = '音乐控制未确认，请检查 OBS 后重试。';
          }
          throw error;
        }
      },
      4000,
    );
  }
  private async stopMedia(
    obs: MusicDevice,
    layer: MusicLayer,
    sourceId: string,
    valid: () => boolean,
    confirm = true,
  ) {
    if (!valid()) throw new Error('music_cancelled');
    const markStop = () => this.expectedStops.set(layer, sourceId);
    if (!confirm) {
      markStop();
      await obs.controlMedia({ sourceId, action: 'stop' });
      return;
    }
    const state = await stopMediaAndWait(obs, sourceId, valid, markStop);
    if (!isStoppedMediaState(state)) throw new Error('music_stop_unconfirmed');
    if (layer === 'stinger' && this.preview.confirmStopped(sourceId))
      await this.preview.syncMonitor(obs, valid);
    this.expectedStops.delete(layer);
  }
  async setMixer(volume?: number, muted?: boolean): Promise<boolean> {
    if (this.closed || !this.store.ready || this.store.failure)
      throw new Error('music_unavailable');
    const revision = ++this.commandRevision;
    const current = () => !this.closed && revision === this.commandRevision;
    this.invalidate();
    await this.store.update((state) => {
      if (volume !== undefined) state.master = volume;
      if (muted !== undefined) state.muted = muted;
    });
    await this.immediateControl(current, async (obs, layer, uuid) => {
      // WASAPI monitoring does not honor source mute. Apply the effective gain
      // first, including mute-only requests and unmuting after a zero-gain mute.
      const saved = this.store.state[layer];
      const target =
        this.preview.mixerVolume(uuid) ??
        (saved
          ? this.effectiveVolume(saved.group, saved.track)
          : this.store.state.muted
            ? 0
            : this.store.state.master);
      await this.preview.prepareMixer(obs, uuid, target);
      if (!current()) throw new Error('music_cancelled');
      await obs.setVolume({ sourceId: uuid, gain: target });
      if (!current()) throw new Error('music_cancelled');
      const readVolume = await obs.volume({ sourceId: uuid });
      if (typeof readVolume !== 'number' || Math.abs(readVolume - target) > 0.001)
        throw new Error('music_volume_unconfirmed');
      this.appliedVolumes.set(layer, target);
      this.preview.confirmMixer(uuid, target);
      if (muted !== undefined) {
        await this.preview.prepareMixer(obs, uuid, undefined, muted);
        if (!current()) throw new Error('music_cancelled');
        await obs.setMute({ sourceId: uuid, muted: muted });
        if (!current()) throw new Error('music_cancelled');
        const read = await obs.mute({ sourceId: uuid });
        if (read !== muted) throw new Error('music_mute_unconfirmed');
        this.preview.confirmMixer(uuid, undefined, muted);
      }
    });
    return true;
  }
  async previewRequest(request: MusicPreviewRequest) {
    if (this.closed) throw new Error('music_preview_closed');
    if (this.pendingOpening && this.pendingOpening.expires < this.now()) this.pendingOpening = null;
    if (request.action === 'start') {
      if (this.provider.managed === false) throw new Error('music_cancelled');
      if (
        this.pendingOpening ||
        (this.store.state.stinger &&
          !this.store.state.stinger.finished &&
          !this.store.state.stinger.suspended)
      )
        throw new Error('music_preview_opening_busy');
      if (this.isExternalHold() || this.isStingerHeld())
        throw new Error('music_preview_channel_busy');
    }
    this.preview.submit(request);
    await this.queueTick();
  }
  invalidate() {
    this.generation++;
    this.desiredKey = '';
  }
  async command(action: 'stop' | 'resume' | 'next') {
    if (this.closed) return;
    if (action === 'next' && this.manual) {
      const group = this.manual.cue.group;
      if (!looping(group)) throw new Error('music_next_invalid');
      const track = this.choose(group, this.manual.cue.key, this.manual.cue.track, true);
      if (!track) throw new Error('music_track_invalid');
      await this.manualPlay(group, track.id, track.entryId);
      return;
    }
    this.preview.cancel(action === 'stop' ? 'explicit_stop' : 'operator_command');
    if (action !== 'next') {
      this.manual = null;
      this.unknownControl = false;
      this.yieldedPhase = null;
      this.yieldedStingerPhase = null;
    }
    const revision = ++this.commandRevision;
    const current = () => !this.closed && revision === this.commandRevision;
    // Cancel playback work; command validity is independent of telemetry changes.
    this.resetPlaybackIntent();
    let persistenceError: unknown;
    if (action !== 'next') {
      // Resume stays quiet until both persistence steps confirm this is still the newest command.
      this.pendingHold = action === 'stop' ? 'stop' : 'external';
      try {
        await this.store.hold(action === 'stop', 'stop');
        if (!current()) return;
        if (action === 'resume') {
          await this.store.update((s) => {
            if (current() && s.bgm && !s.bgm.finished) s.bgm.suspended = true;
          });
          if (!current()) return;
          this.resumeLayers = new Set(
            (['bgm', 'stinger'] as const).filter(
              (layer) => this.store.state.sources[layer] !== null,
            ),
          );
          this.failed.clear();
          this.appliedVolumes.clear();
          this.pendingHold = null;
        }
      } catch (error) {
        if (!current()) return;
        this.pendingHold = 'external';
        persistenceError = error;
        if (action === 'resume') {
          await this.store.hold(true).catch(() => undefined);
          if (!current()) return;
        }
      }
    } else if (!this.isHeld()) this.nextRequested = true;
    if (!current()) return;
    if (action === 'stop') {
      await this.immediateControl(current, (obs, layer, uuid) =>
        this.stopMedia(obs, layer, uuid, current),
      );
      if (current()) this.status.playback = 'stopped';
    } else await this.queueTick(current);
    if (!current()) return;
    if (persistenceError)
      throw new Error('music_hold_persistence_failed', { cause: persistenceError });
  }
  /** Formal playback has no browser lease. Newer commands invalidate pending work. */
  async manualPlay(group: MusicGroup, trackId: string | undefined, entryId?: string) {
    if (this.closed || !this.store.ready || this.store.failure)
      throw new Error('music_unavailable');
    const matches = this.store.state.config.groups[group].tracks.filter((item) =>
      entryId === undefined
        ? item.id === trackId
        : item.entryId === entryId && (trackId === undefined || item.id === trackId),
    );
    const track = matches.length === 1 ? matches[0] : undefined;
    if (!track || group === 'opening') throw new Error('music_track_invalid');
    const preserveStinger = this.isExternalHold() || Boolean(this.isStingerHeld());
    const stingerScope = preserveStinger ? this.yieldScope() : null;
    const revision = ++this.commandRevision;
    this.unknownControl = false;
    this.yieldedPhase = null;
    this.yieldedStingerPhase = stingerScope;
    this.resetPlaybackIntent();
    this.preview.cancel('formal_cue');
    this.pendingHold = 'external';
    await this.store.hold(false, 'external');
    if (revision !== this.commandRevision || this.closed) return;
    this.pendingHold = null;
    this.resumeLayers = new Set(this.store.state.sources.bgm ? ['bgm'] : []);
    this.manual = {
      cue: { group, key: `manual:${randomUUID()}`, track },
      paused: false,
      pausedAt: null,
      epoch: null,
    };
    const current = () => revision === this.commandRevision && !this.closed;
    if (!(await this.queueTick(current))) return;
    if (this.status.connection !== 'connected' || !this.manual)
      throw new Error('music_play_unconfirmed');
  }
  private async runBgmCommand(
    current: () => boolean,
    withDetails: boolean,
    initialWriting: boolean,
    fn: (obs: MusicDevice, epoch: number, markWriting: () => void) => Promise<void>,
  ) {
    this.invalidate();
    return this.acquireCommand(current, async () => {
      let writing = initialWriting;
      try {
        await this.provider.session((obs, epoch) => fn(obs, epoch, () => (writing = true)));
      } catch (error) {
        if (writing && current()) {
          await this.provider
            .session((obs) => this.refreshBgmPlaybackStatus(obs, current, withDetails))
            .catch(() => {
              if (withDetails && current()) this.status.cursorMs = null;
            });
          if (current()) {
            this.status.playback = 'unknown';
            await this.markUnknownObsControl();
          }
        }
        throw error;
      }
    });
  }
  async manualPause(paused: boolean) {
    const manual = this.manual;
    if (!manual || this.closed) throw new Error('music_manual_inactive');
    const revision = ++this.commandRevision;
    const current = () =>
      !this.closed && revision === this.commandRevision && this.manual === manual;
    return this.runBgmCommand(current, false, true, async (obs, epoch) => {
      if (!current() || manual.epoch !== epoch) throw new Error('music_cancelled');
      const { uuid, media: before } = await this.readVerifiedBgmLayer(
        obs,
        manual.cue.track!.id,
        current,
      );
      if (!current() || before.state !== (paused ? 'playing' : 'paused'))
        throw new Error('music_state_changed');
      const actionAt = this.now();
      manual.paused = paused;
      await obs.controlMedia({ sourceId: uuid, action: paused ? 'pause' : 'play' });
      if (!current()) return;
      let after = await obs.mediaStatus({ sourceId: uuid });
      for (let attempt = 0; attempt < 10 && after.state === before.state; attempt++) {
        if (!current()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (!current()) return;
        after = await obs.mediaStatus({ sourceId: uuid });
      }
      if (!current()) return;
      this.status.playback = observedPlayback(after.state);
      if (after.state !== (paused ? 'paused' : 'playing'))
        throw new Error('music_state_unconfirmed');
      if (paused) manual.pausedAt = actionAt;
      else {
        const fade = this.fades.bgm;
        if (fade && !fade.stop && manual.pausedAt !== null)
          fade.at += Math.max(0, this.now() - manual.pausedAt);
        manual.pausedAt = null;
      }
    }).catch((error) => {
      if (error instanceof Error && error.message === 'music_cancelled') return;
      throw error;
    });
  }
  async seek(cursorMs: number, playbackId: string) {
    if (!Number.isInteger(cursorMs) || cursorMs < 0 || this.closed)
      throw new Error('music_seek_invalid');
    const saved = this.store.state.bgm;
    if (!saved || saved.key !== playbackId || saved.finished || saved.suspended || this.isHeld())
      throw new Error('music_seek_unavailable');
    const revision = ++this.commandRevision;
    const current = () =>
      !this.closed && revision === this.commandRevision && this.store.state.bgm?.key === saved.key;
    return this.runBgmCommand(current, true, false, async (obs, epoch, markWriting) => {
      if (epoch !== this.epoch || !current()) throw new Error('music_cancelled');
      const { uuid, media } = await this.readVerifiedBgmLayer(obs, saved.track.id, current, true);
      const duration = media.durationMs;
      const end = Math.min(saved.track.endMs ?? Infinity, duration ?? Infinity);
      if (!current() || !['playing', 'paused'].includes(media.state))
        throw new Error('music_seek_unavailable');
      if (duration === null || duration <= 0 || cursorMs < saved.track.startMs || cursorMs >= end)
        throw new Error('music_seek_invalid');
      markWriting();
      await obs.setMediaCursor({ sourceId: uuid, cursorMs });
      if (!current()) return;
      const observed = await obs.mediaStatus({ sourceId: uuid });
      if (!current()) return;
      this.status.cursorMs = observed.cursorMs;
      this.status.durationMs = observed.durationMs;
      if (this.status.cursorMs === null) throw new Error('music_seek_unconfirmed');
      delete this.fades.bgm;
      const spec = this.store.state.config.groups[saved.group];
      const target = tailVolume(
        saved.track,
        this.status.cursorMs,
        this.status.durationMs ?? duration,
        this.effectiveVolume(saved.group, saved.track),
        spec.fadeOutMs,
      );
      if (!current()) return;
      await obs.setVolume({ sourceId: uuid, gain: target });
      if (current()) this.appliedVolumes.set('bgm', target);
    });
  }

  private desiredLayerMonitor(layer: MusicLayer): MusicMonitorMode {
    return desiredMusicMonitorMode(
      this.store.state.monitorPreference === true ||
        (layer === 'stinger' && this.preview.monitoringActive),
    );
  }

  private monitorNeedsSync(): boolean {
    if (!Object.values(this.store.state.sources).some(Boolean)) return false;
    const desired = this.store.state.monitorPreference === true ? 'enabled' : 'disabled';
    return (
      this.lastPoll === -Infinity ||
      (this.status.connection === 'connected' && this.status.monitor !== desired)
    );
  }

  noteMonitorSettingsChanged() {
    this.lastPoll = -Infinity;
  }

  /** Sync each managed music layer independently from monitorPreference and active preview state. */
  private async syncMonitors(
    obs: MusicDevice,
    valid: () => boolean,
  ): Promise<{ found: boolean; unconfirmed: boolean }> {
    const modes: (MusicMonitorMode | undefined)[] = [];
    let found = false;
    let unconfirmed = false;
    for (const layer of ['bgm', 'stinger'] as const) {
      if (!valid()) return { found, unconfirmed };
      const uuid = this.store.state.sources[layer];
      if (!uuid) continue;
      try {
        const name = await obs.hasSource(this.store, layer, valid);
        if (!valid()) return { found, unconfirmed };
        if (!name) continue;
        found = true;
        const observed = await obs.monitorMode({ sourceId: uuid });
        if (!valid()) return { found, unconfirmed };
        if (observed === undefined) {
          modes.push(undefined);
          unconfirmed = true;
          continue;
        }
        const desired = this.desiredLayerMonitor(layer);
        if (observed !== desired) {
          await obs.setMonitorMode({ sourceId: uuid, mode: desired });
          if (!valid()) return { found, unconfirmed };
          const read = await obs.monitorMode({ sourceId: uuid });
          if (!valid()) return { found, unconfirmed };
          if (read === desired) {
            modes.push(read);
          } else {
            modes.push(read);
            unconfirmed = true;
          }
        } else {
          modes.push(observed);
        }
      } catch {
        if (!valid()) return { found, unconfirmed };
        modes.push(undefined);
        unconfirmed = true;
      }
    }
    if (!valid()) return { found, unconfirmed };
    this.status.monitor =
      modes.length === 0 || modes.includes(undefined)
        ? 'unknown'
        : modes.every((mode) => mode === 'off')
          ? 'disabled'
          : modes.every((mode) => mode !== 'off')
            ? 'enabled'
            : 'mixed';
    return { found, unconfirmed };
  }

  mixerStatus(): ReturnType<MusicMixerControl['mixerStatus']> {
    const status = this.get();
    const { state, ready } = this.store;
    return {
      channel: {
        name: '音乐',
        volume: ready ? state.master : null,
        muted: ready ? state.muted : null,
        control: !ready
          ? 'unknown'
          : status.held
            ? 'held'
            : status.connection === 'unavailable'
              ? 'unknown'
              : 'available',
      },
    };
  }
  async monitor(enabled: boolean) {
    if (this.closed || !this.store.ready || this.store.failure)
      throw new Error('music_unavailable');
    const revision = ++this.commandRevision;
    this.invalidate();
    const current = () => !this.closed && revision === this.commandRevision;
    return this.acquireCommand(current, async () => {
      try {
        if (!current()) return;
        await this.store.update((state) => {
          if (!current()) return;
          state.monitorPreference = enabled;
        });
        if (!current()) return;
        this.preview.cancel('monitor_control');
        this.status.monitor = 'unknown';
        await this.provider.session(async (obs) => {
          await this.reconcilePreview(obs, this.epoch, current);
          const { found, unconfirmed } = await this.syncMonitors(obs, current);
          if (!current()) throw new Error('music_cancelled');
          if (!found) throw new Error('music_source_missing');
          if (unconfirmed) throw new Error('music_monitor_unconfirmed');
        });
      } catch (error) {
        if (
          current() &&
          (!(error instanceof Error) || error.message !== 'music_monitor_unconfirmed')
        )
          this.status.monitor = 'unknown';
        throw error;
      }
    }).catch((error) => {
      if (error instanceof Error && error.message === 'music_cancelled') return;
      throw error;
    });
  }
  /** Only called by an actual, current Take start. Never reconstructed from scene snapshots. */
  opening(key: string, track?: MusicTrack) {
    const t = this.truth();
    if (
      this.closed ||
      this.provider.managed === false ||
      this.isHeld() ||
      this.manual ||
      this.isStingerHeld() ||
      !t.production ||
      t.phase !== 'gameplay'
    )
      return;
    if (this.store.state.consumed.includes(key)) return;
    this.preview.cancel('opening_take');
    this.pendingOpening = {
      key,
      expires: this.now() + 1000,
      scope: musicOpeningScope(t.program),
      collectionRevision: this.provider.collectionRevision,
      ...(track ? { track } : {}),
    };
  }
  private choose(group: MusicGroup, key: string, previous?: MusicTrack, manual = false) {
    const spec = this.store.state.config.groups[group];
    const tracks = spec.tracks.filter((t) => !this.failed.get(key)?.has(t.id));
    if ((!manual && !spec.enabled) || !tracks.length) return null;
    if (!looping(group)) return tracks[0]!;
    if (spec.order === 'shuffle') {
      const candidates =
        tracks.length > 1
          ? tracks.filter((t) =>
              previous?.entryId ? t.entryId !== previous.entryId : t !== previous,
            )
          : tracks;
      const pool = candidates.length ? candidates : tracks;
      return pool[Math.floor(this.random() * pool.length)]!;
    }
    return tracks[
      (tracks.findIndex((t) =>
        previous?.entryId ? t.entryId === previous.entryId : t.id === previous?.id,
      ) +
        1) %
        tracks.length
    ]!;
  }
  private async reconcilePreview(
    obs: MusicDevice,
    epoch: number,
    valid: () => boolean,
    safe = false,
  ) {
    const previewOwned = this.preview.busy;
    await this.preview.reconcile(
      obs,
      epoch,
      valid,
      safe,
      (uuid) => this.expectedStops.set('stinger', uuid),
      () => this.holdForPreviewControl(valid),
    );
    if (previewOwned && !this.preview.busy) this.expectedStops.delete('stinger');
  }
  tick(): Promise<void> {
    return this.reconcileTick(false);
  }

  private queueTick(valid: () => boolean = () => !this.closed): Promise<boolean> {
    return this.queueWork(async () => {
      if (!valid()) return false;
      await this.reconcileTick(true);
      return true;
    });
  }

  private async reconcileTick(explicit: boolean): Promise<void> {
    if (this.closed) return;
    if (this.store.failure && this.preview.busy) this.preview.cancel('storage_unavailable');
    if (this.store.failure && !this.preview.busy) {
      this.status.failure = 'load_failed';
      this.status.playback = 'unknown';
      this.status.message = '本机音乐配置无法读取，音乐已停用。请保留原文件并检查本机配置。';
      return;
    }
    if (!this.store.ready && !this.preview.busy) return;
    if (this.store.ready && !this.legacyExternalHoldChecked) {
      this.legacyExternalHoldChecked = true;
      if (this.store.state.held && this.store.state.holdReason === 'external')
        await this.store.hold(false);
      if (this.store.state.stingerHeld)
        await this.store.update((state) => {
          delete state.stingerHeld;
        });
    }
    const truth = this.truth();
    const map = musicMapKey(truth.program);
    const phase = truth.phase;
    this.expireObsYields(truth, map);
    const pause = phase === 'gameplay' && musicPause(truth.program);
    const collectionRevision = this.provider.collectionRevision;
    const managed = this.provider.managed !== false;
    const now = this.now();
    if (
      !managed ||
      (this.pendingOpening &&
        (this.pendingOpening.expires < now ||
          this.pendingOpening.collectionRevision !== collectionRevision ||
          this.pendingOpening.scope !== musicOpeningScope(truth.program)))
    )
      this.pendingOpening = null;
    // Invalidate synchronously even while an OBS request is awaiting its reply.
    const preliminary = JSON.stringify([
      truth.production,
      managed,
      collectionRevision,
      musicOpeningScope(truth.program),
      phase,
      map,
      truth.program.clock?.phase,
      (truth.program.clock?.endsInSeconds ?? 999) <= 5,
      truth.active,
      this.isHeld(),
      this.store.automaticEnabled,
      this.store.state.config,
      this.store.state.master,
      this.store.state.muted,
    ]);
    const changed = preliminary !== this.desiredKey;
    if (changed) {
      this.desiredKey = preliminary;
      this.generation++;
    }
    if (!managed) {
      this.status.connection = 'idle';
      this.status.failure = null;
      this.status.message = null;
      this.status.bgm = null;
      this.status.stinger = null;
      this.setBgmStatus({ state: 'unknown', cursorMs: null, durationMs: null });
      return;
    }
    if (!explicit && this.activeWork) return;
    const { bgm, stinger } = this.store.state;
    if (
      !explicit &&
      !this.monitorNeedsSync() &&
      !truth.production &&
      !this.manual &&
      !this.unknownControl &&
      (!bgm || bgm.finished) &&
      (!stinger || stinger.finished) &&
      !this.preview.busy
    ) {
      this.status.connection = 'idle';
      return;
    }
    // Facts still invalidate every 100 ms; steady media polling is bounded, fades remain smooth.
    const interval = this.status.failure
      ? 5000
      : Object.keys(this.fades).length || this.preview.busy
        ? 100
        : 250;
    if (!explicit && !changed && !this.pendingOpening && this.now() - this.lastPoll < interval)
      return;
    this.lastPoll = this.now();
    const generation = this.generation;
    const run = () => this.reconcilePlayback(truth, map, pause, collectionRevision, generation);
    return explicit ? run() : this.queueWork(run);
  }

  private async reconcilePlayback(
    truth: MusicTruth,
    map: string,
    pause: boolean,
    collectionRevision: number | undefined,
    generation: number,
  ): Promise<void> {
    this.expireObsYields(truth, map);
    const currentCollection = () =>
      this.provider.managed !== false && collectionRevision === this.provider.collectionRevision;
    const valid = () => !this.closed && generation === this.generation && currentCollection();
    if (!valid()) return;
    try {
      if (this.store.failure || !this.store.ready) {
        const cleanupCurrent = () => !this.closed && currentCollection();
        await this.provider.session(async (obs, epoch) => {
          await this.reconcilePreview(obs, epoch, cleanupCurrent);
          if (valid()) {
            this.status.connection = 'connected';
            this.status.failure = null;
            this.status.message = null;
          }
        });
        if (valid()) this.operationFailures.clear('music_operation_recovered');
        return;
      }
      if (pause && this.store.state.pause?.map !== map)
        await this.store.update((s) => {
          s.pause = { map, id: randomUUID() };
        });
      else if (!pause && truth.program.status.telemetry === 'fresh' && this.store.state.pause)
        await this.store.update((s) => {
          s.pause = null;
        });
      const cue = this.resolveAutomaticCue(truth, map);
      const opening = this.store.automaticEnabled && valid() ? this.pendingOpening : null;
      if (!valid()) return;
      this.pendingOpening = null;
      const hasSources = Object.values(this.store.state.sources).some(Boolean);
      const configured =
        cue &&
        (this.manual || this.store.state.config.groups[cue.group].enabled) &&
        this.store.state.config.groups[cue.group].tracks.length;
      if (!hasSources && !configured && !opening && !this.preview.busy) {
        this.status.connection = 'idle';
        return;
      }
      this.driftTick++;
      await this.provider.session(async (obs, epoch) => {
        if (!valid()) return;
        const collectionChanged =
          this.observedCollectionRevision !== undefined &&
          this.observedCollectionRevision !== collectionRevision;
        if (this.epoch !== epoch || collectionChanged) this.externalDriftCounts.clear();
        if (collectionChanged) {
          this.fades = {};
          this.appliedVolumes.clear();
          this.expectedStops.clear();
        }
        this.observedCollectionRevision ??= collectionRevision;
        if (this.manual) this.manual.epoch = epoch;
        this.epoch = epoch;
        this.status.connection = 'connected';
        this.status.failure = null;
        this.status.message = null;
        if (this.isExternalHold()) {
          await this.observeHeldPlayback(obs, valid);
          if (valid()) await this.syncMonitors(obs, valid);
          if (this.unknownControl && valid())
            this.status.message = '音乐控制未确认，请在 OBS 核对后停止音乐或恢复自动。';
          return;
        }
        const previewOwned = this.preview.busy;
        if (configured || opening) this.preview.programPriority();
        const currentTruth = this.truth();
        const p = currentTruth.program;
        const previewSafe =
          !this.pendingOpening &&
          !opening &&
          (currentTruth.phase !== 'gameplay' ||
            Boolean(musicCue(currentTruth, this.store.state.pause?.id ?? null)));
        await this.reconcilePreview(obs, epoch, valid, previewSafe);
        if (!valid()) return;
        if (this.preview.busy) {
          await this.syncMonitors(obs, valid);
          return;
        }
        if (this.unknownControl) {
          await this.refreshBgmPlaybackStatus(obs, valid, true);
          if (!valid()) return;
          if (this.status.playback === 'unknown') {
            this.status.message = '音乐控制未确认，请在 OBS 核对后停止音乐或恢复自动。';
            return;
          }
          this.unknownControl = false;
          this.status.message = null;
        }
        // Observe both existing layers before changing a cue or attributing a stop to the system.
        // OBS can stop inactive media during the collection swap. A fresh
        // observation establishes playback again before attributing drift.
        const observed = collectionChanged
          ? new Map<MusicLayer, LayerMediaSnapshot>()
          : await this.observeManualControls(obs, valid, previewOwned);
        if (!observed) return;
        await this.layer(obs, 'bgm', cue, valid, observed.get('bgm'), collectionChanged);
        let stingerCue: MusicCue | null | undefined;
        if (
          opening &&
          opening.scope === musicOpeningScope(p) &&
          opening.expires >= this.now() &&
          valid() &&
          !this.isHeld()
        ) {
          await this.store.consume(opening.key); // At-most-once across uncertain RPCs / process restarts.
          stingerCue = {
            group: 'opening',
            key: opening.key,
            scope: opening.scope,
            ...(opening.track ? { track: opening.track } : {}),
          };
        } else if (!previewOwned && !this.isStingerHeld()) {
          stingerCue = collectionChanged
            ? null
            : resolveRetainedStingerCue(
                truth,
                Boolean(this.manual),
                this.isHeld(),
                this.store.state.stinger,
              );
        }
        if (stingerCue !== undefined)
          await this.layer(
            obs,
            'stinger',
            stingerCue,
            valid,
            observed.get('stinger'),
            collectionChanged,
          );
        if (valid()) this.observedCollectionRevision = collectionRevision;
        await this.syncMonitors(obs, valid);
      });
      if (valid()) this.operationFailures.clear('music_operation_recovered');
    } catch (error) {
      if (
        this.closed ||
        !currentCollection() ||
        (error instanceof Error && error.message === 'music_cancelled')
      )
        return;
      const failure = musicFailure(error);
      try {
        const diagnostic = diagnosticValue(error);
        this.operationFailures.record(
          'music_operation_failed',
          JSON.stringify([this.epoch, collectionRevision, failure.code]),
          { error: diagnostic, code: failure.code },
        );
      } catch {
        this.store.previewEvent('music_operation_failed', { error, code: failure.code });
      }
      if (valid()) {
        this.preview.unavailable(error);
        this.status.failure = failure.code;
        this.status.connection = failure.code === 'obs_disconnected' ? 'unavailable' : 'connected';

        if (!valid()) return;
        this.status.playback = 'unknown';
        this.status.cursorMs = null;
        this.status.durationMs = null;
        this.status.monitor = 'unknown';
        this.status.message = failure.message;
      }
    }
  }
  private manualControlObserved(
    layer: MusicLayer,
    state: MusicMediaState,
    muted: boolean | undefined,
    volume: number | undefined,
    immediate = false,
  ) {
    if ((layer === 'bgm' ? this.isHeld() : this.isStingerHeld()) || this.resumeLayers.has(layer)) {
      this.externalDriftCounts.delete(layer);
      return false;
    }
    const saved = this.store.state[layer];
    if ((saved?.finished || saved?.suspended) && ['stopped', 'ended', 'empty'].includes(state))
      this.expectedStops.delete(layer);
    const playing = state === 'playing';
    const expectedVolume =
      this.appliedVolumes.get(layer) ??
      (saved ? this.effectiveVolume(saved.group, saved.track) : null);
    const definiteExternal =
      // A registered source or a monitor receipt is not an active formal playback grant.
      (playing &&
        (!saved || saved.finished) &&
        this.expectedStops.get(layer) !== this.store.state.sources[layer]) ||
      (muted === true && !this.store.state.muted) ||
      Boolean(layer === 'bgm' && this.manual?.paused && playing) ||
      (state === 'paused' && !(layer === 'bgm' && this.manual?.paused));
    if (definiteExternal) {
      this.externalDriftCounts.delete(layer);
      return true;
    }
    const transientMismatch = Boolean(
      saved &&
      !saved.finished &&
      !saved.suspended &&
      !this.fades[layer] &&
      ((state === 'stopped' &&
        this.appliedVolumes.has(layer) &&
        this.expectedStops.get(layer) !== this.store.state.sources[layer]) ||
        (playing &&
          typeof volume === 'number' &&
          Number.isFinite(volume) &&
          expectedVolume !== null &&
          Math.abs(volume - expectedVolume) > 0.03)),
    );
    if (!transientMismatch) {
      this.externalDriftCounts.delete(layer);
      return false;
    }
    if (immediate) return true;
    const previous = this.externalDriftCounts.get(layer);
    if (previous && previous.tick === this.driftTick) return previous.count >= 2;
    const count = (previous?.count ?? 0) + 1;
    this.externalDriftCounts.set(layer, { count, tick: this.driftTick });
    return count >= 2;
  }
  private async holdForObsControl(layer?: MusicLayer) {
    this.externalDriftCounts.clear();
    const scope = this.yieldScope();
    if (layer === 'stinger') {
      this.yieldedStingerPhase = scope;
      return;
    }
    this.commandRevision++;
    this.manual = null;
    this.preview.cancel('manual_control');
    this.resetPlaybackIntent();
    this.yieldedPhase = scope;
  }
  private async yieldToObsControl(
    layer: MusicLayer,
    { media, mute, volume }: LayerMediaSnapshot,
    immediate = false,
    fileChanged = false,
  ): Promise<boolean> {
    if (!this.manualControlObserved(layer, media.state, mute, volume, immediate) && !fileChanged)
      return false;
    await this.holdForObsControl(layer);
    return true;
  }
  private async holdForPreviewControl(valid: () => boolean) {
    if (!valid()) return;
    if (!this.manual) return this.holdForObsControl();
    this.yieldedStingerPhase = this.yieldScope();
  }
  private async observeHeldPlayback(obs: MusicDevice, valid: () => boolean) {
    this.status.stinger = null;
    const name = await obs.hasSource(this.store, 'bgm', valid);
    if (!valid()) return;
    if (!name) {
      this.status.bgm = null;
      this.setBgmStatus({ state: 'unknown', cursorMs: null, durationMs: null }, null);
    } else {
      const { media, volume, mute, settings } = await this.readLayerMedia(
        obs,
        this.store.state.sources.bgm!,
      );
      if (!valid()) return;
      const saved = this.store.state.bgm;
      this.setBgmStatus(media, saved?.track);
      const path = saved ? await this.store.trackPath(saved.track.id).catch(() => null) : null;
      if (!valid()) return;
      const matches = path && settings === path;
      this.status.bgm =
        saved && matches && !saved.finished
          ? {
              group: saved.group,
              track: saved.track.name,
              playbackId: saved.key,
              volume:
                mute === true
                  ? 0
                  : typeof volume === 'number' && Number.isFinite(volume)
                    ? Math.min(1, Math.max(0, volume))
                    : this.effectiveVolume(saved.group, saved.track),
            }
          : null;
      this.status.segmentStartMs = this.status.bgm ? saved!.track.startMs : null;
      this.status.segmentEndMs = this.status.bgm ? saved!.track.endMs : null;
    }
    const stinger = this.store.state.stinger;
    if (stinger && !stinger.finished) {
      const stingerName = await obs.hasSource(this.store, 'stinger', valid);
      if (stingerName && valid()) {
        const stingerArgs = { sourceId: this.store.state.sources.stinger };
        const [stingerMedia, stingerSettings, stingerPath] = await Promise.all([
          obs.mediaStatus(stingerArgs),
          obs.mediaFile(stingerArgs),
          this.store.trackPath(stinger.track.id).catch(() => null),
        ]);
        if (!valid()) return;
        if (
          stingerPath &&
          stingerSettings === stingerPath &&
          ['playing', 'paused'].includes(observedPlayback(stingerMedia.state))
        )
          this.status.stinger = stinger.track.name;
      }
    }
  }
  private async observeManualControls(
    obs: MusicDevice,
    valid: () => boolean,
    skipStinger = false,
  ): Promise<Map<MusicLayer, LayerMediaSnapshot> | null> {
    const observed = new Map<MusicLayer, LayerMediaSnapshot>();
    if (this.isHeld()) return observed;
    for (const layer of ['bgm', 'stinger'] as const) {
      if ((skipStinger || this.isStingerHeld()) && layer === 'stinger') continue;
      if (!this.store.state.sources[layer] || this.resumeLayers.has(layer)) continue;
      const name = await obs.hasSource(this.store, layer, valid);
      if (!name) continue;
      const device = obs.checkCalls(() => {
        if (!valid()) throw new Error('music_cancelled');
      });
      const read = await this.readLayerMedia(
        device,
        this.store.state.sources[layer]!,
        undefined,
        false,
      );
      if (!valid()) throw new Error('music_cancelled');
      if (layer === 'bgm') this.status.playback = observedPlayback(read.media.state);
      if (await this.yieldToObsControl(layer, read)) {
        if (layer === 'bgm') return null;
      } else {
        observed.set(layer, read);
      }
    }
    return observed;
  }
  private async waitAfterRestart(
    obs: MusicDevice,
    layer: MusicLayer,
    sourceId: string,
    cursorMs: number,
    valid: () => boolean,
  ) {
    const { program } = this.truth();
    const target = this.store.state[layer];
    const record = (mediaState: MusicMediaState, result: string, reason?: string) =>
      this.store.previewEvent('music_playback_observed', {
        layer,
        group: target?.group ?? null,
        trackId: target?.track.id ?? null,
        scope: target?.scope ?? null,
        matchId: program.match?.matchId ?? null,
        cursor: program.cursor,
        mediaState,
        result,
        reason,
      });
    const deadline = Date.now() + 2000;
    while (valid()) {
      const media = await obs.mediaStatus({ sourceId });
      const mute = await obs.mute({ sourceId });
      if (!valid()) throw new Error('music_cancelled');
      if ((mute === true && !this.store.state.muted) || media.state === 'paused') {
        await this.holdForObsControl(layer);
        record(media.state, 'yielded', 'obs_manual_control');
        return false;
      }
      if (media.state === 'playing') {
        const volume = await obs.volume({ sourceId });
        if (!valid()) throw new Error('music_cancelled');
        if (this.manualControlObserved(layer, media.state, false, volume, true)) {
          await this.holdForObsControl(layer);
          record(media.state, 'yielded', 'obs_manual_control');
          return false;
        }
        if (cursorMs) await obs.setMediaCursor({ sourceId, cursorMs: cursorMs });
        record(media.state, 'confirmed');
        return true;
      }
      if (Date.now() >= deadline) {
        record(media.state, 'unconfirmed', 'music_media_start_timeout');
        throw new Error('music_media_start_timeout');
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('music_cancelled');
  }
  private async layer(
    obs: MusicDevice,
    layer: MusicLayer,
    cue: MusicCue | null,
    valid: () => boolean,
    preRead?: LayerMediaSnapshot,
    collectionChanged = false,
  ) {
    const device = obs.checkCalls(() => {
      if (!valid()) throw new Error('music_cancelled');
    });
    let saved = this.store.state[layer];
    const spec = cue ? this.store.state.config.groups[cue.group] : null;
    const enabled = Boolean(
      cue && (this.manual?.cue === cue || spec?.enabled) && (cue.track || spec?.tracks.length),
    );
    if (!preRead && !(await obs.hasSource(this.store, layer, valid))) {
      if (enabled) throw new Error('music_source_missing');
      return;
    }
    saved = this.store.state[layer];
    const sourceId = this.store.state.sources[layer]!;
    const args = { sourceId };
    const {
      media,
      mute: initialMute,
      volume,
      settings,
    } = await this.readLayerMedia(device, sourceId, preRead, !preRead || enabled);
    const stop = () => this.stopMedia(obs, layer, sourceId, valid, false);
    let mute = initialMute;
    const resuming = this.resumeLayers.has(layer);
    if (resuming) {
      await device.setMute({ ...args, muted: this.store.state.muted });
      this.resumeLayers.delete(layer);
      mute = this.store.state.muted;
    }
    const state = media.state;
    if (layer === 'bgm') this.setBgmStatus(media, saved?.track);
    const active = state === 'playing' || state === 'opening' || state === 'buffering';
    const markStatus = (p: Playback | null) => {
      if (layer === 'bgm')
        this.status.bgm =
          p && !p.finished
            ? {
                group: p.group,
                track: p.track.name,
                playbackId: p.key,
                volume: this.effectiveVolume(p.group, p.track),
              }
            : null;
      else this.status.stinger = p && !p.finished ? p.track.name : null;
    };
    if (
      !preRead &&
      !resuming &&
      !collectionChanged &&
      (await this.yieldToObsControl(layer, { media, mute, volume }))
    ) {
      markStatus(null);
      return;
    }
    if (!enabled) {
      // Gameplay/stale/manual stop bypass ordinary fades. No delayed work can delay a cut.
      delete this.fades[layer];
      if (active || state === 'paused') await stop();
      if (saved && !saved.suspended)
        await this.store.update((s) => {
          const program = this.truth().program;
          const finished =
            layer === 'stinger' ||
            (program.status.telemetry === 'fresh' &&
              program.map.phase === 'live' &&
              ['mapVictory', 'matchVictory'].includes(saved!.group));
          if (finished)
            s.consumed = [...s.consumed.filter((key) => key !== saved!.key), saved!.key].slice(-64);
          s[layer] = {
            ...saved!,
            finished: saved!.finished || finished,
            suspended: true,
            cursorMs: Math.max(0, Number(media.cursorMs) || 0),
          };
        });
      markStatus(null);
      return;
    }
    const matching =
      saved?.key === cue!.key &&
      saved.group === cue!.group &&
      (cue!.track ? [cue!.track] : spec!.tracks).some(
        (t) =>
          (t.entryId && saved!.track.entryId
            ? t.entryId === saved!.track.entryId
            : t.id === saved!.track.id) &&
          t.startMs === saved!.track.startMs &&
          t.endMs === saved!.track.endMs,
      );
    const stopAndClear = async () => {
      if (active) await stop();
      markStatus(null);
    };
    if (matching && saved!.finished) {
      await stopAndClear();
      return;
    }
    if (matching && saved) {
      const targetVolume = this.effectiveVolume(saved.group, saved.track);
      const file = settings;
      const expectedPath = await this.store.trackPath(saved.track.id).catch(() => null);
      if (!expectedPath || file !== expectedPath) {
        await stopAndClear();
        await this.fail(layer, saved, 'music_source_file_changed', state);
        return;
      }
      const syncVolume = async (at: number, clearFade: boolean) => {
        const gain = this.computedLayerGain(
          layer,
          saved!,
          media,
          targetVolume,
          spec!.fadeOutMs,
          at,
          clearFade,
        );
        if (
          valid() &&
          (!clearFade || !this.externalDriftCounts.has(layer)) &&
          Math.abs(gain - Number(volume)) > 0.0001
        )
          await device.setVolume({ ...args, gain });
        if (valid()) this.appliedVolumes.set(layer, gain);
        markStatus(saved);
      };
      if (layer === 'bgm' && this.manual?.paused && state === 'paused') {
        await syncVolume(this.manual.pausedAt ?? this.now(), false);
        return;
      }
      if (saved.suspended) {
        await this.store.update((s) => {
          s[layer] = { ...saved!, suspended: false };
        });
        if (active) {
          await device.setVolume({ ...args, gain: targetVolume });
          this.appliedVolumes.set(layer, targetVolume);
        } else if (
          !(await this.startLayerPlayback(
            obs,
            layer,
            args.sourceId,
            spec!.fadeInMs,
            targetVolume,
            saved.cursorMs,
            valid,
          ))
        )
          return;
        markStatus(saved);
        return;
      }
      const segmentEnded =
        saved.track.endMs !== null && Number(media.cursorMs) >= saved.track.endMs;
      if (state === 'error' || state === 'empty') {
        await this.fail(layer, saved, 'music_media_unavailable', state);
        return;
      }
      if (state === 'ended' || segmentEnded || (layer === 'bgm' && this.nextRequested)) {
        this.nextRequested = false;
        if (segmentEnded || active) await stop();
        if (!looping(saved.group)) {
          await this.store.update((s) => {
            s[layer] = { ...saved!, finished: true };
            s.consumed = [...s.consumed.filter((key) => key !== saved!.key), saved!.key].slice(-64);
          });
          delete this.fades[layer];
          markStatus(null);
          return;
        }
      } else if (active) {
        await syncVolume(this.now(), true);
        return; // Reconcile an existing source without Restart or seek.
      } else if (this.appliedVolumes.has(layer) || state !== 'stopped') return;
    }
    // Ordinary BGM changes fade out incrementally. They never block polling or emergency stop.
    if (!collectionChanged && !matching && active && saved && layer === 'bgm') {
      const oldSpec = this.store.state.config.groups[saved.group];
      const fade = this.fades[layer];
      if (!fade?.stop)
        this.fades[layer] = {
          sourceId: args.sourceId,
          from:
            this.effectiveVolume(saved.group, saved.track) > 0
              ? Number(volume) / this.effectiveVolume(saved.group, saved.track)
              : 1,
          to: 0,
          at: this.now(),
          ms: oldSpec.fadeOutMs,
          stop: true,
        };
      if (await this.fade(obs, layer, valid)) return;
    }
    const track =
      cue!.track ?? this.choose(cue!.group, cue!.key, matching ? saved?.track : undefined);
    if (!track) {
      this.status.message = '本组曲目均无法播放，保持静音。请检查音频文件或重新选曲。';
      markStatus(null);
      return;
    }
    const targetVolume = this.effectiveVolume(cue!.group, track);
    const path = await this.store.trackPath(track.id).catch(() => null);
    saved = {
      group: cue!.group,
      key: cue!.key,
      ...(cue!.scope ? { scope: cue!.scope } : {}),
      track,
      configRevision: this.store.state.configRevision,
      finished: false,
      suspended: Boolean(path),
      cursorMs: track.startMs,
    };
    if (!path) {
      await this.fail(layer, saved, 'music_track_file_missing', state);
      return;
    }
    // Persist intent before issuing a start; on restart a one-shot is only reconciled, never replayed.
    await this.store.update((s) => {
      s[layer] = saved;
    });
    if (!valid()) return;
    await stop();
    await device.loadMedia({ ...args, path });
    this.expectedStops.delete(layer);
    if (
      !(await this.startLayerPlayback(
        obs,
        layer,
        args.sourceId,
        spec!.fadeInMs,
        targetVolume,
        track.startMs,
        valid,
      ))
    )
      return;
    await this.store.update((s) => {
      if (s[layer]?.key === saved.key && s[layer]?.track.id === saved.track.id)
        s[layer] = { ...saved, suspended: false };
    });
    markStatus(saved);
    if (layer === 'bgm' && valid()) this.setBgmStatus(await device.mediaStatus(args), saved.track);
  }
  private async fail(
    layer: MusicLayer,
    saved: Playback,
    reason: string,
    mediaState: MusicMediaState,
  ) {
    this.store.previewEvent('music_playback_observed', {
      layer,
      trackId: saved.track.id,
      group: saved.group,
      scope: saved.scope,
      result: 'failed',
      mediaState,
      reason,
    });
    const failed = this.failed.get(saved.key) ?? new Set<string>();
    failed.add(saved.track.id);
    this.failed.set(saved.key, failed);
    while (this.failed.size > 64) this.failed.delete(this.failed.keys().next().value!);
    await this.store.update((s) => {
      s[layer] = null;
    });
    this.status.message = '当前曲目无法播放，已跳过；曲库全部无效时保持静音。';
  }
  /** Returns true while fade-out is still running. */
  private async fade(obs: MusicDevice, layer: MusicLayer, valid: () => boolean) {
    const fade = this.fades[layer];
    if (!fade || !valid()) return false;
    const progress = fade.ms ? Math.min(1, Math.max(0, (this.now() - fade.at) / fade.ms)) : 1;
    const saved = this.store.state[layer];
    const target = saved ? this.effectiveVolume(saved.group, saved.track) : 0;
    const volume = target * (fade.from + (fade.to - fade.from) * progress);
    await obs.setVolume({ sourceId: fade.sourceId, gain: volume });
    this.appliedVolumes.set(layer, volume);
    if (progress === 1 && valid()) {
      if (fade.stop) await this.stopMedia(obs, layer, fade.sourceId, valid, false);
      delete this.fades[layer];
    }
    return fade.stop && progress < 1;
  }
  async close() {
    const previewOwned = this.preview.busy;
    this.preview.cancel('shutdown');
    this.commandRevision++;
    this.resumeLayers.clear();
    this.closed = true;
    this.invalidate();
    this.operationFailures.clear();
    const deadline = Date.now() + 4000;
    let closing = true;
    const current = () => closing && Date.now() < deadline;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let localWriteFailure: unknown;
    const cleanup = async () => {
      await this.activeWork;
      if (!current()) throw new Error('music_close_timeout');
      if (!Object.values(this.store.state.sources).some(Boolean)) return;
      await this.provider.session(async (rpc, epoch) => {
        const guard = () => {
          if (!current()) throw new Error('music_close_timeout');
        };
        const obs = rpc.guardWrites(guard).checkCalls(guard, true);
        // The audition owner checks external edits, confirms STOP, then restores its lease.
        // Clearing or yielding a persisted lease cannot grant formal media control.
        do {
          await this.reconcilePreview(obs, epoch, current);
          if (this.preview.busy) await new Promise((resolve) => setTimeout(resolve, 50));
        } while (this.preview.busy && current());
        guard();
        if (this.isExternalHold()) return;
        // Closing is also a control boundary: the last poll may predate an OBS edit.
        let observed: Map<MusicLayer, LayerMediaSnapshot> | null;
        try {
          observed = await this.observeManualControls(obs, current, previewOwned);
          if (!observed) return;
        } catch (error) {
          // The observer sets the in-memory hold before persisting it.
          if (this.isExternalHold()) localWriteFailure = error;
          throw error;
        }
        for (const layer of ['bgm', 'stinger'] as const) {
          const playback = this.store.state[layer];
          if (
            !playback ||
            playback.finished ||
            (layer === 'stinger' && (previewOwned || this.isStingerHeld()))
          )
            continue;
          const pre = observed.get(layer);
          if (!pre && !(await obs.hasSource(this.store, layer, current))) continue;
          const sourceId = this.store.state.sources[layer]!;
          const [read, path] = await Promise.all([
            this.readLayerMedia(obs, sourceId, pre),
            this.store.trackPath(playback.track.id),
          ]);
          const { media, mute, volume, settings } = read;
          guard();
          try {
            if (
              await this.yieldToObsControl(layer, read, true, Boolean(path && settings !== path))
            ) {
              if (layer === 'bgm') return;
              continue;
            }
          } catch (error) {
            localWriteFailure = error;
            throw error;
          }
          if (
            !path ||
            observedPlayback(media.state) === 'unknown' ||
            typeof mute !== 'boolean' ||
            typeof volume !== 'number' ||
            !Number.isFinite(volume)
          )
            throw new Error('music_close_media_unconfirmed');
          await this.stopMedia(obs, layer, sourceId, current);
          try {
            await this.store.update((s) => {
              guard();
              const saved = s[layer];
              if (saved)
                s[layer] = {
                  ...saved,
                  suspended: true,
                  finished: saved.finished || layer === 'stinger',
                  cursorMs: saved.suspended
                    ? saved.cursorMs
                    : Math.max(0, Number(media.cursorMs) || 0),
                };
            });
          } catch (error) {
            localWriteFailure = error;
            throw error;
          }
          if (layer === 'stinger') await this.preview.syncMonitor(obs, current);
        }
      });
    };
    try {
      await Promise.race([
        cleanup(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('music_close_timeout')), 4000);
        }),
      ]);
      this.store.previewEvent('music_close', {
        result: this.preview.busy ? 'unconfirmed' : 'success',
      });
    } catch (error) {
      this.store.previewEvent('music_close', { result: 'unconfirmed', error });
    } finally {
      closing = false;
      if (timer) clearTimeout(timer);
      await this.provider.close();
    }
    if (localWriteFailure)
      throw new Error('music_local_close_unconfirmed', { cause: localWriteFailure });
  }
}
