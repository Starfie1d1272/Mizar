export function redactDiagnosticText(value: string, limit = 4096): string {
  const clean = value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
      try {
        return new URL(url).origin + '/[redacted-url]';
      } catch {
        return '[redacted-url]';
      }
    })
    .replace(/([a-z]:[\\/]+Users[\\/]+)[^\\/\s]+/gi, '$1[user]')
    .replace(/(\/(?:home|Users)\/)[^/\s]+/g, '$1[user]')
    .split('\n')
    .map((line) =>
      /(?:authorization|token|password|credential|secret|api[_-]?key)["']?\s*[:=]|bearer\s+\S+|rh_mizar_[a-z0-9_-]+/i.test(
        line,
      )
        ? '[credential-bearing line redacted]'
        : line,
    )
    .join('\n');
  return clean.length > limit
    ? clean.slice(0, limit) + ` [truncated at ${limit} characters]`
    : clean;
}
