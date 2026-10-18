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

const BOT = '59800000002';
const opts = { download: noDownload, isBot: (jid: string) => jid.startsWith(BOT) || jid.startsWith('999') };

test('parseMessage handles text, extended text, and ephemeral wrappers', () => {
  const at = new Date(1792256165 * 1000);
  const base = { id: 'X1', at, chatJid: `${ME}@s.whatsapp.net`, quoted: null };
  const m = (message: WAMessage['message']) => parseMessage(msg({ remoteJid: `${ME}@s.whatsapp.net` }, message), opts);
  assert.deepEqual(m({ conversation: 'hola' }), { ...base, kind: 'text', text: 'hola' });
  assert.deepEqual(m({ extendedTextMessage: { text: 'link https://x.y' } }), { ...base, kind: 'text', text: 'link https://x.y' });
  assert.deepEqual(m({ ephemeralMessage: { message: { conversation: 'efímero' } } }), { ...base, kind: 'text', text: 'efímero' });
});

test('parseMessage handles images with captions and audio with duration', () => {
  const img = parseMessage(msg({ remoteJid: '111@lid' }, {
    imageMessage: { caption: 'mi almuerzo', mimetype: 'image/jpeg', width: 1280, height: 960 },
  }), opts);
  assert.equal(img?.kind, 'image');
  assert.deepEqual(img?.kind === 'image' && [img.caption, img.mimeType, img.width, img.height, img.chatJid, img.download],
    ['mi almuerzo', 'image/jpeg', 1280, 960, '111@lid', noDownload]);

  const bare = parseMessage(msg({}, { viewOnceMessage: { message: { imageMessage: { mimetype: 'image/png' } } } }), opts);
  assert.deepEqual(bare?.kind === 'image' && [bare.caption, bare.mimeType], ['', 'image/png']);

  const voice = parseMessage(msg({}, { audioMessage: { ptt: true, seconds: 42, mimetype: 'audio/ogg; codecs=opus' } }), opts);
  assert.deepEqual(voice?.kind === 'audio' && [voice.mimeType, voice.seconds, voice.ptt], ['audio/ogg; codecs=opus', 42, true]);
  const file = parseMessage(msg({}, { audioMessage: { mimetype: 'audio/mpeg' } }), opts);
  assert.deepEqual(file?.kind === 'audio' && [file.mimeType, file.seconds, file.ptt], ['audio/mpeg', null, false]);
});

test('parseMessage reads quoted replies, including who wrote the quoted message', () => {
  const reply = (message: WAMessage['message']) => parseMessage(msg({}, message), opts)!;
  const toBot = reply({ extendedTextMessage: { text: 'sí', contextInfo: {
    stanzaId: 'Q1', participant: `${BOT}@s.whatsapp.net`, quotedMessage: { conversation: '¿dormiste bien?' } } } });
  assert.deepEqual(toBot.kind !== 'reaction' && toBot.quoted, { id: 'Q1', text: '¿dormiste bien?', fromBot: true });

  const toMyImage = reply({ audioMessage: { ptt: true, contextInfo: {
    stanzaId: 'Q2', participant: `${ME}@s.whatsapp.net`, quotedMessage: { imageMessage: { caption: 'esto' } } } } });
  assert.deepEqual(toMyImage.kind !== 'reaction' && toMyImage.quoted, { id: 'Q2', text: '[image] esto', fromBot: false });

  const imageReply = reply({ imageMessage: { caption: 'mirá', contextInfo: { stanzaId: 'Q3', participant: '999@lid', quotedMessage: { audioMessage: {} } } } });
  assert.deepEqual(imageReply.kind !== 'reaction' && imageReply.quoted, { id: 'Q3', text: '[audio]', fromBot: true });

  const noParticipant = reply({ extendedTextMessage: { text: 'x', contextInfo: { stanzaId: 'Q4' } } });
  assert.deepEqual(noParticipant.kind !== 'reaction' && noParticipant.quoted, { id: 'Q4', text: null, fromBot: undefined });

  // A link preview or mention has contextInfo without a quote
  const notQuote = reply({ extendedTextMessage: { text: 'x', contextInfo: { mentionedJid: [] } } });
  assert.equal(notQuote.kind !== 'reaction' && notQuote.quoted, null);
});

test('parseMessage handles reactions and ignores unsupported types', () => {
  const at = new Date(1792256165 * 1000);
  assert.deepEqual(parseMessage(msg({ remoteJid: '111@lid' }, { reactionMessage: { key: { id: 'OUT1' }, text: '👍' } }), opts), {
    id: 'X1', at, chatJid: '111@lid', kind: 'reaction', emoji: '👍', reactedTo: 'OUT1',
  });
  assert.equal(parseMessage(msg({}, { stickerMessage: {} }), opts), null);
  assert.equal(parseMessage(msg({}, { videoMessage: {} }), opts), null);
  assert.equal(parseMessage(msg({}, null), opts), null);
});
