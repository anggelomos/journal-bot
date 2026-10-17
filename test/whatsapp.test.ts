import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WAMessage } from 'baileys';
import { createAllowlist, parseMessage } from '../src/whatsapp.ts';

const ME = '59800000001';
const msg = (key: Partial<WAMessage['key']>, message: WAMessage['message'] = { conversation: 'hola' }): WAMessage =>
  ({ key: { id: 'X1', fromMe: false, ...key }, message, messageTimestamp: 1792256165 }) as WAMessage;
const noDownload = async () => Buffer.alloc(0);

test('allowlist accepts my number in both formats and rejects the rest', async () => {
  const lidMap: Record<string, string> = { '111@lid': `${ME}@s.whatsapp.net`, '222@lid': '59899999999@s.whatsapp.net' };
  const allow = createAllowlist(ME, async (lid) => lidMap[lid]);

  assert.equal(await allow.isMyChat(msg({ remoteJid: `${ME}@s.whatsapp.net` })), true);
  assert.equal(await allow.isMyChat(msg({ remoteJid: `${ME}:3@s.whatsapp.net` })), true);
  assert.equal(await allow.isMyChat(msg({ remoteJid: '333@lid', remoteJidAlt: `${ME}@s.whatsapp.net` })), true);
  assert.equal(await allow.isMyChat(msg({ remoteJid: '111@lid' })), true);
  // learned from the alt above, without a lookup
  assert.equal(await createAllowlistLearned(), true);

  assert.equal(await allow.isMyChat(msg({ remoteJid: '222@lid' })), false);
  assert.equal(await allow.isMyChat(msg({ remoteJid: '59899999999@s.whatsapp.net' })), false);
  assert.equal(await allow.isMyChat(msg({ remoteJid: `${ME}@s.whatsapp.net`, fromMe: true })), false);
  assert.equal(await allow.isMyChat(msg({ remoteJid: '1203630@g.us', participant: `${ME}@s.whatsapp.net` })), false);
  assert.equal(await allow.isMyChat(msg({ remoteJid: 'status@broadcast', participant: `${ME}@s.whatsapp.net` })), false);

  async function createAllowlistLearned() {
    const a = createAllowlist(ME, async () => null);
    await a.isMyChat(msg({ remoteJid: '444@lid', remoteJidAlt: `${ME}@s.whatsapp.net` }));
    return a.isMyChat(msg({ remoteJid: '444@lid' }));
  }
});

test('parseMessage handles text, extended text, reactions, voice, and ignores the rest', () => {
  const at = new Date(1792256165 * 1000);
  assert.deepEqual(parseMessage(msg({}), noDownload), { kind: 'text', id: 'X1', at, text: 'hola' });
  assert.deepEqual(parseMessage(msg({}, { extendedTextMessage: { text: 'link https://x.y' } }), noDownload), {
    kind: 'text', id: 'X1', at, text: 'link https://x.y',
  });
  assert.deepEqual(
    parseMessage(msg({}, { ephemeralMessage: { message: { conversation: 'efímero' } } }), noDownload),
    { kind: 'text', id: 'X1', at, text: 'efímero' },
  );
  assert.deepEqual(parseMessage(msg({}, { reactionMessage: { key: { id: 'OUT1' }, text: '👍' } }), noDownload), {
    kind: 'reaction', id: 'X1', at, emoji: '👍', reactedTo: 'OUT1',
  });
  assert.equal(parseMessage(msg({}, { audioMessage: { ptt: true } }), noDownload)?.kind, 'voice');
  assert.equal(parseMessage(msg({}, { imageMessage: {} }), noDownload), null);
  assert.equal(parseMessage(msg({}, null), noDownload), null);
});
