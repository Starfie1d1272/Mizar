import type { ObsRpc } from './reconcile.js';
import { ObsVideoError } from './video-transaction.js';

// Keep the deployed Steam OBS baseline supported alongside the newer stable major.
const MIN_OBS_MAJOR = 32;

const REQUIRED_REQUESTS = [
  'GetSceneCollectionList',
  'GetSceneList',
  'GetCurrentProgramScene',
  'SetCurrentProgramScene',
  'GetInputList',
  'GetSceneItemList',
  'GetVideoSettings',
  'GetStreamStatus',
  'GetRecordStatus',
];

/** Preparation policy only; recovery and output shutdown remain independent. */
export async function requireSupportedObs(obs: ObsRpc): Promise<void> {
  const { obsVersion, availableRequests } = await obs.call('GetVersion');
  const parsed =
    typeof obsVersion === 'string' ? /^(\d+)\.\d+\.\d+(?:-[\w.-]+)?$/.exec(obsVersion) : null;
  if (!parsed)
    throw new ObsVideoError('obs_version_unknown', '无法确认 OBS 版本，请重新检查连接。');
  if (Number(parsed[1]) < MIN_OBS_MAJOR)
    throw new ObsVideoError(
      'obs_version_unsupported',
      `当前 OBS ${obsVersion} 不受支持，请升级到 OBS ${MIN_OBS_MAJOR} 或更新版本后重新准备。`,
    );
  if (Array.isArray(availableRequests)) {
    const missing = REQUIRED_REQUESTS.filter((request) => !availableRequests.includes(request));
    if (missing.length)
      throw new ObsVideoError(
        'obs_capability_missing',
        `OBS 缺少准备所需接口：${missing.join('、')}。`,
      );
  }
}
