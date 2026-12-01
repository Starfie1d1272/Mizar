import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { obsGameAudioPolicySchema, type ObsAudioBinding } from '@mizar/protocol/obs';
import type { ObsConfigStore } from './config.js';
import type { ObsAudioRouting } from './audio-routing.js';
import { FileAudioLeaseStore, GameAudioPolicy, type AudioPolicy } from './audio-policy.js';
import type { ObsRpc } from './reconcile.js';

export class GameAudioController {
  private policy: AudioPolicy = { mode: 'keep' };
  private revision = randomUUID();
  private readonly owner: GameAudioPolicy;
  private desired: 'halftime' | 'gameplay' | 'unknown' = 'unknown';
  private generation = 0;
  private watchedInput: string | undefined;
  private busy = false;
  private ready = false;
  private closed = false;
  private manualOverride = false;
  private unsubscribe: (() => void)[];
  constructor(
    private readonly routing: ObsAudioRouting,
    private readonly config: ObsConfigStore,
    private readonly path: string,
  ) {
    this.owner = new GameAudioPolicy(new FileAudioLeaseStore(`${path}.lease`));
    const connection = config.connection;
    this.unsubscribe = [
      routing.onChanged(() => this.invalidate()),
      connection.subscribe('ConnectionClosed', () => this.invalidate()),
      connection.subscribe('CurrentSceneCollectionChanging', () => this.invalidate()),
      connection.subscribe('InputRemoved', (event) => {
        if (event.inputUuid === this.watchedInput) this.invalidate();
      }),
      connection.subscribe('InputSettingsChanged', (event) => {
        if (event.inputUuid === this.watchedInput) this.invalidate();
      }),
      connection.subscribe('InputVolumeChanged', (event) =>
        this.owner.observe(event.inputUuid, 'volume', event.inputVolumeMul),
      ),
      connection.subscribe('InputMuteStateChanged', (event) =>
        this.owner.observe(event.inputUuid, 'mute', event.inputMuted),
      ),
    ];
  }
  private invalidate() {
    this.generation++;
    this.watchedInput = undefined;
    this.owner.disconnect();
  }
  async load() {
    try {
      this.policy = obsGameAudioPolicySchema.parse(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await this.owner.load();
    this.ready = true;
  }
  status() {
    return {
      policy: this.policy,
      ownership: this.owner.status,
      ready: this.ready,
      revision: this.revision,
    };
  }
  async desktopMix() {
    return (await this.routing.preferences()).mode === 'desktop';
  }
  async releaseHeld(revision: string) {
    if (revision !== this.revision) throw new Error('audio_policy_stale');
    if (this.busy) throw new Error('audio_policy_busy');
    if (this.desired !== 'gameplay') throw new Error('audio_policy_wait_for_gameplay');
    this.busy = true;
    try {
      this.invalidate();
      await this.owner.releaseHeld();
      this.revision = randomUUID();
    } finally {
      this.busy = false;
    }
  }
  async manual<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.ready || this.closed || this.busy) throw new Error('audio_policy_busy');
    this.busy = true;
    try {
      this.manualOverride = this.desired === 'halftime';
      this.invalidate();
      await this.owner.relinquish();
      return await operation();
    } finally {
      this.busy = false;
    }
  }
  /** Restore a still-owned automatic adjustment before changing audio modes. */
  async switchMode<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.ready || this.closed || this.busy) throw new Error('audio_policy_busy');
    this.busy = true;
    try {
      if (this.owner.status === 'owned') {
        const { binding, revision } = await this.routing.gameBinding();
        if (!binding) throw new Error('audio_policy_binding_changed');
        const generation = this.generation;
        await this.run(
          binding,
          revision,
          'gameplay',
          this.policy,
          () => !this.closed && this.generation === generation,
        );
        if (this.owner.status === 'owned' || this.owner.status === 'intent')
          throw new Error('audio_policy_restore_unconfirmed');
      }
      return await operation();
    } finally {
      this.busy = false;
    }
  }
  async configure(policy: AudioPolicy, revision: string) {
    if (revision !== this.revision) throw new Error('audio_policy_stale');
    if (!this.ready) throw new Error('audio_policy_not_ready');
    if (this.busy) throw new Error('audio_policy_busy');
    const value = obsGameAudioPolicySchema.parse(policy);
    this.busy = true;
    try {
      this.invalidate();
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
        await rename(temp, this.path);
      } finally {
        await rm(temp, { force: true });
      }
      this.policy = value;
      this.revision = randomUUID();
    } finally {
      this.busy = false;
    }
  }
  tick(desired: 'halftime' | 'gameplay' | 'unknown') {
    const changed = this.desired !== desired;
    if (this.desired !== desired) {
      this.desired = desired;
      this.generation++;
      if (desired === 'gameplay') this.manualOverride = false;
    }
    if (desired === 'unknown') {
      if (changed) this.invalidate();
      return;
    }
    if (
      !this.ready ||
      this.closed ||
      this.busy ||
      this.manualOverride ||
      this.policy.mode === 'keep'
    )
      return;
    if (
      this.owner.status === 'held' ||
      (desired === 'halftime' && this.owner.status === 'owned') ||
      (desired === 'gameplay' && this.owner.status === 'idle')
    )
      return;
    this.busy = true;
    const generation = this.generation;
    const valid = () => !this.closed && this.ready && this.generation === generation;
    void (async () => {
      const { binding, revision } = await this.routing.gameBinding();
      if (!binding) {
        this.invalidate();
        return;
      }
      if (valid()) await this.run(binding, revision, desired, this.policy, valid);
    })()
      .catch(() => undefined)
      .finally(() => {
        this.busy = false;
      });
  }
  private async run(
    binding: ObsAudioBinding,
    revision: string,
    desired: 'halftime' | 'gameplay',
    policy: AudioPolicy,
    valid: () => boolean,
  ) {
    const connection = this.config.connection;
    try {
      await connection.connect();
      const epoch = connection.epoch;
      const current = () => valid() && connection.epoch === epoch;
      if (!current()) return;
      this.watchedInput = binding.inputUuid;
      const rpc: ObsRpc = {
        reportsDispatch: true,
        call: (type, data, onDispatch) => {
          if (!current()) throw new Error('audio_cancelled');
          return connection.call(type, data, {
            epoch,
            ...(onDispatch ? { onDispatch } : {}),
          });
        },
      };
      if (connection.endpoint !== binding.endpoint) {
        const managed = await this.config.managedResources.bind(
          rpc,
          connection.endpoint!,
          'http://127.0.0.1:3000',
        );
        if (managed.identityEndpoint !== binding.endpoint) throw new Error('audio_binding_changed');
      }
      const [collection, inputs] = await Promise.all([
        rpc.call('GetSceneCollectionList'),
        rpc.call('GetInputList'),
      ]);
      if (
        collection.currentSceneCollectionName !== binding.collection ||
        !Array.isArray(inputs.inputs) ||
        !(inputs.inputs as Record<string, unknown>[]).some(
          (input) => input.inputUuid === binding.inputUuid && input.inputKind === binding.inputKind,
        ) ||
        !current()
      )
        throw new Error('audio_binding_changed');
      if (desired === 'halftime')
        await this.owner.apply(rpc, epoch, binding, revision, policy, current);
      else await this.owner.restore(rpc, epoch, binding, revision, current);
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }
  close() {
    this.closed = true;
    for (const stop of this.unsubscribe) stop();
    this.invalidate();
  }
}
