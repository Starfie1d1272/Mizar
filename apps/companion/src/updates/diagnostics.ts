/** Fixed transport codes only; never treat arbitrary exception fields as diagnostics. */
export function diagnosticNetworkCode(value: unknown): string | undefined {
  return typeof value === 'string' &&
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'ENOTFOUND',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ETIMEDOUT',
      'EPIPE',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
      'UND_ERR_SOCKET',
    ].includes(value)
    ? value
    : undefined;
}
