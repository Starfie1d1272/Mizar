import { createHash, randomUUID } from 'node:crypto';
import type { ObsAudioBindCommand } from '@mizar/protocol/obs';
import type { MixerChannelStatus, MixerCommand, MixerCommandResult } from '@mizar/protocol/mixer';
import { AudioMeter } from './audio-meter.js';
import {
  readAudioDevices,
  readAudioDeviceDiagnostics,
  setAudioDevice,
  type AudioDeviceCommand,
} from './audio-device-settings.js';
import { obsErrorEvidence } from './prepare-readiness.js';
import type { ObsAudioPreferences, ObsAudioRouting } from './audio-routing.js';
import type { GameAudioController } from './audio-policy-controller.js';
import { commentaryWindows } from './remote-commentary.js';
import { OBS_COLLECTION } from './desired-state.js';
import { ensureAudioInput, prepareAudioBindings, resolveCommentary } from './audio-setup.js';
import { reconcileManagedAudio } from './managed-audio.js';
import type { ObsConfigStore } from './config.js';
import { assertNoVideoOutput, ObsPreparationWriteBlocked } from './video-transaction.js';
import { guardedPreparationWrites, type ObsFinding, type ObsRpc } from './reconcile.js';

export interface ObsAudioCoordinatorHost {
  readonly configStore: ObsConfigStore;
  readonly audioRouting: ObsAudioRouting | undefined;
  readonly browserBaseUrl: string;
  diagnostic: (stage: string, error: unknown) => void;
  observe: <T>(read: () => Promise<T>) => Promise<T>;
  serial: <T>(operation: () => Promise<T>) => Promise<T>;
  configurationMutation: <T>(operation: () => Promise<T>) => Promise<T>;
  withObs: <T>(
    operation: (obs: ObsRpc, endpoint: string) => Promise<T>,
    options?: { timeoutMs?: number; diagnosticStage?: string; observe?: 'audio' | 'collection' },
  ) => Promise<T>;
  withReadObs: <T>(
    operation: (obs: ObsRpc, endpoint: string) => Promise<T>,
    timeoutMs?: number,
  ) => Promise<T>;
  observationValidity: () => () => boolean;
}

export class ObsAudioCoordinator {
  private commentaryChoices = new Map<
    string,
    { window: string; revision: string; endpoint: string; probe: string; until: number }
  >();
  private readonly warnings: Partial<Record<'setup' | 'commentary' | 'music', ObsFinding>> = {};
  private readonly audioMeter: AudioMeter;

  constructor(private readonly host: ObsAudioCoordinatorHost) {
    this.audioMeter = new AudioMeter(host.configStore, undefined, (error, password) =>
      host.diagnostic('obs_audio_meter', obsErrorEvidence(error, password)),
    );
  }
  private get routing() {
    if (!this.host.audioRouting) throw new Error('audio_routing_unavailable');
    return this.host.audioRouting;
  }

  setWarning(slot: 'setup' | 'commentary' | 'music', finding: ObsFinding): void {
    this.warnings[slot] = finding;
  }

  clearWarning(slot: 'setup' | 'commentary' | 'music'): void {
    delete this.warnings[slot];
  }

  warningSnapshot(): Partial<Record<'setup' | 'commentary' | 'music', ObsFinding>> {
    return { ...this.warnings };
  }

  clearCommentaryChoices() {
    this.commentaryChoices.clear();
  }
  sampleAudioMeters(valid: () => boolean) {
    return this.host.observe(() => {
      const current = this.host.observationValidity();
      return this.audioMeter.sample(() => current() && valid());
    });
  }
  readAudioDevices() {
    return this.host.observe(() =>
      this.host.withReadObs(
        async (obs) => ({
          ...(await readAudioDevices(obs)),
          desktopMode: (await this.routing.preferences()).mode === 'desktop',
        }),
        12000,
      ),
    );
  }
  readAudioDeviceDiagnostics() {
    return this.host.observe(() => this.host.withReadObs(readAudioDeviceDiagnostics, 12000));
  }
  setAudioDevice(command: AudioDeviceCommand) {
    return this.host.configurationMutation(() =>
      this.host.withObs((obs) => setAudioDevice(obs, command), {
        timeoutMs: 12_000,
        diagnosticStage: 'audio_device_set',
        observe: 'collection',
      }),
    );
  }
  readAudioRouting() {
    if (!this.host.audioRouting) throw new Error('audio_routing_unavailable');
    return this.host.observe(() =>
      this.host.withReadObs((obs, endpoint) => this.host.audioRouting!.read(obs, endpoint), 12000),
    );
  }

