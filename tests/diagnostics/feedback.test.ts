import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../../apps/diagnostics-worker/src/index.js';

test('feedback validates, limits by forwarded IP and stores the private record', async () => {
  const objects = new Map<string, unknown>();
  let key = '';
  const pending: Promise<unknown>[] = [];
  const env = {
    DIAGNOSTICS_BUCKET: {
      put: async (name: string, value: unknown) => {
        objects.set(name, value);
        return {};
      },
    },
    FEEDBACK_LIMITER: {
      limit: async (input: { key: string }) => {
        key = input.key;
        return { success: true };
      },
    },
    TELEGRAM_BOT_TOKEN: 'token',
    TELEGRAM_CHAT_ID: 'chat',
  };
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  try {
    const form = new FormData();
    form.set(
      'metadata',
      JSON.stringify({
        description: ' broken ',
        contact: ' me ',
        appVersion: '1',
        os: 'Windows',
        hasBundle: true,
      }),
    );
    form.set('bundle', new Blob(['zip']), 'diagnostics.zip');
    const response = await worker.fetch!(
      new Request('https://example.test/v1/diagnostics/feedback', {
        method: 'POST',
        headers: { 'cf-connecting-ip': '47.103.131.158', 'x-mizar-client-ip': '203.0.113.1' },
        body: form,
      }),
      env as never,
      { waitUntil: (value: Promise<unknown>) => pending.push(value) } as never,
    );
    assert.equal(response.status, 201);
    const result = (await response.json()) as { reportId: string };
    assert.match(result.reportId, /^MZ-[A-Z0-9]{6}$/);
    assert.equal(key, '203.0.113.1');
    assert.equal(objects.size, 2);
    const report = JSON.parse(
      String([...objects.entries()].find(([name]) => name.endsWith('report.json'))![1]),
    );
    assert.equal(report.description, 'broken');
    assert.equal(report.contact, 'me');
    await Promise.all(pending);
    const paused = await worker.fetch!(
      new Request('https://example.test/v1/diagnostics/feedback', { method: 'POST' }),
      { ...env, ACCEPTING: '0' } as never,
      {} as never,
    );
    assert.equal(paused.status, 503);
    const invalid = new FormData();
    invalid.set(
      'metadata',
      JSON.stringify({
        description: '',
        contact: '',
        appVersion: '1',
        os: 'Windows',
        hasBundle: false,
      }),
    );
    const rejected = await worker.fetch!(
      new Request('https://example.test/v1/diagnostics/feedback', {
        method: 'POST',
        body: invalid,
      }),
      env as never,
      {} as never,
    );
    assert.equal(rejected.status, 400);
  } finally {
    globalThis.fetch = original;
  }
});
function feedbackEnv() {
  const state = { key: '', objects: new Map<string, unknown>(), messages: [] as string[] };
  const env = {
    DIAGNOSTICS_BUCKET: {
      put: async (name: string, value: unknown) => {
        state.objects.set(name, value);
        return {};
      },
    },
    FEEDBACK_LIMITER: {
      limit: async (input: { key: string }) => {
        state.key = input.key;
        return { success: true };
      },
    },
    TELEGRAM_BOT_TOKEN: 'token',
    TELEGRAM_CHAT_ID: 'chat',
  };
  return { state, env };
}

function feedbackRequest(headers: Record<string, string>, bundleBytes: number) {
  const form = new FormData();
  form.set(
    'metadata',
    JSON.stringify({
      description: 'x',
      contact: '',
      appVersion: '1',
      os: 'Windows',
      hasBundle: true,
    }),
  );
  form.set('bundle', new Blob([new Uint8Array(bundleBytes)]), 'diagnostics.zip');
  return new Request('https://example.test/v1/diagnostics/feedback', {
    method: 'POST',
    headers,
    body: form,
  });
}

test('only the trusted domestic proxy may supply the rate-limit client address', async () => {
  const run = async (headers: Record<string, string>) => {
    const { state, env } = feedbackEnv();
    const pending: Promise<unknown>[] = [];
    const response = await worker.fetch!(
      feedbackRequest(headers, 3),
      env as never,
      { waitUntil: (value: Promise<unknown>) => pending.push(value) } as never,
    );
    await Promise.allSettled(pending);
    return { status: response.status, key: state.key };
  };
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('{}');
  try {
    assert.deepEqual(
      await run({ 'cf-connecting-ip': '198.51.100.7', 'x-mizar-client-ip': '203.0.113.9' }),
      { status: 201, key: '198.51.100.7' },
    );
    assert.deepEqual(await run({ 'x-mizar-client-ip': '203.0.113.9' }), {
      status: 201,
      key: 'unknown',
    });
    assert.deepEqual(
      await run({ 'cf-connecting-ip': '47.103.131.158', 'x-mizar-client-ip': '203.0.113.9' }),
      { status: 201, key: '203.0.113.9' },
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('a 10 MiB ZIP inside an 11 MiB multipart request is accepted; larger ZIPs are not', async () => {
  const { env } = feedbackEnv();
  const original = globalThis.fetch;
  let notification = '';
  globalThis.fetch = async (_input, init) => {
    notification = (JSON.parse(String(init?.body)) as { text: string }).text;
    return new Response('{}');
  };
  try {
    const limit = 10 * 1024 * 1024;
    const pending: Promise<unknown>[] = [];
    const context = { waitUntil: (value: Promise<unknown>) => pending.push(value) } as never;
    const accepted = await worker.fetch!(feedbackRequest({}, limit), env as never, context);
    assert.equal(accepted.status, 201);
    await Promise.all(pending);
    assert.match(
      notification,
      /日期：\d{4}-\d{2}-\d{2}\n路径：feedback\/\d{4}-\d{2}-\d{2}\/MZ-[A-Z0-9]{6}\//,
    );
    const rejected = await worker.fetch!(feedbackRequest({}, limit + 1), env as never, context);
    assert.equal(rejected.status, 413);
  } finally {
    globalThis.fetch = original;
  }
});
