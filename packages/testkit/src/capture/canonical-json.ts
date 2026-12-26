import { canonicalJson } from '@mizar/protocol';
export { canonicalJson };

export function canonicalJsonLine(value: unknown): string {
  return `${canonicalJson(value)}\n`;
}
