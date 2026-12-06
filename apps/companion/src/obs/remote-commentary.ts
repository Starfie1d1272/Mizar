import { z } from 'zod';
import type { ObsRpc } from './reconcile.js';

export const commentaryPreferenceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('autoTeamspeak') }).strict(),
  z.object({ mode: z.literal('application'), window: z.string().min(1) }).strict(),
  z.object({ mode: z.literal('disabled') }).strict(),
]);
export const legacyCommentaryPreferenceSchema = z
  .union([commentaryPreferenceSchema, z.object({ mode: z.literal('existingInput') })])
  .transform((value): z.infer<typeof commentaryPreferenceSchema> =>
    value.mode === 'existingInput' ? { mode: 'autoTeamspeak' } : value,
  );
export type CommentaryPreference = z.infer<typeof commentaryPreferenceSchema>;
type Candidate = { window: string; label: string };

// OBS encodes # and : before joining title, class and executable with colons.
function executable(window: unknown): string | null {
  if (typeof window !== 'string') return null;
  const parts = window.split(':');
  if (parts.length !== 3 || parts.some((part) => !part)) return null;
  return parts[2]!.replaceAll('#3A', ':').replaceAll('#22', '#').toLowerCase();
}
export function isTeamspeak(window: unknown): boolean {
  const exe = executable(window);
  return (
    exe !== null && ['ts3client_win64.exe', 'ts3client_win32.exe', 'teamspeak.exe'].includes(exe)
  );
}
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
    : [];
}

export async function commentaryWindows(obs: ObsRpc, inputUuid: string): Promise<Candidate[]> {
  const result = await obs.call('GetInputPropertiesListPropertyItems', {
    inputUuid,
    propertyName: 'window',
  });
  if (!Array.isArray(result.propertyItems)) throw new Error('commentary_windows_unknown');
  const candidates = records(result.propertyItems)
    .filter(
      (item) =>
        item.itemEnabled !== false &&
        typeof item.itemValue === 'string' &&
        executable(item.itemValue) !== null,
    )
    .map((item) => ({
      window: item.itemValue as string,
      label: typeof item.itemName === 'string' ? item.itemName : (item.itemValue as string),
    }));
  return candidates;
}
