import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createWebhook } from '../src/webhook.ts';
import type { WebhookPayload } from '../src/core.ts';
import { memLog } from './helpers.ts';

function server(handler: http.RequestListener) {
  const s = http.createServer(handler);
  return new Promise<{ url: string; close: () => void }>((resolve) =>
    s.listen(0, () => resolve({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/hook`, close: () => { s.closeAllConnections(); s.close(); } })),
  );
}
const payload: WebhookPayload = { id: 'A1', type: 'text', text: 'hola', received_at: '2026-10-17T14:16:05-03:00', quoted: null, media: null, reaction: null };

test('posts the payload with the sender key', async () => {
  let got: { auth?: string; body?: string; calls: number } = { calls: 0 };
  const s = await server((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c)).on('end', () => {
      got = { auth: req.headers.authorization, body, calls: got.calls + 1 };
      res.end('{"success":true}');
    });
  });
  const { log, lines } = memLog();
  await createWebhook(s.url, 'crsr_key', log)(payload);
  s.close();
  assert.equal(got.auth, 'Bearer crsr_key');
  assert.deepEqual(JSON.parse(got.body!), payload);
  assert.equal(lines.find((l) => l.level === 'info')?.msg, 'webhook delivered');
});

test('non-2xx is logged once with no retry', async () => {
  let calls = 0;
  const s = await server((_req, res) => {
    calls++;
    res.statusCode = 401;
    res.end('{"code":"error","message":"Invalid API key"}');
  });
  const { log, lines } = memLog();
  await createWebhook(s.url, 'bad', log)(payload);
  s.close();
  assert.equal(calls, 1);
  assert.equal(lines.find((l) => l.level === 'error')?.msg, 'webhook rejected');
});

test('timeout and unreachable host are logged, not thrown', async () => {
  const s = await server(() => {}); // never responds
  const { log, lines } = memLog();
  await createWebhook(s.url, 'k', log, 200)(payload);
  s.close();
  await createWebhook('http://127.0.0.1:1/hook', 'k', log)(payload);
  assert.deepEqual(lines.filter((l) => l.level === 'error').map((l) => l.msg), ['webhook failed', 'webhook failed']);
});
