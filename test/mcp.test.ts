import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp, type AppCore } from '../src/mcp.ts';
import { createMediaSigner } from '../src/media.ts';
import type { MessageRow } from '../src/db.ts';
import { memLog } from './helpers.ts';

const row = (over: Partial<MessageRow>): MessageRow => ({
  id: 1, wa_id: 'I1', direction: 'in', kind: 'image', text: 'my lunch', reacted_to: null, file_path: '/x.jpg',
  mime_type: 'image/jpeg', duration_s: null, chat_jid: null, quoted_id: null, created_at: '2026-10-17T14:16:05-03:00',
  notion_page_id: null, ...over,
});

const media: Record<string, { row: MessageRow; data: Buffer }> = {
  I1: { row: row({}), data: Buffer.from('jpeg-bytes') },
  V1: { row: row({ wa_id: 'V1', kind: 'audio', text: null, mime_type: 'audio/ogg', duration_s: 42 }), data: Buffer.from('ogg-bytes') },
};

function fakeCore(over: Partial<AppCore> = {}) {
  const calls: unknown[][] = [];
  const core: AppCore = {
    sendMessage: async (t) => (calls.push(['send', t]), 'WA123'),
    sendImage: async (img) => (calls.push(['image', img.mimeType, img.data.length, img.caption]), 'IMG1'),
    sendReaction: async (id, emoji) => (calls.push(['react', id, emoji]), 'REACT1'),
    getMedia: async (id) => {
      if (!media[id]) throw new Error(`No image or audio message with ID ${id}`);
      return media[id];
    },
    ...over,
  };
  return { core, calls };
}

const signer = createMediaSigner('secret');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
const fetched: string[] = [];
const fakeFetchImage = async (url: string) => {
  fetched.push(url);
  if (url.includes('fail')) throw new Error('example.com is not a public address');
  return { data: PNG, mimeType: 'image/png' };
};

async function start(core: AppCore) {
  const app = createApp({ token: 'secret', core, signer, fetchImage: fakeFetchImage, log: memLog().log });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, url: new URL(`${base}/mcp`), close: () => server.close() };
}

async function connect(url: URL, token?: string) {
  const client = new Client({ name: 'test', version: '1' });
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}

test('lists the tools with their schemas', async () => {
  const s = await start(fakeCore().core);
  const client = await connect(s.url, 'secret');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['send_message', 'send_image', 'send_reaction', 'get_media']);
  assert.deepEqual(Object.keys(tools[1].inputSchema.properties!), ['image_base64', 'url', 'caption']);
  assert.equal(tools[1].inputSchema.required, undefined);
  const reaction = tools.find((t) => t.name === 'send_reaction')!;
  assert.deepEqual(Object.keys(reaction.inputSchema.properties!), ['message_id', 'emoji']);
  assert.deepEqual(reaction.inputSchema.required, ['message_id', 'emoji']);
  assert.deepEqual(Object.keys(tools[0].outputSchema!.properties!), ['message_id']);
  await client.close();
  s.close();
});

test('send_message returns the message_id as text and structured content', async () => {
  const { core, calls } = fakeCore();
  const s = await start(core);
  const client = await connect(s.url, 'secret');
  const result = await client.callTool({ name: 'send_message', arguments: { text: 'hola' } });
  assert.deepEqual(result.content, [{ type: 'text', text: 'Sent (message_id WA123)' }]);
  assert.deepEqual(result.structuredContent, { message_id: 'WA123' });
  assert.deepEqual(calls, [['send', 'hola']]);
  await client.close();
  s.close();
});

test('send_reaction reacts, removes, and reports errors', async () => {
  const { core, calls } = fakeCore();
  const s = await start(core);
  const client = await connect(s.url, 'secret');
  const added = await client.callTool({ name: 'send_reaction', arguments: { message_id: 'A1', emoji: '❤️' } });
  assert.deepEqual(added.content, [{ type: 'text', text: 'Reacted ❤️ to A1' }]);
  assert.deepEqual(added.structuredContent, { message_id: 'REACT1' });
  const removed = await client.callTool({ name: 'send_reaction', arguments: { message_id: 'A1', emoji: '' } });
  assert.deepEqual(removed.content, [{ type: 'text', text: 'Removed the reaction on A1' }]);
  assert.deepEqual(calls, [['react', 'A1', '❤️'], ['react', 'A1', '']]);
  await client.close();

  const failing = await start(fakeCore({ sendReaction: async () => { throw new Error('Unknown message_id NOPE'); } }).core);
  const c2 = await connect(failing.url, 'secret');
  const err = await c2.callTool({ name: 'send_reaction', arguments: { message_id: 'NOPE', emoji: '❤️' } });
  assert.equal(err.isError, true);
  assert.deepEqual(err.content, [{ type: 'text', text: 'Failed to react: Unknown message_id NOPE' }]);
  await c2.close();
  failing.close();
  s.close();
});

