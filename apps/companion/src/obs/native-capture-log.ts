import { OBS_CAPTURE_INPUT } from './desired-state.js';

export const OBS_CAPTURE_LOG_NAMES = [OBS_CAPTURE_INPUT, 'Mizar · CS2 Game Capture'];

export interface ObsNativeLogEvent {
  category: 'hook' | 'window_capture' | 'renderer';
  outcome: 'attempt' | 'success' | 'stopped' | 'failure' | 'retry';
  source: 'mizar_capture' | 'other_capture' | null;
  reason:
    | 'process_open_failed'
    | 'hook_file_locked'
    | 'hook_file_update_failed'
    | 'capture_failure'
    | 'renderer_failure'
    | null;
  code: number | null;
  occurredAt: string | null;
}

function captureEvent(line: string, occurredAt: string | null): ObsNativeLogEvent | null {
  const text = line.replace(/^\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?:\s+/, '');
  if (text === line) return null;
  const capture = /^\[(game-capture|window-capture): '(.*)'\]\s+(.*)$/.exec(text);
  const body = capture?.[3] ?? text;
  const openFailure = /^(?:hook_direct:\s*)?could not open process:/i.test(body);
  const updateFailure = /^update_hook_file:\s*failed to update /i.test(body);
  const globalSuccess = !capture && /^d3d11 shared texture capture successful$/i.test(body);
  const rendererFailure =
    !capture &&
    !/^D3D11 GPU priority setup failed \(not admin\?\)$/i.test(body) &&
    (/^(?:(?:device|gs)_[a-z0-9_]+ \(D3D11\):|Device Removed Reason:|HasBadNV12Output failed:|Failed (?:querying WDDM|enumerating devices)|IDXGIOutput6::GetDesc1 failed:|gs_vertexbuffer_flush:)/i.test(
      body,
    ) ||
      (/^(?:D3D11|DXGI|Failed to create D3D|Failed to initialize video|gs_create|device_create)/i.test(
        body,
      ) &&
        /fail|error|removed|lost/i.test(body)));
  const hook = capture?.[1] === 'game-capture';
  let outcome: ObsNativeLogEvent['outcome'];
  if (hook && /^attempting to hook (?:fullscreen )?process: /i.test(body)) outcome = 'attempt';
  else if (
    globalSuccess ||
    (hook && /^(?:d3d11 )?(?:memory|shared texture) capture successful$/i.test(body))
  )
    outcome = 'success';
  else if (
    hook &&
    /^(?:capture stopped|capture window no longer exists, terminating capture)$/i.test(body)
  )
    outcome = 'stopped';
  else if (hook && /^hook not loaded yet, retrying\.\.$/i.test(body)) outcome = 'retry';
  else if (
    updateFailure ||
    rendererFailure ||
    (capture &&
      (/^(?:inject process failed|cannot initialize hook)/i.test(body) ||
        (/^(?:hook_direct:|hook:|init_[a-z_]+(?::| failed)|error acquiring|cannot capture|failed to|could not|game capture |\[WGC\])/i.test(
          body,
        ) &&
          /fail|error|not found|could not|unavailable|blacklisted/i.test(body))))
  )
    outcome = 'failure';
  else return null;
  const hex =
    rendererFailure &&
    /(?:\((?:0x)?([a-f0-9]{8})\)|(?:Reason:|failed:|caps:)\s*(?:0x)?([a-f0-9]{8}))\s*$/i.exec(body);
  const decimal = /[:(]\s*(-?\d{1,11})\)?\.?$/.exec(body)?.[1];
  const value = hex
    ? Number.parseInt(hex[1] ?? hex[2]!, 16)
    : decimal === undefined
      ? NaN
      : Number(decimal);
  const code = outcome === 'failure' && value >= -2147483648 && value <= 4294967295 ? value : null;
  return {
    occurredAt,
    category:
      hook || updateFailure || globalSuccess ? 'hook' : capture ? 'window_capture' : 'renderer',
    outcome,
    source:
      capture && !updateFailure
        ? OBS_CAPTURE_LOG_NAMES.includes(capture[2]!)
          ? 'mizar_capture'
          : 'other_capture'
        : null,
    reason: updateFailure
      ? code === 32
        ? 'hook_file_locked'
        : 'hook_file_update_failed'
      : openFailure
        ? 'process_open_failed'
        : rendererFailure
          ? 'renderer_failure'
          : outcome === 'failure'
            ? 'capture_failure'
            : null,
    code,
  };
}

export function scanCapture(text: string, started: Date, modified: number) {
  let ordered = true;
  let oversized = false;
  const date = new Date(started);
  const clock = () =>
    date.getHours() * 3600000 +
    date.getMinutes() * 60000 +
    date.getSeconds() * 1000 +
    date.getMilliseconds();
  let previous = clock();
  let latestCaptureEvent: ObsNativeLogEvent | null = null;
  let latestCaptureFailure: ObsNativeLogEvent | null = null;
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    if (line.length > 8192) {
      oversized = true;
      continue;
    }
    const stamp = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?:/.exec(line);
    if (!stamp) continue;
    const [hour, minute, second] = stamp.slice(1, 4).map(Number) as [number, number, number];
    const ms = Number((stamp[4] ?? '').padEnd(3, '0'));
    const current = hour * 3600000 + minute * 60000 + second * 1000 + ms;
    if (current < previous - 1000 && previous >= 20 * 3600000 && current <= 4 * 3600000)
      date.setDate(date.getDate() + 1);
    else if (current < previous - 1000) ordered = false;
    date.setHours(hour, minute, second, ms);
    ordered &&=
      hour === date.getHours() &&
      minute === date.getMinutes() &&
      second === date.getSeconds() &&
      date.getTime() >= started.getTime() - 1000 &&
      date.getTime() <= modified + 60000;
    previous = current;
    const event = captureEvent(line, ordered ? date.toISOString() : null);
    if (!event || event.source === 'other_capture') continue;
    latestCaptureEvent = event;
    if (event.outcome === 'failure') latestCaptureFailure = event;
    else if (event.outcome === 'success') latestCaptureFailure = null;
  }
  return {
    timestampStatus: ordered ? ('ordered' as const) : ('uncertain' as const),
    oversized,
    latestCaptureEvent,
    latestCaptureFailure,
  };
}
