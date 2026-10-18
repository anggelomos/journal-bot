import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, openDb } from '../src/db.ts';
import { tmpDir } from './helpers.ts';

test('migrates a v0 database: keeps rows and page IDs, voice becomes audio, CHECK allows images', () => {
  const file = path.join(tmpDir(), 'journal.db');
  const v0 = new DatabaseSync(file);
  v0.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, wa_id TEXT UNIQUE,
      direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
      kind TEXT NOT NULL CHECK (kind IN ('text', 'reaction', 'voice')),
      text TEXT, reacted_to TEXT, file_path TEXT, created_at TEXT NOT NULL, notion_page_id TEXT
    );
    INSERT INTO messages (wa_id, direction, kind, text, created_at, notion_page_id) VALUES ('A1', 'in', 'text', 'hola', 't1', 'page-1');
    INSERT INTO messages (wa_id, direction, kind, text, reacted_to, created_at) VALUES ('R1', 'in', 'reaction', '👍', 'A1', 't2');
    INSERT INTO messages (wa_id, direction, kind, file_path, created_at) VALUES ('V1', 'in', 'voice', '/v.ogg', 't3');
    DELETE FROM messages WHERE wa_id = 'NONE';
  `);
  v0.close();

  const db = openDb(file);
  const rows = db.all();
  assert.deepEqual(rows.map((r) => [r.id, r.wa_id, r.kind, r.notion_page_id, r.mime_type]), [
    [1, 'A1', 'text', 'page-1', null],
    [2, 'R1', 'reaction', null, null],
    [3, 'V1', 'audio', null, 'audio/ogg'],
  ]);
  assert.equal(db.insert({ waId: 'I1', direction: 'in', kind: 'image', text: 'cap', mimeType: 'image/jpeg', createdAt: 't4' }), 4);
  db.close();

  // Opening again is a no-op
  const again = openDb(file);
  assert.equal(again.all().length, 4);
  again.close();
});

test('describe gives the Notion / quote marker for each kind', () => {
  assert.equal(describe({ kind: 'text', text: 'hola', duration_s: null }), 'hola');
  assert.equal(describe({ kind: 'image', text: 'my lunch', duration_s: null }), '[image] my lunch');
  assert.equal(describe({ kind: 'image', text: null, duration_s: null }), '[image]');
  assert.equal(describe({ kind: 'audio', text: null, duration_s: 42 }), '[audio 0:42]');
  assert.equal(describe({ kind: 'audio', text: null, duration_s: 125 }), '[audio 2:05]');
  assert.equal(describe({ kind: 'audio', text: null, duration_s: null }), '[audio]');
});
