import { isAbsolute, join } from 'node:path';
import { createSupportBundle } from './support-bundle.js';

const [stateRoot] = process.argv.slice(2);
if (!stateRoot || !isAbsolute(stateRoot)) throw new Error('absolute_state_root_required');
try {
  const result = await createSupportBundle({
    logsDirectory: join(stateRoot, 'logs'),
    maxZipBytes: 32 * 1024 * 1024,
  });
  process.stdout.write(JSON.stringify({ exportId: result.exportId }));
} catch (error) {
  process.stdout.write(
    JSON.stringify({ error: error instanceof Error ? error.message : 'export_failed' }),
  );
}
