import { PACK_ID, REPLAY_IDS } from '@mizar/resource-pack-contract';
import { prepareCurrentResource } from '../resource-store/recovery.js';

export async function installOfficialPack({
  store,
  resourceManifest,
  signal = new globalThis.AbortController().signal,
}) {
  signal.throwIfAborted();
  const status = store.getStatus(PACK_ID);
  if (
    status.phase === 'ready' &&
    status.activeVersion === resourceManifest.version &&
    status.activeSha256 === resourceManifest.sha256
  ) {
    try {
      await assertDefaultEplReadable(store, signal);
      return { packId: PACK_ID, packVersion: resourceManifest.version, resourcesReady: true };
    } catch {
      // Cached files are incomplete; fall through to repair from the verified manifest.
    }
  }
  await store.repair(PACK_ID, prepareCurrentResource(resourceManifest), { signal });
  const updated = store.getStatus(PACK_ID);
  if (
    updated.phase !== 'ready' ||
    updated.activeVersion !== resourceManifest.version ||
    updated.activeSha256 !== resourceManifest.sha256
  ) {
    throw new Error('Default official resource identity is not active; installation is incomplete');
  }
  await assertDefaultEplReadable(store, signal);
  signal.throwIfAborted();
  return { packId: PACK_ID, packVersion: resourceManifest.version, resourcesReady: true };
}

async function assertDefaultEplReadable(store, signal) {
  for (const id of REPLAY_IDS) {
    signal.throwIfAborted();
    await store.assertFile(PACK_ID, `fixtures/${id}/replay/manifest.json`, signal);
  }
  signal.throwIfAborted();
  await store.assertFile(PACK_ID, 'fixtures/epl-inferno-video/replay/background.mp4', signal);
  signal.throwIfAborted();
}
