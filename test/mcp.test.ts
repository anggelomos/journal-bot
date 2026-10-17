import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/mcp.ts';
import { memLog } from './helpers.ts';

async function start(sendMessage: (t: string) => Promise<string>) {
  const app = createApp({ token: 'secret', sendMessage, log: memLog().log });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  return { url, close: () => server.close() };
}

async function connect(url: URL, token?: string) {
  const client = new Client({ name: 'test', version: '1' });
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}

test('send_message works with the bearer token', async () => {
  const sent: string[] = [];
  const s = await start(async (t) => (sent.push(t), 'WA123'));
  const client = await connect(s.url, 'secret');
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name), ['send_message']);
  const result = await client.callTool({ name: 'send_message', arguments: { text: 'hola' } });
  assert.deepEqual(result.content, [{ type: 'text', text: 'Sent (WhatsApp message ID WA123)' }]);
  assert.deepEqual(sent, ['hola']);
  await client.close();
  s.close();
});

test('send failures come back as a tool error', async () => {
  const s = await start(async () => { throw new Error('WhatsApp is not connected'); });
  const client = await connect(s.url, 'secret');
  const result = await client.callTool({ name: 'send_message', arguments: { text: 'hola' } });
  assert.equal(result.isError, true);
  await client.close();
  s.close();
});

test('requests without the right token are rejected', async () => {
  const s = await start(async () => 'x');
  await assert.rejects(connect(s.url), /401|Unauthorized/);
  await assert.rejects(connect(s.url, 'wrong'), /401|Unauthorized/);
  const res = await fetch(s.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  s.close();
});
