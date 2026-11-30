interface Env {
  DIAGNOSTICS_BUCKET: R2Bucket;
  FEEDBACK_LIMITER?: RateLimit;
  ACCEPTING?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
  FEEDBACK_VIEW_BASE_URL?: string;
}

// Whole multipart request; matches the ingress `max_size 11MB`. The ZIP attachment keeps its own cap.
const MAX_REQUEST_BYTES = 11 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 10 * 1024 * 1024;
// Only the domestic reverse proxy may assert the real client address.
const TRUSTED_PROXY_IPS = new Set(['47.103.131.158']);

function clientKey(request: Request): string {
  const connecting = request.headers.get('cf-connecting-ip');
  const forwarded = request.headers.get('x-mizar-client-ip');
  return connecting && TRUSTED_PROXY_IPS.has(connecting) && forwarded
    ? forwarded
    : (connecting ?? 'unknown');
}

function error(status: number, code: string): Response {
  return Response.json({ error: code }, { status });
}

async function boundedBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function makeReportId(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `MZ-${Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')}`;
}

async function notify(
  env: Env,
  reportId: string,
  date: string,
  appVersion: string,
  os: string,
  bundleBytes: number | null,
): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const title = bundleBytes === null ? '💬 新的文字反馈' : '🛠 新的诊断反馈';
  const text = [
    title,
    `编号：${reportId}`,
    `日期：${date}`,
    `路径：feedback/${date}/${reportId}/`,
    `版本与平台：${appVersion} / ${os}`,
    bundleBytes === null ? '无附件' : `附件大小：${bundleBytes} 字节`,
    '用户描述及联系方式保存在私有反馈记录中。',
  ].join('\n');
  const reply_markup = env.FEEDBACK_VIEW_BASE_URL
    ? {
        inline_keyboard: [
          [
            {
              text: '查看反馈记录',
              url: `${env.FEEDBACK_VIEW_BASE_URL.replace(/\/$/, '')}/${reportId}`,
            },
          ],
        ],
      }
    : undefined;
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, reply_markup }),
      },
    );
    if (!response.ok) console.error('Telegram notification failed:', response.status);
  } catch {
    console.error('Telegram notification failed');
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/health') {
      return Response.json({ ok: true, accepting: env.ACCEPTING !== '0' });
    }
    if (request.method !== 'POST' || path !== '/v1/diagnostics/feedback')
      return error(404, 'not_found');
    if (env.ACCEPTING === '0') return error(503, 'feedback_paused');
    const key = clientKey(request);
    if (env.FEEDBACK_LIMITER && !(await env.FEEDBACK_LIMITER.limit({ key })).success)
      return error(429, 'rate_limited');
    const length = request.headers.get('content-length');
    if (length && Number(length) > MAX_REQUEST_BYTES) return error(413, 'payload_too_large');
    const bytes = await boundedBody(request);
    if (!bytes) return error(413, 'payload_too_large');
    let form: FormData;
    try {
      form = await new Response(bytes, {
        headers: { 'content-type': request.headers.get('content-type') ?? '' },
      }).formData();
    } catch {
      return error(400, 'invalid_form');
    }
    const raw = form.get('metadata');
    const bundle = form.get('bundle');
    if (typeof raw !== 'string' || (bundle !== null && typeof bundle === 'string'))
      return error(400, 'invalid_feedback');
    let metadata: unknown;
    try {
      metadata = JSON.parse(raw);
    } catch {
      return error(400, 'invalid_feedback');
    }
    if (!metadata || typeof metadata !== 'object') return error(400, 'invalid_feedback');
    const value = metadata as Record<string, unknown>;
    if (
      typeof value.description !== 'string' ||
      typeof value.contact !== 'string' ||
      typeof value.appVersion !== 'string' ||
      typeof value.os !== 'string' ||
      typeof value.hasBundle !== 'boolean'
    )
      return error(400, 'invalid_feedback');
    const description = value.description.trim();
    const contact = value.contact.trim();
    if (
      description.length > 2000 ||
      contact.length > 200 ||
      value.appVersion.length > 64 ||
      value.os.length > 64 ||
      (!description && !bundle) ||
      value.hasBundle !== (bundle !== null)
    )
      return error(400, 'invalid_feedback');
    if (bundle && bundle.size > MAX_BUNDLE_BYTES) return error(413, 'payload_too_large');
    const receivedAt = new Date().toISOString();
    let reportId = '';
    let bundleKey: string | null = null;
    let reportKey = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      reportId = makeReportId();
      const prefix = `feedback/${receivedAt.slice(0, 10)}/${reportId}`;
      reportKey = `${prefix}/report.json`;
      bundleKey = bundle ? `${prefix}/diagnostics.zip` : null;
      const reserved = await env.DIAGNOSTICS_BUCKET.put(
        reportKey,
        JSON.stringify({
          reportId,
          receivedAt,
          appVersion: value.appVersion,
          os: value.os,
          description,
          contact,
          bundleBytes: bundle?.size ?? 0,
          bundleKey,
        }),
        { onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: { contentType: 'application/json' } },
      );
      if (reserved) break;
      reportKey = '';
    }
    if (!reportKey) return error(503, 'feedback_unavailable');
    if (bundle && bundleKey) {
      try {
        await env.DIAGNOSTICS_BUCKET.put(bundleKey, await bundle.arrayBuffer());
      } catch (cause) {
        await env.DIAGNOSTICS_BUCKET.delete(reportKey);
        throw cause;
      }
    }
    ctx.waitUntil(
      notify(
        env,
        reportId,
        receivedAt.slice(0, 10),
        value.appVersion,
        value.os,
        bundle?.size ?? null,
      ),
    );
    return Response.json({ ok: true, reportId }, { status: 201 });
  },
} satisfies ExportedHandler<Env>;
