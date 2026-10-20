import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCore, type CoreDeps, type WebhookPayload } from '../src/core.ts';
import { testDb, tmpDir, memLog } from './helpers.ts';

process.env.TZ = 'America/Montevideo';
const at = new Date('2026-10-17T17:16:05Z');
const AT = '2026-10-17T14:16:05-03:00';
const tick = () => new Promise((r) => setImmediate(r));

function setup(overrides: Partial<CoreDeps> = {}) {
  const db = testDb();
  const dir = tmpDir();
  const notified: WebhookPayload[] = [];
  const uploaded: number[] = [];
  const sentImages: { data: Buffer; mimeType: string; caption: string }[] = [];
  const reactions: { target: { id: string; chatJid: string | null; fromMe: boolean }; emoji: string }[] = [];
  const { log, lines } = memLog();
  const core = createCore({
    db,
    voiceNotesDir: path.join(dir, 'voice-notes'),
    mediaDir: path.join(dir, 'media'),
    sendText: async () => 'OUT1',
    sendImage: async (img) => (sentImages.push(img), `IMG-OUT${sentImages.length}`),
    sendReaction: async (target, emoji) => (reactions.push({ target, emoji }), `REACT${reactions.length}`),
    notify: async (p) => void notified.push(p),
    upload: async (rowId) => void uploaded.push(rowId),
    mediaLink: (waId) => ({ url: `https://journal-bot.example/media/${waId}?sig=x`, expiresAt: new Date('2026-10-17T18:16:05Z') }),
    log,
    ...overrides,
  });
  return { db, core, notified, uploaded, reactions, sentImages, dir, lines };
}

const image = (id: string, extra: object = {}) => ({
  kind: 'image' as const, id, at, chatJid: '111@lid', caption: 'my lunch', mimeType: 'image/jpeg',
  width: 800, height: 600, download: async () => Buffer.from('jpeg-bytes'), ...extra,
});
const audio = (id: string, extra: object = {}) => ({
  kind: 'audio' as const, id, at, chatJid: '111@lid', mimeType: 'audio/ogg; codecs=opus', seconds: 42, ptt: true,
  download: async () => Buffer.from('ogg-bytes'), ...extra,
});

test('text is stored and sent to the webhook once', async () => {
  const { db, core, notified } = setup();
  await core.handleIncoming({ kind: 'text', id: 'A1', at, chatJid: '111@lid', text: 'hola' });
  await core.handleIncoming({ kind: 'text', id: 'A1', at, text: 'hola' });
  await tick();
  const rows = db.all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].direction, 'in');
  assert.equal(rows[0].chat_jid, '111@lid');
  assert.equal(rows[0].created_at, AT);
  assert.deepEqual(notified, [{ id: 'A1', type: 'text', text: 'hola', received_at: AT, quoted: null, media: null, reaction: null }]);
});

test('image is saved to data/media, and the webhook gets the caption and a signed link', async () => {
  const { db, core, notified, uploaded, dir } = setup();
  await core.handleIncoming(image('I1'));
  await tick();
  const [row] = db.all();
  assert.equal(row.kind, 'image');
  assert.equal(row.text, 'my lunch');
  assert.equal(row.mime_type, 'image/jpeg');
  assert.equal(row.file_path, path.join(dir, 'media', 'whatsapp_2026-10-17T14-16-05-0300.jpg'));
  assert.equal(fs.readFileSync(row.file_path!, 'utf8'), 'jpeg-bytes');
  assert.deepEqual(notified, [{
    id: 'I1', type: 'image', text: 'my lunch', received_at: AT, quoted: null, reaction: null,
    media: {
      url: 'https://journal-bot.example/media/I1?sig=x', expires_at: '2026-10-17T15:16:05-03:00',
      mime_type: 'image/jpeg', size_bytes: 10, width: 800, height: 600,
    },
  }]);
  assert.deepEqual(uploaded, [row.id]);
});

test('audio is kept as the original file (no transcription) and passed to the webhook', async () => {
  const { db, core, notified, uploaded, dir } = setup();
  await core.handleIncoming(audio('V1'));
  await core.handleIncoming(audio('V2', { download: async () => Buffer.from('ogg2') }));
  await tick();
  const rows = db.all();
  assert.equal(rows[0].file_path, path.join(dir, 'voice-notes', 'whatsapp_2026-10-17T14-16-05-0300.ogg'));
  assert.equal(rows[1].file_path, path.join(dir, 'voice-notes', 'whatsapp_2026-10-17T14-16-05-0300-2.ogg'));
  assert.equal(fs.readFileSync(rows[1].file_path!, 'utf8'), 'ogg2');
  assert.equal(rows[0].mime_type, 'audio/ogg');
  assert.equal(rows[0].duration_s, 42);
  assert.equal(rows[0].text, null);
  assert.deepEqual(notified[0], {
    id: 'V1', type: 'audio', text: '', received_at: AT, quoted: null, reaction: null,
    media: {
      url: 'https://journal-bot.example/media/V1?sig=x', expires_at: '2026-10-17T15:16:05-03:00',
      mime_type: 'audio/ogg', size_bytes: 9, duration_s: 42,
    },
  });
  assert.deepEqual(uploaded, rows.map((r) => r.id));
});