test('get_media returns images as image content and audio as audio content', async () => {
  const s = await start(fakeCore().core);
  const client = await connect(s.url, 'secret');
  const img = await client.callTool({ name: 'get_media', arguments: { message_id: 'I1' } });
  assert.deepEqual(img.content, [
    { type: 'image', data: Buffer.from('jpeg-bytes').toString('base64'), mimeType: 'image/jpeg' },
    { type: 'text', text: '[image] my lunch (image/jpeg, 10 bytes, received 2026-10-17T14:16:05-03:00)' },
  ]);
  const voice = await client.callTool({ name: 'get_media', arguments: { message_id: 'V1' } });
  assert.deepEqual((voice.content as any[])[0], { type: 'audio', data: Buffer.from('ogg-bytes').toString('base64'), mimeType: 'audio/ogg' });
  assert.equal((voice.content as any[])[1].text.startsWith('[audio 0:42]'), true);
  const missing = await client.callTool({ name: 'get_media', arguments: { message_id: 'A1' } });
  assert.equal(missing.isError, true);
  await client.close();
  s.close();
});

test('MCP requests without the right token are rejected', async () => {
  const s = await start(fakeCore().core);
  await assert.rejects(connect(s.url), /401|Unauthorized/);
  await assert.rejects(connect(s.url, 'wrong'), /401|Unauthorized/);
  const res = await fetch(s.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  s.close();
});

test('/media serves files with a valid signed link or the bearer token, and nothing else', async () => {
  const s = await start(fakeCore().core);
  const { path } = signer.link('I1', 60_000);

  const ok = await fetch(s.base + path);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/jpeg');
  assert.equal(ok.headers.get('cache-control'), 'private, no-store');
  assert.equal(await ok.text(), 'jpeg-bytes');

  const bearer = await fetch(`${s.base}/media/V1`, { headers: { Authorization: 'Bearer secret' } });
  assert.equal(bearer.status, 200);
  assert.equal(bearer.headers.get('content-type'), 'audio/ogg');

  assert.equal((await fetch(`${s.base}/media/I1`)).status, 403);
  assert.equal((await fetch(`${s.base}/media/V1${path.slice(path.indexOf('?'))}`)).status, 403); // link for another message
  assert.equal((await fetch(s.base + signer.link('I1', -60_000).path)).status, 403); // expired
  assert.equal((await fetch(s.base + createMediaSigner('other').link('I1', 60_000).path)).status, 403);
  assert.equal((await fetch(`${s.base}/media/I1`, { headers: { Authorization: 'Bearer wrong' } })).status, 403);
  assert.equal((await fetch(s.base + signer.link('NOPE', 60_000).path)).status, 404);
  s.close();
});

test('send_image sends base64 or URL images with a caption, and explains bad input', async () => {
  const { core, calls } = fakeCore();
  const s = await start(core);
  const client = await connect(s.url, 'secret');
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'send_image', arguments: args });

  const b64 = await call({ image_base64: PNG.toString('base64'), caption: 'hola' });
  assert.deepEqual(b64.content, [{ type: 'text', text: 'Sent image (message_id IMG1)' }]);
  assert.deepEqual(b64.structuredContent, { message_id: 'IMG1' });
  await call({ image_base64: `data:image/png;base64,${PNG.toString('base64')}` });
  await call({ url: 'https://example.com/cat.png', caption: 'gato' });
  assert.deepEqual(calls, [['image', 'image/png', 12, 'hola'], ['image', 'image/png', 12, undefined], ['image', 'image/png', 12, 'gato']]);
  assert.deepEqual(fetched, ['https://example.com/cat.png']);

  const errors = await Promise.all([
    call({}),
    call({ image_base64: PNG.toString('base64'), url: 'https://example.com/x.png' }),
    call({ image_base64: Buffer.from('not an image').toString('base64') }),
    call({ image_base64: '***' }),
    call({ url: 'https://fail.example/x.png' }),
  ]);
  assert.deepEqual(errors.map((e) => [e.isError, (e.content as any[])[0].text]), [
    [true, 'Failed to send the image: give exactly one of image_base64 or url'],
    [true, 'Failed to send the image: give exactly one of image_base64 or url'],
    [true, 'Failed to send the image: Not a JPEG, PNG, or WebP image'],
    [true, 'Failed to send the image: image_base64 is not valid base64'],
    [true, 'Failed to send the image: example.com is not a public address'],
  ]);
  assert.equal(calls.length, 3);
  await client.close();
  s.close();
});

test('send_image accepts a large base64 image through the HTTP endpoint', async () => {
  const { core, calls } = fakeCore();
  const s = await start(core);
  const client = await connect(s.url, 'secret');
  const big = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]);
  const result = await client.callTool({ name: 'send_image', arguments: { image_base64: big.toString('base64') } });
  assert.equal(result.isError, undefined);
  assert.equal(calls[0][2], big.length);
  await client.close();
  s.close();
});
