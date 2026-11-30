import { readFile } from 'node:fs/promises';
import { createSupportBundle, type SupportBundleOptions } from './support-bundle.js';

export async function submitFeedback(input: {
  description: string;
  contact: string;
  hasBundle: boolean;
  endpoint: string;
  appVersion: string;
  bundle?: SupportBundleOptions;
  fetch?: typeof fetch;
}): Promise<{ ok: true; reportId: string }> {
  const description = input.description.trim();
  const contact = input.contact.trim();
  if (description.length > 2000 || contact.length > 200 || (!description && !input.hasBundle))
    throw new Error('invalid_feedback');
  const form = new FormData();
  form.set(
    'metadata',
    JSON.stringify({
      description,
      contact,
      appVersion: input.appVersion.slice(0, 64),
      os: `${process.platform} ${process.arch}`.slice(0, 64),
      hasBundle: input.hasBundle,
    }),
  );
  if (input.hasBundle) {
    if (!input.bundle) throw new Error('support_logs_unavailable');
    const bundle = await createSupportBundle(input.bundle);
    form.set(
      'bundle',
      new Blob([new Uint8Array(await readFile(bundle.path))], { type: 'application/zip' }),
      'diagnostics.zip',
    );
  }
  const response = await (input.fetch ?? fetch)(
    `${input.endpoint.replace(/\/$/, '')}/v1/diagnostics/feedback`,
    { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(30_000) },
  );
  if (!response.ok) throw new Error(`feedback_http_${response.status}`);
  const result: unknown = await response.json();
  if (
    !result ||
    typeof result !== 'object' ||
    !('ok' in result) ||
    result.ok !== true ||
    !('reportId' in result) ||
    typeof result.reportId !== 'string' ||
    !/^MZ-[A-Z0-9]{6}$/.test(result.reportId)
  )
    throw new Error('feedback_invalid_response');
  return { ok: true, reportId: result.reportId };
}
