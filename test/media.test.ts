import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseMime, createMediaSigner, extensionFor } from '../src/media.ts';

test('mime helpers', () => {
  assert.equal(baseMime('audio/ogg; codecs=opus'), 'audio/ogg');
  assert.equal(extensionFor('audio/ogg; codecs=opus'), 'ogg');
  assert.equal(extensionFor('image/jpeg'), 'jpg');
  assert.equal(extensionFor('audio/mp4'), 'm4a');
  assert.equal(extensionFor('image/heic'), 'heic');
  assert.equal(extensionFor('weird'), 'bin');
});

test('signed links verify until they expire, and only for their message', () => {
  let now = Date.parse('2026-10-18T12:00:00Z');
  const signer = createMediaSigner('mcp-token', () => now);
  const { path, expiresAt } = signer.link('3EB0ABC', 60 * 60_000);
  assert.equal(expiresAt.toISOString(), '2026-10-18T13:00:00.000Z');
  const url = new URL(path, 'https://x');
  assert.equal(url.pathname, '/media/3EB0ABC');
  const exp = url.searchParams.get('exp')!;
  const sig = url.searchParams.get('sig')!;
  assert.ok(!sig.includes('mcp-token'));

  assert.equal(signer.verify('3EB0ABC', exp, sig), true);
  assert.equal(signer.verify('OTHER', exp, sig), false);
  assert.equal(signer.verify('3EB0ABC', String(Number(exp) + 3600), sig), false);
  assert.equal(signer.verify('3EB0ABC', exp, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')), false);
  assert.equal(signer.verify('3EB0ABC', undefined, sig), false);
  assert.equal(signer.verify('3EB0ABC', exp, ['a']), false);
  assert.equal(createMediaSigner('other-token', () => now).verify('3EB0ABC', exp, sig), false);

  now += 60 * 60_000 + 1000;
  assert.equal(signer.verify('3EB0ABC', exp, sig), false);
});
