import { createHash, randomUUID } from 'node:crypto';
import { open, lstat, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { z } from 'zod';
import {
  defaultMusicConfig,
  musicConfigSchema,
  musicTrackSchema,
  MUSIC_GROUPS,
  type MusicConfig,
  type MusicGroup,
} from '@mizar/protocol/music';
import { atomicJson, ensureDirectory } from '../resource-store/files.js';
import { SerialCommitQueue } from '../infrastructure/serial-commit.js';
import { safePath } from '../infrastructure/safe-path.js';
import { audioBytes, MUSIC_MAX_BYTES, readMusicPack } from './archive.js';
import type { MusicLayer } from './device.js';

const playbackSchema = z
  .object({
    key: z.string().max(2000),
    scope: z.string().max(4000).optional(),
    group: z.enum(MUSIC_GROUPS),
    track: musicTrackSchema,
    configRevision: z.string().uuid().optional(),
    finished: z.boolean(),
    suspended: z.boolean().default(false),
    cursorMs: z.number().min(0).max(86_400_000).default(0),
  })
  .strict();
const stateSchema = z
  .object({
    version: z.literal(1),
    config: musicConfigSchema,
    configRevision: z
      .string()
      .uuid()
      .default(() => randomUUID()),
    master: z.number().finite().min(0).max(1).default(1),
    muted: z.boolean().default(false),
    monitorPreference: z.boolean().nullable().default(null),
    held: z.boolean(),
    holdReason: z.enum(['external', 'stop']).optional(),
    stingerHeld: z.boolean().optional(),
    sources: z.object({ bgm: z.string().nullable(), stinger: z.string().nullable() }).strict(),
    bgm: playbackSchema.nullable(),
    stinger: playbackSchema.nullable(),
    pause: z.object({ map: z.string(), id: z.string() }).nullable(),
    consumed: z.array(z.string().max(2000)).max(64),
  })
  .strict();
const runtimeSchema = stateSchema.omit({ config: true, configRevision: true });
// Older state.json and runtime.json files carried an unused source-owner UUID
// and legacy monitor lease/original tracking fields.
const legacyStateSchema = z
  .object({
    owner: z.string().uuid().optional(),
    monitorDisablePending: z.unknown().optional(),
    previewMonitorLeases: z.unknown().optional(),
    desktopMonitorOriginal: z.unknown().optional(),
    monitorConfigured: z.unknown().optional(),
    sourceInitialization: z.unknown().optional(),
    sourceScopes: z.unknown().optional(),
  })
  .passthrough()
  .transform((value) => {
    delete value.owner;
    delete value.monitorDisablePending;
    delete value.previewMonitorLeases;
    delete value.desktopMonitorOriginal;
    delete value.monitorConfigured;
    delete value.sourceInitialization;
    delete value.sourceScopes;
    return value;
  });
export type MusicState = z.infer<typeof stateSchema>;
export type MusicSourceState = Pick<MusicState, 'sources'>;
export interface MusicConfigPersistence {
  read(): Promise<{ config: MusicConfig; revision: string; automaticEnabled: boolean }>;
  readApplied?(): Promise<{ config: MusicConfig; revision: string; automaticEnabled: boolean }>;
  commit(
    config: MusicConfig,
    previous: MusicConfig,
  ): Promise<{
    config: MusicConfig;
    revision: string;
    automaticEnabled: boolean;
    confirmApplied?: () => Promise<void>;
  }>;
}
function runtimeState(state: MusicState): z.infer<typeof runtimeSchema> {
  const value: Partial<MusicState> = structuredClone(state);
  delete value.config;
  delete value.configRevision;
  return runtimeSchema.parse(value);
}
export type Playback = NonNullable<MusicState['bgm']>;

export class MusicStore {
  ready = false;
  failure = false;
  automaticEnabled = true;
  private importing = false;
  private builtin: Promise<MusicConfig> | undefined;
  private persistence: MusicConfigPersistence | undefined;
  private runtimeAvailable = false;
  state: MusicState = {
    version: 1,
    config: defaultMusicConfig(),
    configRevision: randomUUID(),
    master: 1,
    muted: false,
    monitorPreference: true,
    held: false,
    sources: { bgm: null, stinger: null },
    bgm: null,
    stinger: null,
    pause: null,
    consumed: [],
  };
  private readonly trackWrites = new SerialCommitQueue();
  private readonly installedThisRun = new Set<string>();
  private startupTracks = new Set<string>();
  private trackCache = new Map<string, string>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    readonly directory: string,
    private readonly diagnostic: (stage: string, evidence: unknown) => void = () => {},
    readonly builtinPack?: string,
  ) {}
  private async stage<T>(stage: string, evidence: unknown, run: () => Promise<T> | T): Promise<T> {
    this.diagnostic(stage, { result: 'begin', ...(evidence as object) });
    try {
      const result = await run();
      this.diagnostic(stage, { result: 'success', ...(evidence as object) });
      return result;
    } catch (error) {
      this.diagnostic(stage, { result: 'failure', ...(evidence as object), error });
      throw error;
    }
  }
  previewEvent(stage: string, evidence: unknown) {
    try {
      this.diagnostic(stage, evidence);
    } catch {
      /* Diagnostics cannot own playback. */
    }
  }
  async load(defaultConfig?: () => Promise<MusicConfig | undefined>) {
    const run = async () => {
      try {
        await this.stage('music_load', { directory: this.directory }, () =>
          this.persistence ? this.loadDelegatedState() : this.loadState(defaultConfig),
        );
      } catch (error) {
        this.failure = true;
        this.ready = false;
        throw error;
      }
    };
    if (!this.persistence) return run();
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }
  private async cleanupDamagedTracks(): Promise<void> {
    const directory = join(this.directory, 'tracks');
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (/^[a-f0-9]{64}\.(?:wav|mp3|ogg|flac|m4a)\.damaged-[a-f0-9]{64}-[a-f0-9-]{36}$/.test(name))
        await unlink(join(directory, name)).catch(() => undefined);
    }
  }
  async captureStartupTracks(): Promise<void> {
    const names = await readdir(join(this.directory, 'tracks')).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      },
    );
    this.startupTracks = new Set(names);
  }
  /** Remove only content-addressed tracks proven unreferenced after a complete startup read. */
  async cleanupOrphanTracks(referenced: ReadonlySet<string>): Promise<void> {
    return this.trackWrites.run(async () => {
      if (!this.ready || this.failure || !this.runtimeAvailable || this.importing) return;
      const keep = new Set(referenced);
      for (const group of MUSIC_GROUPS)
        for (const track of this.state.config.groups[group].tracks) keep.add(track.id);
      for (const layer of ['bgm', 'stinger'] as const) {
        const playback = this.state[layer];
        if (playback) keep.add(playback.track.id);
      }
      const directory = join(this.directory, 'tracks');
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (
          !entry.isFile() ||
          !/^[a-f0-9]{64}\.(?:wav|mp3|ogg|flac|m4a)$/.test(entry.name) ||
          keep.has(entry.name) ||
          !this.startupTracks.has(entry.name) ||
          this.installedThisRun.has(entry.name)
        )
          continue;
        await unlink(join(directory, entry.name));
        this.trackCache.delete(entry.name);
      }
      this.startupTracks.clear();
    });
  }
  private async loadState(defaultConfig?: () => Promise<MusicConfig | undefined>) {
    await ensureDirectory(this.directory);
    await ensureDirectory(join(this.directory, 'tracks'));
    void this.cleanupDamagedTracks();
    await safePath(this.directory);
    const statePath = join(this.directory, 'state.json');
    const exists = await lstat(statePath).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (!exists) {
      this.failure = false;
      this.ready = true;
      const config = await defaultConfig?.();
      if (config) await this.configure(config, false);
      else await this.update(() => undefined);
      this.diagnostic('music_loaded_snapshot', { state: this.state });
      return;
    }
    try {
      const path = await safePath(this.directory, 'state.json');
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024)
        throw new Error('music_state_invalid');
      const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
      this.state = stateSchema.parse(legacyStateSchema.parse(raw));
      const legacy = z
        .object({
          configRevision: z.unknown().optional(),
          master: z.unknown().optional(),
          muted: z.unknown().optional(),
        })
        .parse(raw);
      let migrated =
        !legacy.configRevision || legacy.master === undefined || legacy.muted === undefined;
      for (const group of MUSIC_GROUPS) {
        for (const track of this.state.config.groups[group].tracks) {
          if (!track.entryId) {
            track.entryId = randomUUID();
            migrated = true;
          }
        }
      }
      for (const layer of ['bgm', 'stinger'] as const) {
        const playback = this.state[layer];
        if (playback && !playback.configRevision) {
          playback.configRevision = this.state.configRevision;
          const matches = this.state.config.groups[playback.group].tracks.filter(
            (track) =>
              track.id === playback.track.id &&
              track.startMs === playback.track.startMs &&
              track.endMs === playback.track.endMs,
          );
          if (!playback.track.entryId && matches.length === 1)
            playback.track.entryId = matches[0]!.entryId!;
          migrated = true;
        }
      }
      if (migrated) await atomicJson(path, this.state);
    } catch (error) {
      throw new Error('music_state_invalid', { cause: error });
    }
    this.failure = false;
    this.ready = true;
    this.diagnostic('music_loaded_snapshot', { state: this.state });
  }
  private async readRuntime(): Promise<z.infer<typeof runtimeSchema>> {
    const path = await safePath(this.directory, 'runtime.json');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512 * 1024)
      throw new Error('music_state_invalid');
    return runtimeSchema.parse(legacyStateSchema.parse(JSON.parse(await readFile(path, 'utf8'))));
  }
  /** Preserve runtime controls before the unified configuration becomes authoritative. */
  async prepareRuntimeMigration(): Promise<void> {
    if (!this.ready || this.failure || this.persistence) throw new Error('music_state_invalid');
    try {
      await this.readRuntime();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await atomicJson(join(this.directory, 'runtime.json'), runtimeState(this.state));
    }
  }
  private async loadDelegatedState(): Promise<void> {
    const persistence = this.persistence;
    if (!persistence) throw new Error('music_state_invalid');
    this.runtimeAvailable = false;
    let runtime;
    try {
      runtime = await this.readRuntime();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      runtime = runtimeState(this.state);
      await atomicJson(join(this.directory, 'runtime.json'), runtime);
    }
    this.state = stateSchema.parse({
      ...runtime,
      config: this.state.config,
      configRevision: this.state.configRevision,
    });
    this.runtimeAvailable = true;
    const current = await persistence.read();
    const automaticEnabled = z.boolean().parse(current.automaticEnabled);
    this.state = stateSchema.parse({
      ...runtime,
      config: current.config,
      configRevision: current.revision,
    });
    this.automaticEnabled = automaticEnabled;
    this.failure = false;
    this.ready = true;
  }
  /** Legacy import is finished before binding; only runtime.json remains a local responsibility. */
  async bindPersistence(persistence: MusicConfigPersistence): Promise<void> {
    const result = this.queue.then(async () => {
      if (this.persistence) throw new Error('music_state_invalid');
      await ensureDirectory(this.directory);
      await ensureDirectory(join(this.directory, 'tracks'));
      void this.cleanupDamagedTracks();
      this.persistence = persistence;
      try {
        await this.loadDelegatedState();
      } catch (error) {
        this.failure = true;
        this.ready = false;
        throw error;
      }
    });
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Refresh the in-memory configuration after the coordinator commits a preset. */
  async synchronizeFromPersistence(
    canApply: () => boolean,
    confirm: () => Promise<void>,
  ): Promise<void> {
    const result = this.queue.then(async () => {
      if (!this.persistence || !this.runtimeAvailable) throw new Error('music_state_invalid');
      const current = await this.persistence.read();
      const automaticEnabled = z.boolean().parse(current.automaticEnabled);
      if (!canApply()) throw new Error('revision_conflict');
      this.state = stateSchema.parse({
        ...this.state,
        config: current.config,
        configRevision: current.revision,
      });
      this.automaticEnabled = automaticEnabled;
      this.failure = false;
      this.ready = true;
      await confirm();
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
  async restoreAppliedFromPersistence(): Promise<void> {
    if (!this.persistence?.readApplied || !this.runtimeAvailable)
      throw new Error('music_state_invalid');
    const current = await this.persistence.readApplied();
    this.state = stateSchema.parse({
      ...this.state,
      config: current.config,
      configRevision: current.revision,
    });
    this.automaticEnabled = z.boolean().parse(current.automaticEnabled);
    this.failure = false;
    this.ready = true;
  }
  commitSourceReplacement(
    layer: MusicLayer,
    change: (state: MusicSourceState) => void,
  ): Promise<void> {
    return this.update((state) => {
      change(state);
      const previous = state[layer];
      if (!previous) return;
      if (looping(previous.group)) state[layer] = null;
      else {
        state[layer] = { ...previous, finished: true };
        state.consumed = [...state.consumed, previous.key].slice(-64);
      }
    });
  }

  update(change: (state: MusicState) => void): Promise<void> {
    const result = this.queue.then(async () => {
      if (this.failure) throw new Error('music_state_invalid');
      const next = structuredClone(this.state);
      change(next);
      stateSchema.parse(next);
      const configChanged = JSON.stringify(next.config) !== JSON.stringify(this.state.config);
      let confirmApplied: (() => Promise<void>) | undefined;
      if (this.persistence && configChanged) {
        if (JSON.stringify(runtimeState(next)) !== JSON.stringify(runtimeState(this.state)))
          throw new Error('music_mixed_update');
        const committed = await this.persistence.commit(next.config, this.state.config);
        next.config = musicConfigSchema.parse(committed.config);
        next.configRevision = z.string().uuid().parse(committed.revision);
        this.automaticEnabled = z.boolean().parse(committed.automaticEnabled);
        confirmApplied = committed.confirmApplied;
      } else {
        if (configChanged) next.configRevision = randomUUID();
        stateSchema.parse(next);
        await this.stage('music_commit_config', { before: this.state, after: next }, () =>
          atomicJson(
            join(this.directory, this.persistence ? 'runtime.json' : 'state.json'),
            this.persistence ? runtimeState(next) : next,
          ),
        );
      }
      this.state = next;
      await confirmApplied?.();
    });
    this.queue = result.catch(() => undefined);
    return result;
  }
  async add(name: string, bytes: Buffer) {
    if (this.failure || !this.ready) throw new Error('music_state_invalid');
    return this.installTrackAsset(name, bytes);
  }
  /** Install a validated package asset without requiring music playback to be initialized. */
  async installTrackAsset(name: string, bytes: Buffer, repair = false) {
    await this.stage('music_validate', { name, bytes: bytes.length }, () => {
      if (!audioBytes(name, bytes)) throw new Error('music_track_invalid');
    });
    const id = `${createHash('sha256').update(bytes).digest('hex')}.${name.split('.').at(-1)!.toLowerCase()}`;
    this.installedThisRun.add(id);
    return this.trackWrites.run(async () => {
      const track = musicTrackSchema.parse({ id, name: basename(name) });
      const target = join(this.directory, 'tracks', id);
      const temporary = join(this.directory, 'tracks', `tmp-${randomUUID()}`);
      await ensureDirectory(join(this.directory, 'tracks'));
      await safePath(join(this.directory, 'tracks'));
      try {
        // OBS may hold the existing media file open on Windows. Reuse it only
        // after the same integrity and path checks used for playback.
        await this.trackPath(id);
        return track;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          if (!repair || !(error instanceof Error) || error.message !== 'music_track_invalid')
            throw error;
        }
      }
      const fd = await this.stage('music_open_track', { name, id, target, temporary }, () =>
        open(temporary, 'wx', 0o600),
      );
      try {
        await this.stage('music_write', { name, id, bytes: bytes.length }, async () => {
          await fd.writeFile(bytes);
          await fd.sync();
        });
      } finally {
        await fd.close();
      }
      try {
        await this.stage('music_commit_track', { name, id }, async () => {
          try {
            await rename(temporary, target);
          } catch (error) {
            if (!['EEXIST', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? ''))
              throw error;
            // A concurrent import may have installed these bytes first.
            await this.trackPath(id);
          }
        });
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      return track;
    });
  }
  async trackPath(id: string) {
    if (!/^[a-f0-9]{64}\.(wav|mp3|ogg|flac|m4a)$/.test(id)) throw new Error('music_track_invalid');
    const path = await safePath(join(this.directory, 'tracks'), id);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024)
      throw new Error('music_track_invalid');
    const stamp = JSON.stringify([stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
    if (this.trackCache.get(id) === stamp) return path;
    const bytes = await readFile(path);
    if (
      !audioBytes(id, bytes) ||
      createHash('sha256').update(bytes).digest('hex') !== id.split('.')[0]
    )
      throw new Error('music_track_invalid');
    this.trackCache.set(id, stamp);
    while (this.trackCache.size > 128) this.trackCache.delete(this.trackCache.keys().next().value!);
    return path;
  }
  async configure(config: MusicConfig, preserveEntries = true) {
    const parsed = musicConfigSchema.parse(config);
    for (const group of MUSIC_GROUPS) {
      const old = this.state.config.groups[group].tracks;
      const used = new Set(
        parsed.groups[group].tracks.flatMap((track) => (track.entryId ? [track.entryId] : [])),
      );
      for (const track of parsed.groups[group].tracks) {
        if (!track.entryId) {
          const matches = old.filter(
            (item) =>
              item.id === track.id && item.startMs === track.startMs && item.endMs === track.endMs,
          );
          const candidate =
            preserveEntries && matches.length === 1 ? matches[0]!.entryId : undefined;
          track.entryId = candidate && !used.has(candidate) ? candidate : randomUUID();
          used.add(track.entryId);
        }
      }
    }
    musicConfigSchema.parse(parsed);
    for (const group of MUSIC_GROUPS)
      for (const track of parsed.groups[group].tracks)
        await this.stage('music_validate_stored_track', { group, id: track.id }, () =>
          this.trackPath(track.id),
        );
    await this.update((s) => {
      s.config = parsed;
    });
  }
  private async prepareArchive(zip: Buffer): Promise<MusicConfig> {
    // Fully validate before staging content; the config pointer is the only activation point.
    const { manifest, entries } = await this.stage(
      'music_validate_archive',
      { bytes: zip.length },
      () => readMusicPack(zip),
    );
    const config = defaultMusicConfig();
    for (const group of MUSIC_GROUPS) {
      const spec = manifest.groups[group];
      const tracks = [];
      for (const track of spec.tracks)
        tracks.push({
          ...(await this.installTrackAsset(basename(track.path), entries.get(track.path)!)),
          startMs: track.startMs,
          endMs: track.endMs,
        });
      config.groups[group] = { ...spec, tracks };
    }
    return config;
  }
  prepareBuiltin(): Promise<MusicConfig> {
    return (this.builtin ??= this.loadBuiltin().catch((error: unknown) => {
      this.builtin = undefined;
      throw error;
    }));
  }
  private async loadBuiltin(): Promise<MusicConfig> {
    if (!this.builtinPack) throw new Error('builtin_music_unavailable');
    const file = await lstat(this.builtinPack);
    if (!file.isFile() || file.size > MUSIC_MAX_BYTES) throw new Error('music_archive_invalid');
    return this.prepareArchive(await readFile(this.builtinPack));
  }
  async import(zip: Buffer | 'builtin') {
    if (this.importing || this.failure || !this.ready) throw new Error('music_import_unavailable');
    this.importing = true;
    try {
      await this.configure(
        zip === 'builtin' ? await this.prepareBuiltin() : await this.prepareArchive(zip),
        false,
      );
    } finally {
      this.importing = false;
    }
  }
  async hold(held: boolean, reason: 'external' | 'stop' = 'external', preserveStinger = false) {
    await this.update((s) => {
      s.held = held;
      if (held) s.holdReason = reason;
      else delete s.holdReason;
      if (preserveStinger) s.stingerHeld = true;
      else delete s.stingerHeld;
    });
  }
  async consume(key: string) {
    await this.update((s) => {
      s.consumed = [...new Set([...s.consumed.filter((k) => k !== key), key])].slice(-64);
    });
  }
}
export function looping(group: MusicGroup) {
  return group === 'waiting' || group === 'technical';
}
