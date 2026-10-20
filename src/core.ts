import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, type Db, type MessageRow } from './db.ts';
import { localIso, mediaName } from './time.ts';
import { baseMime, extensionFor } from './media.ts';
import type { Logger } from './log.ts';

/** The message being replied to, as WhatsApp includes it in the reply */
export type Quote = { id: string; text?: string | null; fromBot?: boolean };

type Base = { id: string; at: Date; chatJid?: string | null; quoted?: Quote | null };

/** A message from my number, already filtered and normalized by the adapter */
export type Incoming =
  | (Base & { kind: 'text'; text: string })
  | (Base & { kind: 'image'; caption: string; mimeType: string; width?: number | null; height?: number | null; download: () => Promise<Buffer> })
  | (Base & { kind: 'audio'; mimeType: string; seconds?: number | null; ptt: boolean; download: () => Promise<Buffer> })
  | (Base & { kind: 'reaction'; emoji: string; reactedTo: string });

/** A message the payload points to; from/text are null when it isn't in the journal (e.g. older than the bot) */
export type MessageRef = { id: string; from: 'user' | 'bot' | null; text: string | null };

export type WebhookPayload = {
  id: string;
  type: 'text' | 'image' | 'audio' | 'reaction';
  /** Message text, image caption ('' if none), or the reaction emoji */
  text: string;
  received_at: string;
  quoted: MessageRef | null;
  media: {
    url: string | null;
    expires_at: string | null;
    mime_type: string;
    size_bytes: number;
    duration_s?: number | null;
    width?: number | null;
    height?: number | null;
  } | null;
  reaction: { emoji: string; target: MessageRef } | null;
};

export type CoreDeps = {
  db: Db;
  voiceNotesDir: string;
  mediaDir: string;
  sendText: (text: string) => Promise<string>;
  /** Sends an image to me; returns its WhatsApp ID */
  sendImage: (image: { data: Buffer; mimeType: string; caption: string }) => Promise<string>;
  /** Reacts to a message in my chat; returns the reaction's WhatsApp ID */
  sendReaction: (target: { id: string; chatJid: string | null; fromMe: boolean }, emoji: string) => Promise<string>;
  notify: (payload: WebhookPayload) => Promise<void>;
  /** Uploads a stored row to Notion; must not throw */
  upload?: (rowId: number) => Promise<unknown>;
  /** Signed, short-lived URL for a stored media message, or null when there's no public URL */
  mediaLink?: (waId: string) => { url: string; expiresAt: Date } | null;
  log: Logger;
};

const MAX_MCP_MEDIA_BYTES = 20 * 1024 * 1024;

