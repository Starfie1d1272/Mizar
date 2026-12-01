import type { ObsConfigStore } from './config.js';
import type { ObsRpc } from './reconcile.js';

const roles = ['桌面声音', '游戏声音', '其他解说', '麦克风', '音乐', '音效'] as const;

/** Subscribe to high-volume OBS meters only while collecting a diagnostic sample. */
export class AudioMeter {
  private busy = false;
  constructor(
    private readonly config: ObsConfigStore,
    private readonly durationMs = 2000,
    private readonly failed: (error: unknown, password?: string) => void = () => undefined,
  ) {}
  async sample(valid: () => boolean = () => true) {
    if (this.busy) throw new Error('audio_meter_busy');
    const connection = this.config.connection;
    this.busy = true;
    const deadline = Date.now() + 10000;
    let changed = false;
    let collecting = false;
    const peaks = new Map<string, { peak: number; samples: number }>();
    const invalidate = () => {
      changed = true;
    };
    let password: string | undefined;
    const onMeters = (value: unknown) => {
      if (!collecting || changed || !valid()) return;
      const inputs = (value as { inputs?: unknown })?.inputs;
      if (!Array.isArray(inputs)) return;
      for (const input of inputs) {
        if (!input || typeof input.inputUuid !== 'string') continue;
        const sample = peaks.get(input.inputUuid);
        if (!sample || !Array.isArray(input.inputLevelsMul)) continue;
        const values = input.inputLevelsMul.map((channel: unknown) =>
          Array.isArray(channel) ? channel[2] : undefined,
        );
        if (
          !values.length ||
          values.some((n: unknown) => typeof n !== 'number' || !Number.isFinite(n) || n < 0)
        )
          continue;
        sample.peak = Math.max(sample.peak, ...values);
        sample.samples++;
      }
    };
    const changes = [
      'ConnectionClosed',
      'CurrentSceneCollectionChanging',
      'CurrentSceneCollectionChanged',
      'InputRemoved',
      'InputNameChanged',
      'InputSettingsChanged',
      'InputMuteStateChanged',
    ] as const;
    const stops = changes.map((event) => connection.subscribe(event, invalidate));
    stops.push(connection.subscribe('InputVolumeMeters', onMeters));
    const check = () => {
      if (changed || !valid() || Date.now() >= deadline)
        throw new Error('audio_meter_context_changed');
    };
    try {
      password = (await this.config.read()).password;
      await connection.connect();
      const epoch = connection.epoch;
      check();
      const rpc: ObsRpc = {
        reportsDispatch: true,
        call: (type, data, onDispatch) => {
          check();
          return connection.call(type, data, {
            epoch,
            timeoutMs: Math.max(1, Math.min(2000, deadline - Date.now())),
            ...(onDispatch ? { onDispatch } : {}),
          });
        },
      };
      const obs = await this.config.managedResources.bind(
        rpc,
        connection.endpoint!,
        'http://127.0.0.1:3000',
      );
      const scope = await obs.ownershipScope!();
      const identities = await Promise.all(
        roles.map(async (name) => {
          const identity = await obs.managedInputIdentity!(name);
          const mute = identity
            ? await rpc.call('GetInputMute', { inputUuid: identity.uuid }).catch(() => null)
            : null;
          return {
            name,
            identity,
            muted: typeof mute?.inputMuted === 'boolean' ? mute.inputMuted : null,
          };
        }),
      );
      for (const { identity } of identities)
        if (identity) peaks.set(identity.uuid, { peak: 0, samples: 0 });
      await connection.setMeterSubscription(true);
      check();
      collecting = true;
      const start = Date.now();
      while (Date.now() - start < this.durationMs) {
        check();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      collecting = false;
      const durationMs = Date.now() - start;
      check();
      if ((await obs.ownershipScope!()) !== scope) throw new Error('audio_meter_context_changed');
      for (const { name, identity } of identities) {
        const current = await obs.managedInputIdentity!(name);
        if (current?.uuid !== identity?.uuid || current?.kind !== identity?.kind)
          throw new Error('audio_meter_context_changed');
      }
      check();
      return {
        durationMs,
        channels: identities.map(({ name, identity, muted }) => {
          const sample = identity ? peaks.get(identity.uuid) : undefined;
          return {
            name,
            bound: identity !== null,
            muted,
            samples: sample?.samples ?? 0,
            peakDb: sample?.samples && sample.peak > 0 ? 20 * Math.log10(sample.peak) : null,
            status: !sample?.samples
              ? ('unavailable' as const)
              : sample.peak === 0
                ? ('silent' as const)
                : ('signal' as const),
          };
        }),
      };
    } catch (error) {
      this.failed(error, password);
      throw error;
    } finally {
      collecting = false;
      for (const stop of stops) stop();
      await connection
        .setMeterSubscription(false)
        .catch((error: unknown) => this.failed(error, password));
      this.busy = false;
    }
  }
}