test('without a public URL the media link is null but the rest is sent', async () => {
  const { core, notified } = setup({ mediaLink: () => null });
  await core.handleIncoming(image('I1'));
  await tick();
  assert.equal(notified[0].media!.url, null);
  assert.equal(notified[0].media!.expires_at, null);
  assert.equal(notified[0].media!.size_bytes, 10);
});

test('media whose download fails is still stored and sent, with media null', async () => {
  const { db, core, notified } = setup();
  await core.handleIncoming(image('I1', { download: async () => { throw new Error('boom'); } }));
  await tick();
  assert.equal(db.all()[0].file_path, null);
  assert.equal(notified[0].media, null);
  assert.equal(notified[0].text, 'my lunch');
});

test('quoted replies carry the quoted text and who sent it, from the journal when possible', async () => {
  const { core, notified } = setup();
  const julz = await core.sendMessage('¿qué almorzaste?');
  await core.handleIncoming(image('I1'));
  // Reply to the bot's message: found in the journal
  await core.handleIncoming({ kind: 'text', id: 'A1', at, text: 'pasta', quoted: { id: julz, text: 'stale', fromBot: false } });
  // Reply to my own image
  await core.handleIncoming(audio('V1', { quoted: { id: 'I1' } }));
  // Reply to something older than the bot: falls back to what WhatsApp included
  await core.handleIncoming({ kind: 'text', id: 'A2', at, text: 'eso', quoted: { id: 'OLD', text: 'antes', fromBot: true } });
  await core.handleIncoming({ kind: 'text', id: 'A3', at, text: '?', quoted: { id: 'OLD2' } });
  await tick();
  const q = Object.fromEntries(notified.map((p) => [p.id, p.quoted]));
  assert.deepEqual(q.A1, { id: julz, from: 'bot', text: '¿qué almorzaste?' });
  assert.deepEqual(q.V1, { id: 'I1', from: 'user', text: '[image] my lunch' });
  assert.deepEqual(q.A2, { id: 'OLD', from: 'bot', text: 'antes' });
  assert.deepEqual(q.A3, { id: 'OLD2', from: null, text: null });
});

test('reactions are stored, linked, and forwarded with the target text; removals are not forwarded', async () => {
  const { db, core, notified, uploaded } = setup();
  const julz = await core.sendMessage('¿cómo va tu día?');
  await core.handleIncoming(audio('V1'));
  await core.handleIncoming({ kind: 'reaction', id: 'R1', at, emoji: '❤️', reactedTo: julz });
  await core.handleIncoming({ kind: 'reaction', id: 'R2', at, emoji: '👍', reactedTo: 'V1' });
  await core.handleIncoming({ kind: 'reaction', id: 'R3', at, emoji: '', reactedTo: julz });
  await core.handleIncoming({ kind: 'reaction', id: 'R4', at, emoji: '😂', reactedTo: 'UNKNOWN' });
  await tick();
  const reactions = notified.filter((p) => p.type === 'reaction');
  assert.deepEqual(reactions.map((p) => [p.id, p.text, p.reaction]), [
    ['R1', '❤️', { emoji: '❤️', target: { id: julz, from: 'bot', text: '¿cómo va tu día?' } }],
    ['R2', '👍', { emoji: '👍', target: { id: 'V1', from: 'user', text: '[audio 0:42]' } }],
    ['R4', '😂', { emoji: '😂', target: { id: 'UNKNOWN', from: null, text: null } }],
  ]);
  assert.equal(db.all().filter((r) => r.kind === 'reaction').length, 4);
  // Reactions never go to Notion
  assert.equal(uploaded.length, 2);
});

test('sendMessage logs outgoing text with its WhatsApp ID', async () => {
  const { db, core, notified } = setup();
  assert.equal(await core.sendMessage('¿cómo va tu día?'), 'OUT1');
  const [row] = db.all();
  assert.equal(row.direction, 'out');
  assert.equal(row.wa_id, 'OUT1');
  assert.equal(notified.length, 0);
});

test('failed send is not kept in the journal', async () => {
  const { db, core } = setup({ sendText: async () => { throw new Error('WhatsApp is not connected'); } });
  await assert.rejects(core.sendMessage('hi'), /not connected/);
  assert.equal(db.all().length, 0);
});

