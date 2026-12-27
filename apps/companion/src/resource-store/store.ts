import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isSha256, isVersion, PACK_ID } from '@mizar/resource-pack-contract';
import {
  ResourceStoreError,
  type PrepareOfficialResource,
  type ResourceStatus,
  type StoreOptions,
} from './contract.js';
import { assertRangeFile, atomicJson, ensureDirectory, readJson, readRangeFile } from './files.js';
import { safePath } from '../infrastructure/safe-path.js';

interface CurrentPointer {
  version: string;
  sha256: string;
  manifestDigest: string;
  directory: string;
}

const VERSION_DIR_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[a-f0-9]{8})?$/;

function parsePointer(value: unknown): CurrentPointer | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (
    !isVersion(record.version) ||
    !isSha256(record.sha256) ||
    !isSha256(record.manifestDigest) ||
    typeof record.directory !== 'string' ||
    !VERSION_DIR_PATTERN.test(record.directory)
  )
    return null;
  return {
    version: record.version as string,
    sha256: record.sha256 as string,
    manifestDigest: record.manifestDigest as string,
    directory: record.directory,
  };
}

export function defaultResourceRoot(): string {
  if (process.platform === 'win32') {
    if (!process.env.LOCALAPPDATA) throw new ResourceStoreError('resource_root_unavailable');
    return join(process.env.LOCALAPPDATA, 'Mizar', 'assets');
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'Mizar', 'assets');
}

export class ResourceStore {
  private readonly root: string;
  private readonly packRoot: string;
  private readonly stagingRoot: string;
  private readonly pointerPath: string;
  private readonly pendingPath: string;
  private pendingPointer: CurrentPointer | null = null;
  private activeDirectory: string | null = null;
  private activeManifestDigest: string | null = null;
  private status: ResourceStatus = {
    packId: PACK_ID,
    phase: 'missing',
    downloadedBytes: 0,
    activeVersion: null,
    activeSha256: null,
    failure: null,
  };
  private controller: AbortController | undefined;
  private operation: Promise<void | boolean> | undefined;
  private closed = false;

  private constructor(private readonly options: StoreOptions) {
    this.root = resolve(options.root);
    this.packRoot = join(this.root, 'epl-default');
    this.stagingRoot = join(this.packRoot, 'staging');
    this.pointerPath = join(this.packRoot, 'current.json');
    this.pendingPath = join(this.packRoot, 'pending.json');
  }

  static async open(options: StoreOptions): Promise<ResourceStore> {
    const store = new ResourceStore(options);
    await ensureDirectory(store.root);
    await ensureDirectory(store.packRoot);
    await store.cleanStaging();
    await store.restore();
    await store.pruneUnusedDirectories();
    return store;
  }

  private async cleanStaging(): Promise<void> {
    await rm(this.stagingRoot, { recursive: true, force: true }).catch(() => {});
    await ensureDirectory(this.stagingRoot);
  }

