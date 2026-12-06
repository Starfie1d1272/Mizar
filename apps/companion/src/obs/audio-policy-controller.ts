import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  obsAudioBindingSchema,
  obsGameAudioPolicySchema,
  type ObsAudioBinding,
} from '@mizar/protocol/obs';
import { renameObsJournal } from './atomic-rename.js';
import type { ObsConfigStore } from './config.js';
import type { ObsAudioRouting } from './audio-routing.js';
import { OBS_COLLECTION, obsSceneName } from './desired-state.js';

type AudioPolicy = z.infer<typeof obsGameAudioPolicySchema>;
type Phase = 'halftime' | 'gameplay' | 'unknown';
const mixSchema = z.object({ volume: z.number().finite().nonnegative(), mute: z.boolean() });
type Mix = z.infer<typeof mixSchema>;
type Field = keyof Mix;
const stateSchema = z.object({
  schemaVersion: z.literal(2),
  policy: obsGameAudioPolicySchema,
  normal: mixSchema.nullable(),
  migratedLease: z.boolean(),
});
type State = z.infer<typeof stateSchema>;
const legacyLeaseSchema = z
  .object({
    operation: z.string().uuid(),
    binding: obsAudioBindingSchema,
    revision: z.string().min(1),
    epoch: z.number().int(),
    field: z.enum(['volume', 'mute']),
    before: z.union([z.number().finite().nonnegative(), z.boolean()]),
    applied: z.union([z.number().finite().nonnegative(), z.boolean()]),
    phase: z.enum(['intent', 'owned', 'held']),
  })
  .refine(({ field, before, applied }) =>
    field === 'volume'
      ? typeof before === 'number' && typeof applied === 'number'
      : typeof before === 'boolean' && typeof applied === 'boolean',
  );
type LegacyLease = z.infer<typeof legacyLeaseSchema>;

const same = (left: number | boolean, right: number | boolean) =>
  typeof left === 'number' && typeof right === 'number'
    ? Math.fround(left) === Math.fround(right)
    : left === right;
const sameBinding = (a: ObsAudioBinding, b: ObsAudioBinding) =>
  a.inputUuid === b.inputUuid &&
  a.inputKind === b.inputKind &&
  a.endpoint === b.endpoint &&
  a.collection === b.collection;

