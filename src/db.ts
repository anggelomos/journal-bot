import { DatabaseSync } from 'node:sqlite';

export type Direction = 'in' | 'out';
export type Kind = 'text' | 'reaction' | 'audio' | 'image';

export type MessageRow = {
  id: number;
  wa_id: string | null;
  direction: Direction;
  kind: Kind;
  /** Text, image caption, or reaction emoji */
  text: string | null;
  reacted_to: string | null;
  file_path: string | null;
  mime_type: string | null;
  duration_s: number | null;
  /** The chat JID WhatsApp used for an incoming message, needed to react to it */
  chat_jid: string | null;
  quoted_id: string | null;
  created_at: string;
  notion_page_id: string | null;
};

export type NewMessage = {
  waId: string | null;
  direction: Direction;
  kind: Kind;
  text?: string | null;
  reactedTo?: string | null;
  filePath?: string | null;
  mimeType?: string | null;
  durationS?: number | null;
  chatJid?: string | null;
  quotedId?: string | null;
  createdAt: string;
};

const SCHEMA = `
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    wa_id TEXT UNIQUE,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    kind TEXT NOT NULL CHECK (kind IN ('text', 'reaction', 'audio', 'image')),
    text TEXT,
    reacted_to TEXT,
    file_path TEXT,
    mime_type TEXT,
    duration_s INTEGER,
    chat_jid TEXT,
    quoted_id TEXT,
    created_at TEXT NOT NULL,
    notion_page_id TEXT
  );
`;

function migrate(db: DatabaseSync) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (version >= 1) return;
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
  db.exec('BEGIN');
  try {
    if (hasTable) {
      // v0 → v1: 'voice' becomes 'audio', new media/quote columns. SQLite can't change a CHECK, so rebuild.
      db.exec('ALTER TABLE messages RENAME TO messages_v0');
      db.exec(SCHEMA);
      db.exec(`
        INSERT INTO messages (id, wa_id, direction, kind, text, reacted_to, file_path, mime_type, created_at, notion_page_id)
        SELECT id, wa_id, direction, CASE kind WHEN 'voice' THEN 'audio' ELSE kind END, text, reacted_to, file_path,
               CASE kind WHEN 'voice' THEN 'audio/ogg' END, created_at, notion_page_id
        FROM messages_v0;
        DROP TABLE messages_v0;
      `);
    } else {
      db.exec(SCHEMA);
    }
    db.exec('PRAGMA user_version = 1');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function openDb(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  migrate(db);

  const insert = db.prepare(`
    INSERT OR IGNORE INTO messages
      (wa_id, direction, kind, text, reacted_to, file_path, mime_type, duration_s, chat_jid, quoted_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const setWaId = db.prepare('UPDATE messages SET wa_id = ? WHERE id = ?');
  const remove = db.prepare('DELETE FROM messages WHERE id = ?');
  const exists = db.prepare('SELECT 1 FROM messages WHERE wa_id = ?');
  const unsynced = db.prepare(
    "SELECT * FROM messages WHERE kind IN ('text', 'image', 'audio') AND notion_page_id IS NULL AND wa_id IS NOT NULL ORDER BY id",
  );
  const setNotionPage = db.prepare('UPDATE messages SET notion_page_id = ? WHERE id = ?');
  const all = db.prepare('SELECT * FROM messages ORDER BY id');
  const get = db.prepare('SELECT * FROM messages WHERE id = ?');
  const byWaId = db.prepare('SELECT * FROM messages WHERE wa_id = ?');

  return {
    /** Returns the new row ID, or null when a message with that WhatsApp ID is already stored */
    insert(m: NewMessage): number | null {
      const r = insert.run(
        m.waId, m.direction, m.kind, m.text ?? null, m.reactedTo ?? null, m.filePath ?? null,
        m.mimeType ?? null, m.durationS ?? null, m.chatJid ?? null, m.quotedId ?? null, m.createdAt,
      );
      return r.changes === 0 ? null : Number(r.lastInsertRowid);
    },
    setWaId: (id: number, waId: string) => void setWaId.run(waId, id),
    remove: (id: number) => void remove.run(id),
    has: (waId: string) => exists.get(waId) !== undefined,
    unsynced: () => unsynced.all() as MessageRow[],
    setNotionPage: (id: number, pageId: string) => void setNotionPage.run(pageId, id),
    all: () => all.all() as MessageRow[],
    get: (id: number) => get.get(id) as MessageRow | undefined,
    byWaId: (waId: string) => byWaId.get(waId) as MessageRow | undefined,
    close: () => db.close(),
  };
}

export type Db = ReturnType<typeof openDb>;

/** One-line description of a stored message, used for Notion, quotes, and reaction targets */
export function describe(row: Pick<MessageRow, 'kind' | 'text' | 'duration_s'>): string {
  if (row.kind === 'image') return row.text ? `[image] ${row.text}` : '[image]';
  if (row.kind === 'audio') {
    const s = row.duration_s;
    return s == null ? '[audio]' : `[audio ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}]`;
  }
  return row.text ?? '';
}
