import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { replaceDurableJson } from '../infrastructure/durable-json.js';

const selectionSchema = z
  .strictObject({
    origin: z.enum(['local', 'online', 'local-bp']),
    matchId: z.string().min(1).max(128),
  })
  .nullable();

export type MatchSelection = z.infer<typeof selectionSchema>;

export class MatchSelectionStore {
  constructor(private readonly path: string) {}

  async read(): Promise<MatchSelection | undefined> {
    try {
      return selectionSchema.parse(JSON.parse(await readFile(this.path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  write(selection: MatchSelection, canCommit?: () => boolean): Promise<boolean> {
    return replaceDurableJson(this.path, selection, canCommit ? { canCommit } : {});
  }
}