async function readOptional(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Owns the normal game mix and reconciles it against observed OBS Program. */
export class GameAudioController {
  private state: State = {
    schemaVersion: 2,
    policy: { mode: 'keep' },
    normal: null,
    migratedLease: false,
  };
  private revision = randomUUID();
  private observedPhase: Phase = 'unknown';
  private desired: Phase = 'unknown';
  private generation = 0;
  private watchedInput: string | undefined;
  private expected: Partial<Mix> = {};
  private manualMix: Partial<Mix> = {};
  private manualOverride = false;
  private tail: Promise<void> = Promise.resolve();
  private pendingManual = 0;
  private reconcileQueued = false;
  private ready = false;
  private closed = false;
  private confirmed = false;
  private persisted = false;
  private nextRead = 0;
  private lease: LegacyLease | null = null;
  private leaseUnreadable = false;
  private readonly unsubscribe: (() => void)[];
  private readonly path: string;

  constructor(
    private readonly routing: ObsAudioRouting,
    private readonly config: ObsConfigStore,
    private readonly legacyPath: string,
    private readonly obsWritesAllowed: () => boolean = () => true,
  ) {
    this.path = legacyPath.replace(/\.json$/, '.v2.json');
    const connection = config.connection;
    this.unsubscribe = [
      routing.onChanged(() => this.invalidate()),
      connection.subscribe('ConnectionClosed', () => this.invalidate()),
      connection.subscribe('CurrentSceneCollectionChanging', () => this.invalidate()),
      connection.subscribe('InputRemoved', (event) => {
        if (event.inputUuid === this.watchedInput) this.invalidate();
      }),
      connection.subscribe('CurrentProgramSceneChanged', () => {
        this.generation++;
        this.nextRead = 0;
      }),
      connection.subscribe('InputVolumeChanged', (event) =>
        this.observe(event.inputUuid, 'volume', event.inputVolumeMul),
      ),
      connection.subscribe('InputMuteStateChanged', (event) =>
        this.observe(event.inputUuid, 'mute', event.inputMuted),
      ),
    ];
  }

  private invalidate() {
    this.generation++;
    this.watchedInput = undefined;
    this.expected = {};
    this.manualMix = {};
    this.observedPhase = 'unknown';
    this.nextRead = 0;
  }

  private observe<K extends Field>(uuid: string, field: K, value: Mix[K]) {
    if (uuid !== this.watchedInput || typeof value !== (field === 'mute' ? 'boolean' : 'number'))
      return;
    const expected = this.expected[field];
    delete this.expected[field];
    if (expected !== undefined && same(expected, value)) return;
    if (this.observedPhase === 'halftime') this.manualOverride = true;
    else this.manualMix[field] = value;
    this.generation++;
    this.nextRead = 0;
  }

  async load() {
    const next = await readOptional(this.path);
    if (next !== undefined) {
      this.state = stateSchema.parse(next);
      this.persisted = true;
    } else {
      const policy = await readOptional(this.legacyPath);
      if (policy !== undefined) this.state.policy = obsGameAudioPolicySchema.parse(policy);
    }
    if (!this.state.migratedLease) {
      try {
        const raw = await readOptional(`${this.legacyPath}.lease`);
        this.lease = raw === undefined || raw === null ? null : legacyLeaseSchema.parse(raw);
      } catch {
        this.leaseUnreadable = true;
      }
      if (
        !this.leaseUnreadable &&
        (!this.lease || this.lease.binding.collection !== OBS_COLLECTION)
      ) {
        await this.save({ ...this.state, migratedLease: true });
        this.lease = null;
      }
    }
    this.ready = true;
  }

  async confirmStartup() {
    this.confirmed = true;
    await this.retireLegacy();
  }

  private async retireLegacy() {
    if (!this.confirmed || !this.persisted) return;
    await rm(this.legacyPath, { force: true });
    if (this.state.migratedLease && !this.leaseUnreadable)
      await rm(`${this.legacyPath}.lease`, { force: true });
  }

  private async save(next: State) {
    if (!this.persisted || JSON.stringify(next) !== JSON.stringify(this.state)) {
      const verified = stateSchema.parse(next);
      await mkdir(dirname(this.path), { recursive: true });
      const temp = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(verified)}\n`, {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        });
        await renameObsJournal(temp, this.path);
        this.state = verified;
        this.persisted = true;
      } finally {
        await rm(temp, { force: true });
      }
    }
    await this.retireLegacy();
  }

  status() {
    return {
      policy: this.state.policy,
      ready: this.ready,
      revision: this.revision,
      legacyMixUnverified: this.leaseUnreadable,
    };
  }

  async desktopMix() {
    return (await this.routing.preferences()).mode === 'desktop';
  }

  async manualControl<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.ready || this.closed) throw new Error('audio_policy_busy');
    this.generation++;
    this.pendingManual++;
    const run = this.tail.then(async () => {
      try {
        return await operation();
      } finally {
        this.pendingManual--;
        this.nextRead = 0;
      }
    });
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  manual<T>(operation: () => Promise<T>): Promise<T> {
    return this.manualControl(operation);
  }

  switchMode<T>(operation: () => Promise<T>): Promise<T> {
    return this.manualControl(async () => {
      if (this.state.normal) await this.reconcile(true);
      return operation();
    });
  }

  async configure(policy: AudioPolicy, revision: string) {
    await this.manualControl(async () => {
      if (revision !== this.revision) throw new Error('audio_policy_stale');
      await this.save({ ...this.state, policy });
      this.revision = randomUUID();
    });
  }

  tick(desired: Phase) {
    if (this.desired !== desired) {
      this.desired = desired;
      this.generation++;
      this.nextRead = 0;
    }
    if (
      !this.ready ||
      this.closed ||
      !this.obsWritesAllowed() ||
      this.pendingManual > 0 ||
      this.reconcileQueued ||
      Date.now() < this.nextRead
    )
      return;
    if (desired === 'unknown' && !this.lease && !this.state.normal) return;
    this.reconcileQueued = true;
    this.nextRead = Date.now() + 1500;
    const run = this.tail.then(async () => {
      try {
        if (this.pendingManual > 0 || this.closed || !this.obsWritesAllowed()) return;
        await this.reconcile();
      } catch {
        // Automatic reconciliation is best-effort; the next tick retries.
      } finally {
        this.reconcileQueued = false;
      }
    });
    this.tail = run;
  }

  private async reconcile(restore = false) {
    const generation = this.generation;
    const { binding } = await this.routing.gameBinding();
    // A legacy record for a different source cannot authorize writing to that source.
    if (this.lease && binding && !sameBinding(this.lease.binding, binding)) {
      await this.save({ ...this.state, migratedLease: true });
      this.lease = null;
    }
    if (
      !binding ||
      binding.collection !== OBS_COLLECTION ||
      binding.inputKind !== 'wasapi_process_output_capture'
    )
      return;
    const connection = this.config.connection;
    await connection.connect();
    const epoch = connection.epoch;
    const collectionGeneration = connection.observationContext().collectionGeneration;
    const valid = () =>
      !this.closed &&
      (restore || this.obsWritesAllowed()) &&
      generation === this.generation &&
      epoch === connection.epoch &&
      collectionGeneration === connection.observationContext().collectionGeneration;
    if (connection.endpoint !== binding.endpoint || !valid()) return;
    const [collection, inputs] = await Promise.all([
      connection.call('GetSceneCollectionList', undefined, { epoch }),
      connection.call('GetInputList', undefined, { epoch }),
    ]);
    if (
      collection.currentSceneCollectionName !== OBS_COLLECTION ||
      !valid() ||
      !inputs.inputs.some(
        (input) =>
          input.inputUuid === binding.inputUuid &&
          input.inputName === '游戏声音' &&
          input.inputKind === binding.inputKind,
      )
    )
      return;
    this.watchedInput = binding.inputUuid;
    const args = { inputUuid: binding.inputUuid };
    const [volume, mute, scene, stream, record] = await Promise.all([
      connection.call('GetInputVolume', args, { epoch }),
      connection.call('GetInputMute', args, { epoch }),
      connection.call('GetCurrentProgramScene', undefined, { epoch }),
      connection.call('GetStreamStatus', undefined, { epoch }),
      connection.call('GetRecordStatus', undefined, { epoch }),
    ]);
    if (!valid()) return;
    const actual = mixSchema.parse({ volume: volume.inputVolumeMul, mute: mute.inputMuted });
    const halftime =
      this.desired === 'halftime' &&
      scene.currentProgramSceneName === obsSceneName('halftime') &&
      (stream.outputActive === true || record.outputActive === true);
    if (!halftime) this.manualOverride = false;
    this.observedPhase = halftime ? 'halftime' : 'gameplay';
    let normal: Mix = this.state.normal
      ? { ...this.state.normal, ...this.manualMix }
      : { ...actual };
    const legacy = this.lease;
    if (legacy) {
      const matchesApplied = same(actual[legacy.field], legacy.applied);
      normal = { ...actual };
      if (legacy.phase !== 'held' && matchesApplied) {
        if (legacy.field === 'volume' && typeof legacy.before === 'number')
          normal.volume = legacy.before;
        if (legacy.field === 'mute' && typeof legacy.before === 'boolean')
          normal.mute = legacy.before;
      }
    }
    await this.save({
      ...this.state,
      normal,
      migratedLease: this.state.migratedLease || Boolean(legacy) || this.leaseUnreadable,
    });
    this.lease = null;
    if (!valid()) return;
    this.manualMix = {};
    if (!restore && halftime && this.manualOverride) return;
    if (!restore && this.desired === 'unknown' && !legacy) return;
    const { policy } = this.state;
    const attenuate = !restore && halftime && !normal.mute;
    const target: Mix = {
      volume:
        attenuate && policy.mode === 'attenuate'
          ? Math.fround(normal.volume * 10 ** (-policy.db / 20))
          : normal.volume,
      mute: normal.mute || (attenuate && policy.mode === 'mute'),
    };
    if (!same(actual.volume, target.volume)) {
      this.expected.volume = target.volume;
      await connection.call(
        'SetInputVolume',
        { ...args, inputVolumeMul: target.volume },
        {
          epoch,
          onDispatch: () => {
            if (!valid()) throw new Error('audio_cancelled');
          },
        },
      );
    }
    if (valid() && actual.mute !== target.mute) {
      this.expected.mute = target.mute;
      await connection.call(
        'SetInputMute',
        { ...args, inputMuted: target.mute },
        {
          epoch,
          onDispatch: () => {
            if (!valid()) throw new Error('audio_cancelled');
          },
        },
      );
    }
  }

  close() {
    this.closed = true;
    for (const stop of this.unsubscribe) stop();
    this.invalidate();
  }
}
