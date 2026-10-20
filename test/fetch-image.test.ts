import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkImage, decodeBase64Image, fetchImage, isPrivateAddress, sniffImage, MAX_IMAGE_BYTES } from '../src/fetch-image.ts';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]);

test('sniffs JPEG, PNG, and WebP and rejects anything else', () => {
  assert.equal(sniffImage(JPEG), 'image/jpeg');
  assert.equal(sniffImage(PNG), 'image/png');
  assert.equal(sniffImage(WEBP), 'image/webp');
  assert.equal(sniffImage(Buffer.from('GIF89a....')), null);
  assert.throws(() => checkImage(Buffer.alloc(0)), /empty/);
  assert.throws(() => checkImage(Buffer.from('<html>')), /Not a JPEG/);
  assert.throws(() => checkImage(Buffer.concat([JPEG, Buffer.alloc(MAX_IMAGE_BYTES)])), /too large/);
  assert.equal(decodeBase64Image(`data:image/jpeg;base64,${JPEG.toString('base64')}`).equals(JPEG), true);
  assert.equal(decodeBase64Image(` ${PNG.toString('base64')}\n`).equals(PNG), true);
  assert.throws(() => decodeBase64Image('not base64!'), /not valid base64/);
});

test('private addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.169.254',
    '100.95.215.69', '0.0.0.0', '::1', '::', 'fd7a:115c:a1e0::1', 'fe80::1', '::ffff:192.168.1.1', '224.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '151.101.1.69', '2606:4700::6810:85e5', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

function fakeWeb(routes: Record<string, () => Response>) {
  const hits: string[] = [];
  const fetch = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    hits.push(url);
    assert.equal(init?.redirect, 'manual');
    const route = routes[url];
    return route ? route() : new Response('nope', { status: 404 });
  }) as typeof globalThis.fetch;
  const dns: Record<string, string> = { 'img.example': '93.184.216.34', 'cdn.example': '151.101.1.69', 'home.example': '192.168.1.5' };
  const lookup = async (host: string) => (dns[host] ? [{ address: dns[host] }] : []);
  return { deps: { fetch, lookup }, hits };
}

test('downloads a public image, following safe redirects', async () => {
  const { deps, hits } = fakeWeb({
    'https://img.example/a': () => new Response(null, { status: 302, headers: { location: 'https://cdn.example/a.png' } }),
    'https://cdn.example/a.png': () => new Response(PNG, { headers: { 'content-type': 'application/octet-stream' } }),
  });
  const { data, mimeType } = await fetchImage('https://img.example/a', deps);
  assert.equal(mimeType, 'image/png');
  assert.equal(data.equals(PNG), true);
  assert.deepEqual(hits, ['https://img.example/a', 'https://cdn.example/a.png']);
});

test('refuses private hosts, private redirects, bad schemes, non-images, and oversized files', async () => {
  const { deps, hits } = fakeWeb({
    'https://img.example/to-home': () => new Response(null, { status: 301, headers: { location: 'http://home.example/admin' } }),
    'https://img.example/html': () => new Response('<html>'),
    'https://img.example/big': () => new Response(JPEG, { headers: { 'content-length': String(MAX_IMAGE_BYTES + 1) } }),
    'https://img.example/stream': () => new Response(new ReadableStream({
      start(c) { c.enqueue(JPEG); for (let i = 0; i < 17; i++) c.enqueue(new Uint8Array(1024 * 1024)); c.close(); },
    })),
    'https://img.example/loop': () => new Response(null, { status: 302, headers: { location: '/loop' } }),
    'https://img.example/gone': () => new Response('x', { status: 410 }),
  });
  const cases: [string, RegExp][] = [
    ['http://home.example/x.png', /not a public address/],
    ['http://127.0.0.1:8787/media/X', /not a public address/],
    ['http://[::1]/x', /not a public address/],
    ['https://img.example/to-home', /home.example is not a public address/],
    ['file:///etc/passwd', /Only http and https/],
    ['not a url', /Invalid URL/],
    ['https://nowhere.example/x', /Could not resolve/],
    ['https://img.example/html', /Not a JPEG/],
    ['https://img.example/big', /too large/],
    ['https://img.example/stream', /too large/],
    ['https://img.example/loop', /Too many redirects/],
    ['https://img.example/gone', /HTTP 410/],
  ];
  for (const [url, error] of cases) await assert.rejects(fetchImage(url, deps), error, url);
  assert.equal(hits.some((h) => h.includes('home.example') || h.includes('127.0.0.1')), false);
});