  switchAudioMode(revision: string, mode: ObsAudioPreferences['mode'], selectionId?: string) {
    return this.host.configurationMutation(() =>
      this.host.withObs(
        async (obs, endpoint) => {
          const current = await this.routing.preferences();
          if (current.revision !== revision) throw new Error('audio_revision_changed');
          if (selectionId) {
            const status = await this.routing.read(obs, endpoint);
            if (!this.routing.isDesktopSelection(selectionId, status))
              throw new Error('audio_selection_changed');
          }
          const findings = await this.converge(obs, endpoint, current, mode, true);
          return { findings };
        },
        { timeoutMs: 45_000, diagnosticStage: 'audio_mode_switch', observe: 'collection' },
      ),
    );
  }

  private async converge(
    obs: ObsRpc,
    endpoint: string,
    current: ObsAudioPreferences,
    mode = current.mode,
    explicit = false,
    resolved?: Awaited<ReturnType<typeof resolveCommentary>>,
  ): Promise<ObsFinding[]> {
    const { browserBaseUrl } = this.host;
    if ((await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION)
      throw new Error('audio_collection_changed');
    const requested = { ...current, mode };
    const commentary =
      mode === 'independent'
        ? (resolved ?? (await resolveCommentary(obs, endpoint, browserBaseUrl, requested)))
        : null;
    const pending =
      mode === 'independent' && requested.commentary.mode !== 'disabled' && !commentary
        ? {
            code: 'commentary_pending',
            message: '解说来源尚未就绪。请启动解说应用或检查来源，再重新准备。',
          }
        : undefined;
    if (pending && explicit && current.mode !== mode)
      throw new Error('audio_commentary_unavailable');
    const { preferences, microphone, microphoneDefault } = await prepareAudioBindings(
      obs,
      endpoint,
      browserBaseUrl,
      requested,
    );
    if (mode === 'independent') preferences.bindings.remoteCommentary = commentary?.binding ?? null;

    // Save the intent before the first audible write so that preparation can repeat it.
    const intended = current.mode === mode ? current : await this.routing.save(current, requested);
    const desktop = mode === 'desktop' ? preferences.desktop!.inputUuid : undefined;
    const game = mode === 'independent' ? preferences.bindings.game!.inputUuid : undefined;
    const target = {
      ...(desktop ? { desktop } : {}),
      ...(game ? { game } : {}),
      ...(commentary ? { commentary: commentary.binding.inputUuid } : {}),
      microphone: microphone.inputUuid,
    };
    await reconcileManagedAudio(
      obs,
      browserBaseUrl,
      target,
      microphoneDefault,
      commentary?.window
        ? { inputUuid: commentary.binding.inputUuid, window: commentary.window }
        : undefined,
    );
    await this.routing.save(intended, { ...preferences, revision: intended.revision });
    if (pending) this.setWarning('commentary', pending);
    else this.clearWarning('commentary');
    this.clearWarning('setup');
    return pending ? [pending] : [];
  }

  private mixerRevision(routing: { revision: string; endpoint: string; collection: string }) {
    return createHash('sha256')
      .update(JSON.stringify([routing.revision, routing.endpoint, routing.collection]))
      .digest('hex');
  }
  private mixerRoleBinding(
    routing: Awaited<ReturnType<ObsAudioRouting['read']>>,
    role: 'game' | 'remoteCommentary' | 'microphone',
    endpoint?: string,
  ) {
    if (routing.desktop && role === 'game') {
      const valid = endpoint
        ? routing.desktop.endpoint === endpoint &&
          routing.desktop.collection === routing.collection &&
          routing.candidates.some(
            (input) =>
              input.uuid === routing.desktop!.inputUuid &&
              input.kind === routing.desktop!.inputKind,
          )
        : true;
      return { ...routing.desktop, valid, name: '桌面混音' };
    }
    if (routing.mode === 'desktop')
      return role === 'microphone' ? (routing.desktopMicrophone ?? null) : null;
    return routing.bindings[role];
  }
  private async mixerReadObs(obs: ObsRpc, endpoint: string) {
    if (!this.host.audioRouting) throw new Error('audio_routing_unavailable');
    const routing = await this.host.audioRouting.read(obs, endpoint);
    const channels = {} as Record<'game' | 'remoteCommentary' | 'microphone', MixerChannelStatus>;
    const unavailable = (
      name: string,
      control: 'unknown' | 'unbound',
      message?: string,
    ): MixerChannelStatus => ({
      name,
      volume: null,
      muted: null,
      control,
      ...(message ? { message } : {}),
    });
    for (const role of ['game', 'remoteCommentary', 'microphone'] as const) {
      const binding = this.mixerRoleBinding(routing, role, endpoint);
      if (
        role === 'remoteCommentary' &&
        (routing.mode === 'desktop' || routing.independentCommentaryDisabled)
      ) {
        channels[role] = unavailable(
          '远端解说',
          'unbound',
          routing.mode === 'desktop' ? '桌面混音中无法单独调整。' : '远端解说已停用。',
        );
        continue;
      }
      const name =
        binding?.name ??
        ({ game: '游戏', remoteCommentary: '远端解说', microphone: '麦克风' } as const)[role];
      if (!binding || !binding.valid) {
        channels[role] = unavailable(name, binding ? 'unknown' : 'unbound');
        continue;
      }
      const args = { inputUuid: binding.inputUuid };
      const [volume, mute] = await Promise.all([
        obs.call('GetInputVolume', args),
        obs.call('GetInputMute', args),
      ]);
      const known =
        typeof volume.inputVolumeMul === 'number' &&
        Number.isFinite(volume.inputVolumeMul) &&
        typeof mute.inputMuted === 'boolean';
      channels[role] = {
        name,
        volume: known ? (volume.inputVolumeMul as number) : null,
        muted: known ? (mute.inputMuted as boolean) : null,
        control: known ? 'available' : 'unknown',
      };
    }
    return { revision: this.mixerRevision(routing), channels, routing };
  }
  mixerRead() {
    return this.host.observe(() =>
      this.host.withReadObs((obs, endpoint) => this.mixerReadObs(obs, endpoint), 12000),
    );
  }
  mixerWrite(command: MixerCommand, gameAudio?: GameAudioController): Promise<MixerCommandResult> {
    return this.host.serial(() =>
      this.host
        .withObs<MixerCommandResult>(
          async (obs, endpoint) => {
            if (command.channel === 'music')
              return { status: 'rejected', message: '音频绑定已变化或不可用，请刷新。' };
            const role = command.channel;
            const routing = await this.routing.read(obs, endpoint);
            const binding = this.mixerRoleBinding(routing, role, endpoint);
            if (
              this.mixerRevision(routing) !== command.revision ||
              !binding?.valid ||
              (role === 'remoteCommentary' &&
                (routing.mode === 'desktop' || routing.independentCommentaryDisabled))
            )
              return { status: 'rejected', message: '音频绑定已变化或不可用，请刷新。' };
            const perform = async (): Promise<MixerCommandResult> => {
              const args = { inputUuid: binding.inputUuid };
              if (command.volume !== undefined)
                await obs.call('SetInputVolume', { ...args, inputVolumeMul: command.volume });
              if (command.muted !== undefined)
                await obs.call('SetInputMute', { ...args, inputMuted: command.muted });
              return { status: 'confirmed' };
            };
            if (role === 'game' && routing.mode === 'independent') {
              if (!gameAudio) return { status: 'rejected', message: '游戏音频控制不可用。' };
              return gameAudio.manual(perform);
            }
            return perform();
          },
          { timeoutMs: 12000, observe: 'audio' },
        )
        .catch(() => ({ status: 'unknown', message: '音频操作未确认，请刷新。' })),
    );
  }
  bindAudio(command: ObsAudioBindCommand) {
    return this.host.serial(() =>
      this.host.withObs((obs, endpoint) => this.routing.bind(obs, command, endpoint), {
        timeoutMs: 12000,
        observe: 'audio',
      }),
    );
  }
  async readCommentary() {
    const current = await this.routing.preferences();
    return { revision: current.revision, preference: current.commentary };
  }

  prepareAudio(scope: 'all' | 'commentary') {
    return this.host.configurationMutation(() =>
      this.host.withObs(
        async (obs, endpoint) => {
          const current = await this.routing.preferences();
          if (scope === 'commentary' && current.mode === 'desktop') return [];
          if (scope === 'all') {
            await assertNoVideoOutput(obs);
            obs = guardedPreparationWrites(obs);
          }
          return this.converge(obs, endpoint, current);
        },
        { timeoutMs: 45_000, observe: 'collection' },
      ),
    );
  }

  /** Reuse the same convergence when OBS becomes idle and an application may have appeared. */
  async recoverCommentary(obs: ObsRpc, endpoint: string): Promise<boolean> {
    const routing = this.host.audioRouting;
    if (!routing) return true;
    const current = await routing.preferences();
    if (current.mode === 'desktop') return true;
    if (this.warnings.commentary?.code === 'commentary_pending') {
      const target = await resolveCommentary(obs, endpoint, this.host.browserBaseUrl, current);
      if (!target && current.commentary.mode !== 'disabled') return false;
      return (
        (await this.converge(obs, endpoint, current, current.mode, false, target)).length === 0
      );
    }
    return (await this.converge(obs, endpoint, current)).length === 0;
  }

  async prepareProgramAudio(options: {
    prepared: { ready: boolean; audioReady: boolean; findings: ObsFinding[] };
    current: () => boolean;
    checkOutput: () => void;
    preparationObs: (connection: ObsRpc) => ObsRpc;
    audioFailure: (error: unknown, stage: string) => ObsFinding;
    prepareMusic?:
      ((valid: () => boolean, guard: (obs: ObsRpc) => ObsRpc) => Promise<void>) | undefined;
  }): Promise<void> {
    const { prepared, current, checkOutput, preparationObs, audioFailure, prepareMusic } = options;
    if (prepared.ready && prepared.audioReady && this.host.audioRouting) {
      try {
        const findings = await this.host.withObs(
          async (connection, endpoint) =>
            this.converge(
              guardedPreparationWrites(preparationObs(connection)),
              endpoint,
              await this.routing.preferences(),
            ),
          { timeoutMs: 45_000, observe: 'collection' },
        );
        prepared.findings.push(...findings);
      } catch (error) {
        prepared.audioReady = false;
        prepared.findings.push(audioFailure(error, 'obs_audio_reconcile'));
      }
    }
    if (!current()) throw new Error('OBS 准备请求已失效，请重试。');
    if (prepared.ready && prepareMusic) {
      checkOutput();
      try {
        await prepareMusic(current, preparationObs);
        this.clearWarning('music');
      } catch (error) {
        if (!current() || error instanceof ObsPreparationWriteBlocked) throw error;
        this.host.diagnostic('obs_music_prepare', obsErrorEvidence(error));
        this.setWarning('music', {
          code: 'audio_music_prepare_failed',
          message: '场景已准备，音乐来源准备未确认，请在音乐设置中核对。',
        });
      }
      checkOutput();
    }
  }

  listCommentaryApplications() {
    return this.host.configurationMutation(() =>
      this.host.withObs(
        async (obs, endpoint) => {
          const current = await this.routing.preferences();
          if (
            (await obs.call('GetSceneCollectionList')).currentSceneCollectionName !== OBS_COLLECTION
          )
            throw new Error('commentary_context_changed');
          const existing = await obs.managedInputIdentity?.('其他解说');
          let probe = existing?.uuid;
          const inputs = (await obs.call('GetInputList')).inputs as Record<string, unknown>[];
          if (!probe || !inputs.some(({ inputUuid }) => inputUuid === probe)) {
            await assertNoVideoOutput(obs);
            probe = (
              await ensureAudioInput(
                guardedPreparationWrites(obs),
                this.host.browserBaseUrl,
                '其他解说',
                'wasapi_process_output_capture',
                {},
              )
            ).uuid;
          }
          const windows = await commentaryWindows(obs, probe);
          this.clearCommentaryChoices();
          const candidates = windows.map(({ window, label }) => {
            const id = randomUUID();
            this.commentaryChoices.set(id, {
              window,
              revision: current.revision,
              endpoint,
              probe,
              until: Date.now() + 30_000,
            });
            return { id, label };
          });
          return { revision: current.revision, candidates };
        },
        { timeoutMs: 12000, observe: 'collection' },
      ),
    );
  }

  selectCommentaryApplication(id: string, revision: string) {
    return this.host.configurationMutation(() =>
      this.host.withObs(
        async (obs, endpoint) => {
          const selected = this.commentaryChoices.get(id);
          this.clearCommentaryChoices();
          if (
            !selected ||
            selected.revision !== revision ||
            selected.endpoint !== endpoint ||
            selected.until <= Date.now() ||
            (await obs.call('GetSceneCollectionList')).currentSceneCollectionName !==
              OBS_COLLECTION ||
            !(await commentaryWindows(obs, selected.probe)).some(
              ({ window }) => window === selected.window,
            )
          )
            throw new Error('commentary_selection_changed');
          return this.routing.setCommentary(
            { mode: 'application', window: selected.window },
            revision,
          );
        },
        { timeoutMs: 12000, observe: 'collection' },
      ),
    );
  }

  setCommentaryMode(mode: 'autoTeamspeak' | 'disabled', revision: string) {
    return this.host.configurationMutation(() => this.routing.setCommentary({ mode }, revision));
  }
}
