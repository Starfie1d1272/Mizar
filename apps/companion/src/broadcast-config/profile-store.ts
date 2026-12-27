import { randomUUID } from 'node:crypto';
import { lstat, readFile, unlink } from 'node:fs/promises';
import { canonicalJson } from '@mizar/hud-config';
import {
  broadcastActiveSnapshotSchema,
  broadcastProfileSchema,
  MODULE_KINDS,
  parseBroadcastProfileDocument,
  type BroadcastActiveSnapshot,
  type BroadcastProfile,
  type BroadcastProfileDocument,
  type ModuleKind,
  type ResourceRef,
} from '@mizar/broadcast-config';
import { durableJsonByteLength, replaceDurableJson } from '../infrastructure/durable-json.js';
import { SerialCommitQueue } from '../infrastructure/serial-commit.js';
import { backupLegacyConfig } from './legacy-backup.js';
import { collectBroadcastResources, migrateProfileDocument } from './migrate-profile-document.js';

const documentLimit = 16 * 1024 * 1024;
type Snapshot = BroadcastActiveSnapshot;
type Part<K extends ModuleKind> = {
  value: Snapshot['resolved'][K];
  lock: Snapshot['lock'];
};

export interface ProfileStoreOptions {
  path: string;
  initial(): Promise<BroadcastProfileDocument>;
  /** True only while the updater can still roll back the current startup. */
  deferMigration?: boolean;
  prepareLegacy?(input: unknown): Promise<unknown>;
  migrateAssets?(document: BroadcastProfileDocument): Promise<BroadcastProfileDocument>;
  withApplyGuard<T>(operation: (canCommit: () => boolean) => Promise<T>): Promise<T>;
  withReferenceGuard<T>(operation: () => Promise<T>): Promise<T>;
  isDeleting(ref: ResourceRef): Promise<boolean>;
  resolve<K extends ModuleKind>(kind: K, value: BroadcastProfile[K]): Promise<Part<K>>;
  /** On error the same consumer must retain its previous output. */
  reconcile<K extends ModuleKind>(
    kind: K,
    next: Snapshot['resolved'][K],
    previous: Snapshot['resolved'][K],
  ): Promise<void>;
  diagnostic(error: unknown): void;
}

export class BroadcastProfileStore {
  // This single queue serializes profile changes, activation and shutdown's waitForApply.
  private readonly queue = new SerialCommitQueue();
  private document: BroadcastProfileDocument | undefined;
  private live: Snapshot | undefined;
  private legacyBytes: Buffer | undefined;
  private startupConfirmed = false;
  private migrationBlocked = false;
  private assetMigrationBlocked = false;
  private firstWriteDeferred = false;
  private failures: Partial<Record<ModuleKind, string>> = {};
  private applying = false;

  constructor(private readonly options: ProfileStoreOptions) {}

  private get state() {
    if (!this.document) throw new Error('broadcast_config_unavailable');
    return this.document;
  }

  get isApplying() {
    return this.applying;
  }
  waitForApply(): Promise<void> {
    return this.queue.flush();
  }

  get view() {
    return structuredClone({
      ...this.state,
      live: this.live!,
      failures: this.failures,
      writable: !this.legacyBytes && !this.firstWriteDeferred && !this.assetMigrationBlocked,
      migrationBlocked: this.migrationBlocked || this.assetMigrationBlocked,
      assetMigrationBlocked: this.assetMigrationBlocked,
    });
  }