export function createCore(deps: CoreDeps) {
  const { db, voiceNotesDir, mediaDir, sendText, sendImage, sendReaction, notify, upload, mediaLink, log } = deps;

  // Fire and forget: storing, the webhook, and the MCP reply never wait on Notion
  function uploadLater(rowId: number) {
    if (!upload) return;
    Promise.resolve()
      .then(() => upload(rowId))
      .catch((err) => log.error({ err, rowId }, 'notion upload error'));
  }

  // Fire and forget: the message is already stored, a failed webhook is only logged
  function notifyLater(payload: WebhookPayload) {
    Promise.resolve()
      .then(() => notify(payload))
      .catch((err) => log.error({ err, id: payload.id }, 'webhook error'));
  }

  function ref(id: string, fallback?: Quote | null): MessageRef {
    const row = db.byWaId(id);
    if (row) return { id, from: row.direction === 'in' ? 'user' : 'bot', text: describe(row) };
    const from = fallback?.fromBot === undefined ? null : fallback.fromBot ? 'bot' : 'user';
    return { id, from, text: fallback?.text ?? null };
  }

  async function saveMedia(m: { id: string; at: Date; download: () => Promise<Buffer> }, dir: string, mime: string) {
    try {
      const data = await m.download();
      await fs.mkdir(dir, { recursive: true });
      const ext = extensionFor(mime);
      const base = mediaName(m.at, ext).slice(0, -(ext.length + 1));
      // Two files in the same second get a -2, -3... suffix instead of overwriting
      for (let n = 1; ; n++) {
        const file = path.join(dir, `${base}${n === 1 ? '' : `-${n}`}.${ext}`);
        try {
          await fs.writeFile(file, data, { flag: 'wx' });
          return { file, size: data.length };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
    } catch (err) {
      log.error({ err, id: m.id }, 'media download failed; storing the row without a file');
      return null;
    }
  }

  function mediaPayload(waId: string, saved: { size: number } | null, mime: string, extra: object) {
    if (!saved) return null;
    const link = mediaLink?.(waId) ?? null;
    return {
      url: link?.url ?? null,
      expires_at: link ? localIso(link.expiresAt) : null,
      mime_type: mime,
      size_bytes: saved.size,
      ...extra,
    };
  }

  return {
    async handleIncoming(m: Incoming): Promise<void> {
      if (db.has(m.id)) return;
      const createdAt = localIso(m.at);
      const quoted = m.kind !== 'reaction' && m.quoted?.id ? ref(m.quoted.id, m.quoted) : null;
      const common = { waId: m.id, direction: 'in' as const, chatJid: m.chatJid ?? null, quotedId: quoted?.id ?? null, createdAt };
      const payload = { id: m.id, received_at: createdAt, quoted, media: null, reaction: null };

      if (m.kind === 'text') {
        const rowId = db.insert({ ...common, kind: 'text', text: m.text });
        if (rowId === null) return;
        log.info({ id: m.id, quoted: quoted?.id }, 'stored text');
        notifyLater({ ...payload, type: 'text', text: m.text });
        uploadLater(rowId);
      } else if (m.kind === 'image' || m.kind === 'audio') {
        const mime = baseMime(m.mimeType);
        const saved = await saveMedia(m, m.kind === 'image' ? mediaDir : voiceNotesDir, mime);
        const text = m.kind === 'image' ? m.caption : '';
        const durationS = m.kind === 'audio' && m.seconds != null ? Math.round(m.seconds) : null;
        const rowId = db.insert({ ...common, kind: m.kind, text: text || null, filePath: saved?.file ?? null, mimeType: mime, durationS });
        if (rowId === null) return;
        log.info({ id: m.id, kind: m.kind, file: saved?.file }, `stored ${m.kind}`);
        const extra = m.kind === 'image' ? { width: m.width ?? null, height: m.height ?? null } : { duration_s: durationS };
        notifyLater({ ...payload, type: m.kind, text, media: mediaPayload(m.id, saved, mime, extra) });
        uploadLater(rowId);
      } else {
        const rowId = db.insert({ ...common, kind: 'reaction', text: m.emoji, reactedTo: m.reactedTo });
        if (rowId === null) return;
        log.info({ id: m.id, reactedTo: m.reactedTo }, 'stored reaction');
        // An empty emoji means the reaction was removed: stored, but not worth waking the agent
        if (m.emoji) notifyLater({ ...payload, type: 'reaction', text: m.emoji, reaction: { emoji: m.emoji, target: ref(m.reactedTo) } });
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

    /** Saves and logs an outgoing image, sends it to me, and stores its WhatsApp ID */
    async sendImage(image: { data: Buffer; mimeType: string; caption?: string }): Promise<string> {
      const at = new Date();
      const caption = image.caption?.trim() ?? '';
      const saved = await saveMedia({ id: 'outgoing image', at, download: async () => image.data }, mediaDir, image.mimeType);
      if (!saved) throw new Error('could not save the image');
      const rowId = db.insert({
        waId: null, direction: 'out', kind: 'image', text: caption || null,
        filePath: saved.file, mimeType: image.mimeType, createdAt: localIso(at),
      });
      if (rowId === null) throw new Error('could not log the outgoing image');
      try {
        const waId = await sendImage({ data: image.data, mimeType: image.mimeType, caption });
        db.setWaId(rowId, waId);
        log.info({ id: waId, file: saved.file }, 'sent image');
        uploadLater(rowId);
        return waId;
      } catch (err) {
        db.remove(rowId);
        await fs.rm(saved.file, { force: true });
        throw err;
      }
    },

    /** Reacts to a message in the journal (mine or the bot's). An empty emoji removes the reaction. */
    async sendReaction(messageId: string, emoji: string): Promise<string> {
      const target = db.byWaId(messageId);
      if (!target || target.kind === 'reaction') throw new Error(`Unknown message_id ${messageId}`);
      const rowId = db.insert({ waId: null, direction: 'out', kind: 'reaction', text: emoji, reactedTo: messageId, createdAt: localIso(new Date()) });
      if (rowId === null) throw new Error('could not log the outgoing reaction');
      try {
        const waId = await sendReaction({ id: messageId, chatJid: target.chat_jid, fromMe: target.direction === 'out' }, emoji);
        db.setWaId(rowId, waId);
        log.info({ id: waId, reactedTo: messageId, emoji }, 'sent reaction');
        return waId;
      } catch (err) {
        db.remove(rowId);
        throw err;
      }
    },

    /** The stored file of an image or audio message */
    async getMedia(messageId: string): Promise<{ row: MessageRow; data: Buffer }> {
      const row = db.byWaId(messageId);
      if (!row || (row.kind !== 'image' && row.kind !== 'audio')) throw new Error(`No image or audio message with ID ${messageId}`);
      if (!row.file_path) throw new Error(`The file for ${messageId} couldn't be downloaded from WhatsApp`);
      const { size } = await fs.stat(row.file_path);
      if (size > MAX_MCP_MEDIA_BYTES) throw new Error(`The file is too large to return (${size} bytes)`);
      return { row, data: await fs.readFile(row.file_path) };
    },
  };
}

export type Core = ReturnType<typeof createCore>;
