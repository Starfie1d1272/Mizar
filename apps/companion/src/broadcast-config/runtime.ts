import type { ActiveBroadcastSnapshot, AssetRef, ResourceRef } from '@mizar/broadcast-config';
import type { CameraModuleV2, CameraSourceRef } from '@mizar/broadcast-config';
import type { OrchestrationPreset } from '@mizar/protocol/orchestration';
import type { BroadcastDependencyResolver } from './resolver.js';
import type { BroadcastReferenceQueue } from './reference-queue.js';

export interface CameraFacadeDependencies {
  localPack(source: CameraSourceRef): Promise<string>;
  localTrackId(asset: AssetRef): Promise<string>;
  portable(preset: OrchestrationPreset, automaticEnabled: boolean): Promise<CameraModuleV2>;
}

/** Providers share this queue with their final reference check and deletion mark. */
export interface BroadcastRuntimeDependencies {
  path: string;
  hudPath?: string | undefined;
  musicAutomaticEnabled: boolean;
  references: BroadcastReferenceQueue;
  isDeleting(ref: ResourceRef): Promise<boolean>;
  resolve: BroadcastDependencyResolver;
  camera: CameraFacadeDependencies;
  localTrackId(ref: AssetRef): Promise<string>;
  lockForActive(
    resolved: ActiveBroadcastSnapshot['resolved'],
  ): Promise<ActiveBroadcastSnapshot['lock']>;
  verifyActive(active: ActiveBroadcastSnapshot): Promise<void>;
}