test('sendReaction reacts in the chat the message came from and logs it', async () => {
  const { db, core, reactions, uploaded } = setup();
  await core.handleIncoming({ kind: 'text', id: 'A1', at, chatJid: '111@lid', text: 'hola' });
  const julz = await core.sendMessage('hola!');
  assert.equal(await core.sendReaction('A1', '❤️'), 'REACT1');
  assert.equal(await core.sendReaction(julz, ''), 'REACT2');
  assert.deepEqual(reactions, [
    { target: { id: 'A1', chatJid: '111@lid', fromMe: false }, emoji: '❤️' },
    { target: { id: julz, chatJid: null, fromMe: true }, emoji: '' },
  ]);
  const row = db.byWaId('REACT1')!;
  assert.deepEqual([row.direction, row.kind, row.text, row.reacted_to], ['out', 'reaction', '❤️', 'A1']);
  await tick();
  assert.equal(uploaded.length, 2); // the two texts, not the reactions
});

test('sendReaction rejects unknown targets and reactions, and drops the row if sending fails', async () => {
  const { db, core } = setup({ sendReaction: async () => { throw new Error('WhatsApp is not connected'); } });
  await assert.rejects(core.sendReaction('NOPE', '❤️'), /Unknown message_id/);
  await core.handleIncoming({ kind: 'reaction', id: 'R1', at, emoji: '👍', reactedTo: 'X' });
  await assert.rejects(core.sendReaction('R1', '❤️'), /Unknown message_id/);
  await core.handleIncoming({ kind: 'text', id: 'A1', at, text: 'hola' });
  await assert.rejects(core.sendReaction('A1', '❤️'), /not connected/);
  assert.equal(db.all().filter((r) => r.direction === 'out').length, 0);
});

test('getMedia returns stored files and explains what it cannot return', async () => {
  const { core } = setup();
  await core.handleIncoming(image('I1'));
  await core.handleIncoming(image('I2', { download: async () => { throw new Error('boom'); } }));
  await core.handleIncoming({ kind: 'text', id: 'A1', at, text: 'hola' });
  const { row, data } = await core.getMedia('I1');
  assert.equal(row.kind, 'image');
  assert.equal(data.toString(), 'jpeg-bytes');
  await assert.rejects(core.getMedia('I2'), /couldn't be downloaded/);
  await assert.rejects(core.getMedia('A1'), /No image or audio/);
  await assert.rejects(core.getMedia('NOPE'), /No image or audio/);
});

test('a failing or hanging Notion upload or webhook never blocks storing or replying', { timeout: 2000 }, async () => {
  const cases: [string, (rowId: number) => Promise<unknown>, number][] = [
    ['rejects', async () => { throw new Error('notion down'); }, 3],
    ['throws synchronously', (() => { throw new Error('sync throw'); }) as never, 3],
    ['never settles', () => new Promise<never>(() => {}), 0],
  ];
  for (const [name, upload, errors] of cases) {
    const { db, core, lines } = setup({ upload, notify: (() => { throw new Error('webhook sync throw'); }) as never });
    await core.handleIncoming({ kind: 'text', id: 'A1', at, text: 'hola' });
    await core.handleIncoming(image('I1'));
    assert.equal(await core.sendMessage('hi'), 'OUT1', name);
    await tick();
    assert.deepEqual(db.all().map((r) => r.wa_id), ['A1', 'I1', 'OUT1'], name);
    assert.equal(lines.filter((l) => l.msg === 'notion upload error').length, errors, name);
    assert.equal(lines.filter((l) => l.msg === 'webhook error').length, 2, name);
  }
});

test('sendImage saves the image to data/media, logs it as outgoing, sends it, and uploads it to Notion', async () => {
  const { db, core, sentImages, uploaded, notified, dir } = setup();
  const data = Buffer.from('png-bytes');
  assert.equal(await core.sendImage({ data, mimeType: 'image/png', caption: '  mirá esto ' }), 'IMG-OUT1');
  assert.deepEqual(sentImages, [{ data, mimeType: 'image/png', caption: 'mirá esto' }]);
  const [row] = db.all();
  assert.deepEqual([row.direction, row.kind, row.text, row.mime_type, row.wa_id], ['out', 'image', 'mirá esto', 'image/png', 'IMG-OUT1']);
  assert.equal(path.dirname(row.file_path!), path.join(dir, 'media'));
  assert.match(path.basename(row.file_path!), /^whatsapp_.*\.png$/);
  assert.equal(fs.readFileSync(row.file_path!, 'utf8'), 'png-bytes');
  await tick();
  assert.deepEqual(uploaded, [row.id]);
  assert.equal(notified.length, 0);
  // The bot's own image can be fetched and reacted to like any other
  assert.equal((await core.getMedia('IMG-OUT1')).data.toString(), 'png-bytes');

  await core.sendImage({ data, mimeType: 'image/png' });
  assert.equal(db.all()[1].text, null);
});

test('a failed image send leaves no row and no file behind', async () => {
  const { db, core, dir } = setup({ sendImage: async () => { throw new Error('WhatsApp is not connected'); } });
  await assert.rejects(core.sendImage({ data: Buffer.from('x'), mimeType: 'image/jpeg' }), /not connected/);
  assert.equal(db.all().length, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'media')), []);
});