  async load(): Promise<void> {
    return this.queue.run(async () => {
      if (this.document) return;
      let bytes: Buffer | undefined;
      try {
        const stat = await lstat(this.options.path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > documentLimit)
          throw new Error('broadcast_config_invalid');
        bytes = await readFile(this.options.path);
        if (bytes.byteLength > documentLimit) throw new Error('broadcast_config_invalid');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      let input: unknown = bytes
        ? JSON.parse(bytes.toString('utf8'))
        : await this.options.initial();
      const legacy = typeof input === 'object' && input !== null && 'version' in input;
      if (legacy && this.options.prepareLegacy) {
        try {
          input = await this.options.prepareLegacy(input);
        } catch (error) {
          this.options.diagnostic(error);
        }
      }
      const pendingLegacyCamera =
        legacy && Boolean((input as Record<string, unknown>).pendingLegacyCamera);
      let document = legacy
        ? migrateProfileDocument(input, randomUUID, {
            preservePendingLegacyCamera: pendingLegacyCamera,
          })
        : parseBroadcastProfileDocument(input);
      this.migrationBlocked = pendingLegacyCamera;
      if (bytes && this.options.migrateAssets && !this.migrationBlocked) {
        try {
          const migrated = await this.options.migrateAssets(document);
          if (migrated !== document) {
            document = migrated;
            if (bytes) this.legacyBytes = bytes;
          }
        } catch (error) {
          this.assetMigrationBlocked = true;
          if (bytes) this.legacyBytes = bytes;
          this.options.diagnostic(error);
        }
      }
      if (durableJsonByteLength(document, true) > documentLimit)
        throw new Error('broadcast_config_too_large');
      if (legacy || this.legacyBytes) {
        if (!bytes) throw new Error('broadcast_config_invalid');
        this.legacyBytes = bytes;
        if (
          !this.migrationBlocked &&
          !this.assetMigrationBlocked &&
          (!this.options.deferMigration || this.startupConfirmed)
        )
          await this.commitMigration(document);
      } else if (!bytes) {
        if (this.options.deferMigration && !this.startupConfirmed) this.firstWriteDeferred = true;
        else await replaceDurableJson(this.options.path, document, { compact: true });
      }
      this.document = document;
      this.live = structuredClone(document.activeSnapshot);
    });
  }

  /** The existing native startup acknowledgement ends the installer's automatic rollback window. */
  confirmStartup(): Promise<void> {
    return this.queue.run(async () => {
      this.startupConfirmed = true;
      if (
        this.document &&
        this.legacyBytes &&
        !this.migrationBlocked &&
        !this.assetMigrationBlocked
      )
        await this.commitMigration(this.document);
      if (this.document && this.firstWriteDeferred) {
        const appeared = await lstat(this.options.path).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return false;
          },
        );
        if (appeared) throw new Error('legacy_config_changed');
        await replaceDurableJson(this.options.path, this.document, { compact: true });
        this.firstWriteDeferred = false;
      }
    });
  }

  private async commitMigration(document: BroadcastProfileDocument) {
    const expected = this.legacyBytes;
    if (!expected) return;
    if (!(await readFile(this.options.path)).equals(expected))
      throw new Error('legacy_config_changed');
    const digest = await backupLegacyConfig(this.options.path, documentLimit);
    if (!digest || !(await readFile(this.options.path)).equals(expected))
      throw new Error('legacy_config_changed');
    await replaceDurableJson(this.options.path, document, { compact: true });
    this.legacyBytes = undefined;
    // The installer can no longer automatically roll back. Leave the original bytes
    // only if cleanup fails; a later launch never treats them as writable live data.
    try {
      await unlink(`${this.options.path}.backup-${digest}`);
    } catch (error) {
      this.options.diagnostic(error);
    }
  }

  private assertWritable() {
    if (this.assetMigrationBlocked) throw new Error('dependency_unavailable');
    if (this.migrationBlocked) throw new Error('camera_identity_unavailable');
    if (this.legacyBytes || this.firstWriteDeferred)
      throw new Error('broadcast_migration_startup_pending');
  }

  referencedResources(): ResourceRef[] {
    const refs = [
      ...this.state.profiles.flatMap(collectBroadcastResources),
      ...this.state.activeSnapshot.lock.resources,
      ...this.live!.lock.resources,
    ];
    return structuredClone([...new Map(refs.map((ref) => [canonicalJson(ref), ref])).values()]);
  }

  private async saveDocument(next: BroadcastProfileDocument, canCommit?: () => boolean) {
    const document = parseBroadcastProfileDocument(next);
    if (durableJsonByteLength(document, true) > documentLimit)
      throw new Error('broadcast_config_too_large');
    const committed = await replaceDurableJson(this.options.path, document, {
      compact: true,
      ...(canCommit ? { canCommit } : {}),
    });
    if (!committed) throw new Error('broadcast_apply_superseded');
    this.document = document;
  }

  save(value: BroadcastProfile, expectedRevision: string | null): Promise<BroadcastProfile> {
    const input = broadcastProfileSchema.parse(value);
    return this.queue.run(() =>
      this.options.withReferenceGuard(async () => {
        this.assertWritable();
        const existing = this.state.profiles.find((profile) => profile.id === input.id);
        if ((existing?.revision ?? null) !== expectedRevision) throw new Error('revision_conflict');
        await this.checkNewReferences(collectBroadcastResources(input));
        const saved = { ...input, revision: randomUUID() };
        await this.saveDocument({
          ...this.state,
          revision: randomUUID(),
          profiles: existing
            ? this.state.profiles.map((profile) => (profile.id === saved.id ? saved : profile))
            : [...this.state.profiles, saved],
        });
        return structuredClone(saved);
      }),
    );
  }

  delete(id: string, expectedRevision: string): Promise<void> {
    return this.queue.run(() =>
      this.options.withReferenceGuard(async () => {
        this.assertWritable();
        const existing = this.state.profiles.find((profile) => profile.id === id);
        if (existing?.revision !== expectedRevision) throw new Error('revision_conflict');
        await this.saveDocument({
          ...this.state,
          revision: randomUUID(),
          profiles: this.state.profiles.filter((profile) => profile.id !== id),
        });
      }),
    );
  }

  /** Existing live tools commit only their owned value; no reverse call into the tool queue.
   * An accepted edit is written once, then the owner publishes its already-validated state.
   */
  commitOwner<K extends ModuleKind>(
    kind: K,
    expectedLiveRevision: string,
    expectedDocumentRevision: string,
    part: Part<K> | undefined,
    update: (profiles: BroadcastProfile[]) => BroadcastProfile[] = (profiles) => profiles,
  ): Promise<string> {
    if (this.applying) return Promise.reject(new Error('production_busy'));
    return this.queue.run(async () => {
      this.assertWritable();
      if (
        this.live!.revision !== expectedLiveRevision ||
        this.state.revision !== expectedDocumentRevision
      )
        throw new Error('revision_conflict');
      return this.options.withApplyGuard((canCommit) =>
        this.options.withReferenceGuard(async () => {
          const profiles = update(structuredClone(this.state.profiles));
          await this.checkNewReferences(profiles.flatMap(collectBroadcastResources));
          const live = structuredClone(this.live!);
          let activeSnapshot = this.state.activeSnapshot;
          if (part) {
            (live.resolved as Record<ModuleKind, unknown>)[kind] = structuredClone(part.value);
            live.revision = randomUUID();
            live.sourceProfile = null;
            live.lock = this.updatedLock(live, part.lock, kind);
            const saved = structuredClone(activeSnapshot);
            (saved.resolved as Record<ModuleKind, unknown>)[kind] = structuredClone(part.value);
            saved.revision = live.revision;
            saved.sourceProfile = null;
            saved.lock = this.updatedLock(saved, part.lock, kind);
            activeSnapshot = saved;
            await this.checkNewReferences(live.lock.resources);
          }
          await this.saveDocument(
            { ...this.state, revision: randomUUID(), profiles, activeSnapshot },
            canCommit,
          );
          this.live = live;
          if (part) delete this.failures[kind];
          return live.revision;
        }),
      );
    });
  }

  private updatedLock(
    config: Snapshot,
    part: Snapshot['lock'],
    kind: ModuleKind,
  ): Snapshot['lock'] {
    const refs = new Map(
      [...config.lock.resources, ...part.resources].map((ref) => [canonicalJson(ref), ref]),
    );
    return {
      resources: collectBroadcastResources(config.resolved).map((ref) => {
        const verified = refs.get(canonicalJson(ref));
        if (!verified) throw new Error('broadcast_resource_unverified');
        return verified;
      }),
      tools: kind === 'camera' ? part.tools : config.lock.tools,
    };
  }

  addProfiles(input: BroadcastProfile[]): Promise<BroadcastProfile[]> {
    const parsed = input.map((item) => broadcastProfileSchema.parse(item));
    return this.queue.run(() =>
      this.options.withReferenceGuard(async () => {
        this.assertWritable();
        const copies = parsed.map((profile) => ({
          ...profile,
          id: randomUUID(),
          revision: randomUUID(),
        }));
        await this.checkNewReferences(copies.flatMap(collectBroadcastResources));
        await this.saveDocument({
          ...this.state,
          revision: randomUUID(),
          profiles: [...this.state.profiles, ...copies],
        });
        return structuredClone(copies);
      }),
    );
  }

  private async checkNewReferences(next: ResourceRef[]) {
    const current = new Set(this.referencedResources().map(canonicalJson));
    for (const ref of next)
      if (!current.has(canonicalJson(ref)) && (await this.options.isDeleting(ref)))
        throw new Error('resource_deleting');
  }

  apply(id: string, expectedRevision: string, expectedActiveRevision: string) {
    if (this.applying) return Promise.reject(new Error('production_busy'));
    this.applying = true;
    return this.queue.run(async () => {
      try {
        this.assertWritable();
        const profile = this.state.profiles.find((candidate) => candidate.id === id);
        if (!profile) throw new Error('preset_missing');
        if (profile.revision !== expectedRevision || this.live!.revision !== expectedActiveRevision)
          throw new Error('revision_conflict');
        return await this.options.withApplyGuard(async (canCommit) => {
          const previous = this.live!;
          const candidate = structuredClone(previous);
          candidate.revision = randomUUID();
          candidate.sourceProfile = { id: profile.id, revision: profile.revision };
          const resources = new Map(
            previous.lock.resources.map((ref) => [canonicalJson(ref), ref]),
          );
          const failures: Partial<Record<ModuleKind, string>> = {};
          // Protect the captured candidate across slow dependency I/O and owner changes.
          // Provider deletion only holds the short shared queue while checking references.
          await this.options.withReferenceGuard(async () => {
            const refs = collectBroadcastResources(profile);
            for (const ref of refs)
              if (await this.options.isDeleting(ref)) throw new Error('resource_deleting');
          });
          for (const kind of MODULE_KINDS) {
            try {
              const part = await this.options.resolve(kind, profile[kind]);
              if (!canCommit()) break;
              await this.options.reconcile(kind, part.value, candidate.resolved[kind]);
              (candidate.resolved as Record<ModuleKind, unknown>)[kind] = structuredClone(
                part.value,
              );
              for (const ref of part.lock.resources) resources.set(canonicalJson(ref), ref);
              if (kind === 'camera') candidate.lock.tools = structuredClone(part.lock.tools);
            } catch (error) {
              this.options.diagnostic(error);
              failures[kind] =
                error instanceof Error && error.message === 'camera_busy'
                  ? 'camera_busy'
                  : 'dependency_unavailable';
            }
          }
          candidate.lock.resources = collectBroadcastResources(candidate.resolved).map((ref) => {
            const verified = resources.get(canonicalJson(ref));
            if (!verified) throw new Error('broadcast_resource_unverified');
            return verified;
          });
          const superseded = !canCommit();
          this.failures = failures;
          const complete = !superseded && Object.keys(failures).length === 0;
          if (!complete) candidate.sourceProfile = null;
          this.live = broadcastActiveSnapshotSchema.parse(candidate);
          if (complete) {
            try {
              await this.options.withReferenceGuard(async () => {
                await this.checkNewReferences(this.live!.lock.resources);
                await this.saveDocument(
                  {
                    ...this.state,
                    revision: randomUUID(),
                    activeSnapshot: this.live!,
                  },
                  canCommit,
                );
              });
            } catch (error) {
              this.live = { ...this.live, sourceProfile: null };
              this.options.diagnostic(error);
              throw new Error('broadcast_activation_not_saved', { cause: error });
            }
          }
          if (superseded) throw new Error('broadcast_apply_superseded');
          return { applied: complete, view: this.view };
        });
      } finally {
        this.applying = false;
      }
    });
  }
}
