import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCore, type WebhookPayload } from '../src/core.ts';
import { testDb, tmpDir, memLog } from './helpers.ts';

process.env.TZ = 'America/Montevideo';
const at = new Date('2026-10-17T17:16:05Z');

function setup(sendText = async (_t: string) => 'OUT1') {
  const db = testDb();
  const voiceNotesDir = path.join(tmpDir(), 'voice-notes');
  const notified: WebhookPayload[] = [];
  const core = createCore({ db, voiceNotesDir, sendText, notify: async (p) => void notified.push(p), log: memLog().log });
  return { db, core, notified, voiceNotesDir };
}

test('text is stored and sent to the webhook once', async () => {
  const { db, core, notified } = setup();
  await core.handleIncoming({ kind: 'text', id: 'A1', at, text: 'hola' });
  await core.handleIncoming({ kind: 'text', id: 'A1', at, text: 'hola' });
  const rows = db.all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].direction, 'in');
  assert.equal(rows[0].created_at, '2026-10-17T14:16:05-03:00');
  assert.deepEqual(notified, [{ id: 'A1', text: 'hola', received_at: '2026-10-17T14:16:05-03:00' }]);
});

test('reaction is stored, linked, and does not wake the agent', async () => {
  const { db, core, notified } = setup();
  await core.handleIncoming({ kind: 'reaction', id: 'R1', at, emoji: '❤️', reactedTo: 'OUT1' });
  const [row] = db.all();
  assert.equal(row.kind, 'reaction');
  assert.equal(row.reacted_to, 'OUT1');
  assert.equal(row.text, '❤️');
  assert.equal(notified.length, 0);
  assert.equal(db.unsynced().length, 0);
});

test('voice note is saved to disk with the right name, no webhook, no notion', async () => {
  const { db, core, notified, voiceNotesDir } = setup();
  await core.handleIncoming({ kind: 'voice', id: 'V1', at, download: async () => Buffer.from('ogg1') });
  await core.handleIncoming({ kind: 'voice', id: 'V2', at, download: async () => Buffer.from('ogg2') });
  const rows = db.all();
  assert.equal(rows[0].file_path, path.join(voiceNotesDir, 'whatsapp_2026-10-17T14-16-05-0300.ogg'));
  assert.equal(rows[1].file_path, path.join(voiceNotesDir, 'whatsapp_2026-10-17T14-16-05-0300-2.ogg'));
  assert.equal(fs.readFileSync(rows[1].file_path!, 'utf8'), 'ogg2');
  assert.equal(notified.length, 0);
  assert.equal(db.unsynced().length, 0);
});

test('voice note whose download fails is still stored', async () => {
  const { db, core } = setup();
  await core.handleIncoming({ kind: 'voice', id: 'V1', at, download: async () => { throw new Error('boom'); } });
  assert.equal(db.all()[0].file_path, null);
});

test('sendMessage logs outgoing text with its WhatsApp ID', async () => {
  const { db, core, notified } = setup();
  assert.equal(await core.sendMessage('¿cómo va tu día?'), 'OUT1');
  const [row] = db.all();
  assert.equal(row.direction, 'out');
  assert.equal(row.wa_id, 'OUT1');
  assert.equal(notified.length, 0);
  assert.equal(db.unsynced().length, 1);
});

test('failed send is not kept in the journal', async () => {
  const { db, core } = setup(async () => { throw new Error('WhatsApp is not connected'); });
  await assert.rejects(core.sendMessage('hi'), /not connected/);
  assert.equal(db.all().length, 0);
});