  private async restore(): Promise<void> {
    try {
      this.pendingPointer = parsePointer(
        await readJson(this.packRoot, 'pending.json').catch(() => null),
      );
      if (this.pendingPointer && (await this.hasPointerDirectory(this.pendingPointer))) {
        await this.commitPointer(this.pendingPointer);
      } else {
        await this.clearPending();
      }
    } catch (error) {
      this.options.diagnostic?.(PACK_ID, error);
    }
    try {
      const pointer = parsePointer(await readJson(this.packRoot, 'current.json'));
      if (!pointer) {
        this.status = {
          packId: PACK_ID,
          phase: 'missing',
          downloadedBytes: 0,
          activeVersion: null,
          activeSha256: null,
          failure: null,
        };
        return;
      }
      const dirPath = join(this.packRoot, pointer.directory);
      const info = await lstat(dirPath);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw new ResourceStoreError('resource_pointer_invalid');
      this.activeDirectory = pointer.directory;
      this.activeManifestDigest = pointer.manifestDigest;
      this.status = {
        packId: PACK_ID,
        phase: 'ready',
        downloadedBytes: 0,
        activeVersion: pointer.version,
        activeSha256: pointer.sha256,
        failure: null,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        this.options.diagnostic?.(PACK_ID, error);
      this.activeDirectory = null;
      this.activeManifestDigest = null;
      this.status = {
        packId: PACK_ID,
        phase: 'missing',
        downloadedBytes: 0,
        activeVersion: null,
        activeSha256: null,
        failure: null,
      };
    }
  }

  private async hasPointerDirectory(pointer: CurrentPointer): Promise<boolean> {
    try {
      return (await lstat(join(this.packRoot, pointer.directory))).isDirectory();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async clearPending(): Promise<void> {
    await rm(this.pendingPath, { force: true });
    this.pendingPointer = null;
  }

  private async commitPointer(pointer: CurrentPointer): Promise<void> {
    await atomicJson(this.pointerPath, pointer);
    try {
      await this.clearPending();
    } finally {
      this.activeDirectory = pointer.directory;
      this.activeManifestDigest = pointer.manifestDigest;
      this.status = {
        ...this.status,
        phase: 'ready',
        activeVersion: pointer.version,
        activeSha256: pointer.sha256,
        failure: null,
      };
    }
  }

  private async pruneUnusedDirectories(): Promise<void> {
    const entries = await readdir(this.packRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (
        !VERSION_DIR_PATTERN.test(entry.name) ||
        entry.name === this.activeDirectory ||
        entry.name === this.pendingPointer?.directory
      )
        continue;
      if (entry.isDirectory()) {
        await rm(join(this.packRoot, entry.name), { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  private assertPack(packId: string): void {
    if (this.closed) throw new ResourceStoreError('resource_store_closed');
    if (packId !== PACK_ID) throw new ResourceStoreError('resource_pack_unknown');
  }

  getStatus(packId: string = PACK_ID): ResourceStatus {
    this.assertPack(packId);
    return { ...this.status };
  }

  list(): ResourceStatus[] {
    return [{ ...this.status }];
  }

  async verifyExact(ref: { id: string; version: string; digest?: string }): Promise<void> {
    this.assertPack(ref.id);
    if (
      !this.activeDirectory ||
      !this.activeManifestDigest ||
      !ref.digest ||
      this.status.activeVersion !== ref.version ||
      this.activeManifestDigest !== ref.digest
    )
      throw new ResourceStoreError('resource_not_ready');
  }

  async assertFile(packId: string, path: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.assertPack(packId);
    if (!this.activeDirectory) throw new ResourceStoreError('resource_not_ready');
    const base = join(this.packRoot, this.activeDirectory);
    const full = await safePath(base, path);
    return assertRangeFile(full, path, signal);
  }

  async assertExactFile(
    ref: { id: string; version: string; digest?: string },
    filePath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.verifyExact(ref);
    return this.assertFile(ref.id, filePath, signal);
  }

  async read(
    packId: string,
    path: string,
    range?: string,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<typeof readRangeFile>>> {
    this.assertPack(packId);
    if (!this.activeDirectory) throw new ResourceStoreError('resource_not_ready');
    const base = join(this.packRoot, this.activeDirectory);
    const full = await safePath(base, path);
    return readRangeFile(full, path, range, signal);
  }

  async repair(
    packId: string,
    prepare: PrepareOfficialResource,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    this.assertPack(packId);
    if (this.operation) throw new ResourceStoreError('resource_operation_conflict');
    const controller = new AbortController();
    this.controller = controller;
    const signal = options?.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;

    const run = async () => {
      const stageDir = join(this.stagingRoot, `extract-${randomUUID()}`);
      await ensureDirectory(this.stagingRoot);
      await ensureDirectory(stageDir);
      const previousPhase = this.status.phase;
      this.status = {
        ...this.status,
        phase: 'downloading',
        downloadedBytes: 0,
        failure: null,
      };
      let movedDirectory: string | undefined;
      try {
        const prepared = await prepare({
          directory: stageDir,
          signal,
          onProgress: (bytes) => {
            this.status.downloadedBytes = bytes;
          },
        });
        signal.throwIfAborted();
        if (
          !isVersion(prepared.version) ||
          !isSha256(prepared.sha256) ||
          !isSha256(prepared.manifestDigest)
        )
          throw new ResourceStoreError('resource_descriptor_invalid');
        this.status.phase = 'verifying';

        let targetDirName = prepared.version;
        if (
          this.activeDirectory === targetDirName ||
          this.pendingPointer?.directory === targetDirName
        ) {
          targetDirName = `${prepared.version}-${randomUUID().slice(0, 8)}`;
        } else {
          await rm(join(this.packRoot, targetDirName), { recursive: true, force: true }).catch(
            () => {},
          );
          const existing = await lstat(join(this.packRoot, targetDirName)).catch(() => null);
          if (existing) targetDirName = `${prepared.version}-${randomUUID().slice(0, 8)}`;
        }

        await rename(stageDir, join(this.packRoot, targetDirName));
        movedDirectory = targetDirName;
        const nextPointer: CurrentPointer = {
          version: prepared.version,
          sha256: prepared.sha256,
          manifestDigest: prepared.manifestDigest,
          directory: targetDirName,
        };

        const commit = () => this.commitPointer(nextPointer);
        if (this.options.activateWhenSafe) {
          const activated = await this.options.activateWhenSafe(commit);
          if (!activated) {
            await atomicJson(this.pendingPath, nextPointer);
            this.pendingPointer = nextPointer;
            await this.pruneUnusedDirectories();
            throw new ResourceStoreError('resource_activation_deferred');
          }
        } else {
          await commit();
        }
        await this.pruneUnusedDirectories();
      } catch (error) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        if (
          movedDirectory &&
          movedDirectory !== this.activeDirectory &&
          movedDirectory !== this.pendingPointer?.directory
        )
          await rm(join(this.packRoot, movedDirectory), { recursive: true, force: true }).catch(
            () => {},
          );
        const code = error instanceof ResourceStoreError ? error.code : 'resource_io_failed';
        this.options.diagnostic?.(PACK_ID, error);
        if (this.activeDirectory) {
          this.status = {
            ...this.status,
            phase: previousPhase === 'ready' ? 'ready' : 'failed',
            failure: code,
          };
        } else {
          this.status = {
            ...this.status,
            phase: 'failed',
            failure: code,
          };
        }
        throw error;
      } finally {
        this.controller = undefined;
        this.operation = undefined;
      }
    };

    const operation = run();
    this.operation = operation;
    return operation;
  }

  async activatePending(): Promise<boolean> {
    const pending = this.pendingPointer;
    if (this.closed || this.operation || !pending) return false;
    const run = async () => {
      if (!(await this.hasPointerDirectory(pending))) {
        await this.clearPending();
        return false;
      }
      const commit = () => this.commitPointer(pending);
      if (this.options.activateWhenSafe) {
        if (!(await this.options.activateWhenSafe(commit))) return false;
      } else {
        await commit();
      }
      await this.pruneUnusedDirectories();
      return true;
    };
    const operation = run();
    this.operation = operation;
    try {
      return await operation;
    } finally {
      this.operation = undefined;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.controller?.abort();
    await this.operation?.catch(() => {});
  }
}
