import fs from 'node:fs/promises';
import path from 'node:path';
import type { Db } from './db.ts';
import { localIso, voiceNoteName } from './time.ts';
import type { Logger } from './log.ts';

/** A message from my number, already filtered and normalized by the adapter */
export type Incoming =
  | { kind: 'text'; id: string; at: Date; text: string }
  | { kind: 'reaction'; id: string; at: Date; emoji: string; reactedTo: string }
  | { kind: 'voice'; id: string; at: Date; download: () => Promise<Buffer> };

export type WebhookPayload = { id: string; text: string; received_at: string };

export type CoreDeps = {
  db: Db;
  voiceNotesDir: string;
  sendText: (text: string) => Promise<string>;
  notify: (payload: WebhookPayload) => Promise<void>;
  /** Uploads a stored text row to Notion; must not throw */
  upload?: (rowId: number) => Promise<unknown>;
  log: Logger;
};

export function createCore({ db, voiceNotesDir, sendText, notify, upload, log }: CoreDeps) {
  // Fire and forget: storing, the webhook, and the MCP reply never wait on Notion
  function uploadLater(rowId: number) {
    if (!upload) return;
    Promise.resolve()
      .then(() => upload(rowId))
      .catch((err) => log.error({ err, rowId }, 'notion upload error'));
  }

  async function saveVoiceNote(m: Extract<Incoming, { kind: 'voice' }>): Promise<string | null> {
    try {
      const audio = await m.download();
      await fs.mkdir(voiceNotesDir, { recursive: true });
      const base = voiceNoteName(m.at).replace(/\.ogg$/, '');
      // Two voice notes in the same second get a -2, -3... suffix instead of overwriting
      for (let n = 1; ; n++) {
        const file = path.join(voiceNotesDir, `${base}${n === 1 ? '' : `-${n}`}.ogg`);
        try {
          await fs.writeFile(file, audio, { flag: 'wx' });
          return file;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
    } catch (err) {
      log.error({ err, id: m.id }, 'voice note download failed; storing the row without a file');
      return null;
    }
  }

  return {
    async handleIncoming(m: Incoming): Promise<void> {
      if (db.has(m.id)) return;
      const createdAt = localIso(m.at);

      if (m.kind === 'text') {
        const rowId = db.insert({ waId: m.id, direction: 'in', kind: 'text', text: m.text, createdAt });
        if (rowId === null) return;
        log.info({ id: m.id }, 'stored text');
        // Fire and forget: the message is already stored, a failed webhook is only logged
        void notify({ id: m.id, text: m.text, received_at: createdAt });
        uploadLater(rowId);
      } else if (m.kind === 'reaction') {
        db.insert({ waId: m.id, direction: 'in', kind: 'reaction', text: m.emoji, reactedTo: m.reactedTo, createdAt });
        log.info({ id: m.id, reactedTo: m.reactedTo }, 'stored reaction');
      } else {
        const filePath = await saveVoiceNote(m);
        db.insert({ waId: m.id, direction: 'in', kind: 'voice', filePath, createdAt });
        log.info({ id: m.id, filePath }, 'stored voice note');
      }
    },

    /** Logs the message as outgoing, sends it to me, and stores its WhatsApp ID */
    async sendMessage(text: string): Promise<string> {
      const rowId = db.insert({ waId: null, direction: 'out', kind: 'text', text, createdAt: localIso(new Date()) });
      if (rowId === null) throw new Error('could not log the outgoing message');
      try {
        const waId = await sendText(text);
        db.setWaId(rowId, waId);
        log.info({ id: waId }, 'sent text');
        uploadLater(rowId);
        return waId;
      } catch (err) {
        // Not delivered, so it shouldn't end up in the journal
        db.remove(rowId);
        throw err;
      }
    },
  };
}

export type Core = ReturnType<typeof createCore>;
