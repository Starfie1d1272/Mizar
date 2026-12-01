export type ResourcePhase = 'missing' | 'downloading' | 'verifying' | 'ready' | 'failed';

export interface ResourceStatus {
  packId: string;
  phase: ResourcePhase;
  downloadedBytes: number;
  activeVersion: string | null;
  activeSha256: string | null;
  failure: string | null;
}

export interface PrepareOfficialResource {
  (input: {
    directory: string;
    signal: AbortSignal;
    onProgress: (bytes: number) => void;
  }): Promise<{ version: string; sha256: string; manifestDigest: string }>;
}

export interface StoreOptions {
  root: string;
  diagnostic?: (packId: string, error: unknown) => void;
  activateWhenSafe?: (commit: () => Promise<void>) => Promise<boolean>;
}

export class ResourceStoreError extends Error {
  constructor(
    public readonly code: string,
    public readonly totalBytes?: number,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}
