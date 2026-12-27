export type ProgramSourceFreshness = 'awaiting' | 'fresh' | 'stale';

/** Freshness from the current source only; no access to private observations. */
export function sourceFreshness(
  hasTelemetry: boolean,
  receivedMonotonicMs: number | undefined,
  nowMonotonicMs: number,
  staleAfterMs: number,
): ProgramSourceFreshness {
  if (!Number.isFinite(staleAfterMs) || staleAfterMs < 0) {
    throw new RangeError('staleAfterMs must be a finite non-negative number');
  }
  if (!Number.isFinite(nowMonotonicMs)) {
    throw new RangeError('nowMonotonicMs must be a finite number');
  }
  if (receivedMonotonicMs !== undefined && nowMonotonicMs < receivedMonotonicMs) {
    throw new RangeError(
      'nowMonotonicMs must not precede the program source receive monotonic time',
    );
  }
  if (!hasTelemetry || receivedMonotonicMs === undefined) return 'awaiting';
  return nowMonotonicMs - receivedMonotonicMs > staleAfterMs ? 'stale' : 'fresh';
}
