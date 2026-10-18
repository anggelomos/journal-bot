import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, type Db, type MessageRow } from './db.ts';
import type { Logger } from './log.ts';

const NOTION_VERSION = '2025-09-03';
const CHUNK = 2000;

export function chunk(text: string, size = CHUNK): string[] {
  const parts: string[] = [];
  // Split on code points so an emoji is never cut in half
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += size) parts.push(chars.slice(i, i + size).join(''));
  return parts.length ? parts : [''];
}

function pageBody(dataSourceId: string, row: MessageRow, fileUploadId: string | null) {
  return {
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    properties: {
      // Media rows get a short marker, e.g. "[image] caption" or "[audio 0:42]"
      Log: { rich_text: chunk(describe(row)).map((content) => ({ type: 'text', text: { content } })) },
      Date: { date: { start: row.created_at } },
      Type: { select: { name: row.direction === 'in' ? 'journal' : 'ai' } },
    },
    // The file itself goes in the page body, as an image or audio block
    ...(fileUploadId && (row.kind === 'image' || row.kind === 'audio')
      ? { children: [{ type: row.kind, [row.kind]: { type: 'file_upload', file_upload: { id: fileUploadId } } }] }
      : {}),
  };
}

const syncable = (row: MessageRow | undefined): row is MessageRow =>
  !!row && ['text', 'image', 'audio'].includes(row.kind) && row.wa_id !== null && row.notion_page_id === null;

export function createNotionSync(opts: { db: Db; token: string; dataSourceId: string; log: Logger; fetch?: typeof fetch }) {
  const { db, token, dataSourceId, log } = opts;
  const doFetch = opts.fetch ?? fetch;
  // Rows with an upload in progress, so the immediate upload and the catch-up never both create a page
  const inFlight = new Set<number>();
  let catchingUp = false;

  type Result = 'created' | 'skipped' | 'failed';
  const headers = { Authorization: `Bearer ${token}`, 'Notion-Version': NOTION_VERSION };

  /** Uploads a media file to Notion. Returns its file upload ID, or null so the page is created without it. */
  async function uploadFile(row: MessageRow): Promise<string | null> {
    if (!row.file_path) return null;
    try {
      const data = await fs.readFile(row.file_path);
      const filename = path.basename(row.file_path);
      const contentType = row.mime_type ?? 'application/octet-stream';
      const created = await doFetch('https://api.notion.com/v1/file_uploads', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, content_type: contentType }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!created.ok) throw new Error(`create ${created.status}: ${(await created.text()).slice(0, 300)}`);
      const { id } = (await created.json()) as { id: string };
      const form = new FormData();
      form.append('file', new Blob([data], { type: contentType }), filename);
      const sent = await doFetch(`https://api.notion.com/v1/file_uploads/${id}/send`, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
      if (!sent.ok) throw new Error(`send ${sent.status}: ${(await sent.text()).slice(0, 300)}`);
      return id;
    } catch (err) {
      log.warn({ err, rowId: row.id }, 'notion file upload failed; creating the page without the file');
      return null;
    }
  }

  async function uploadRow(rowId: number): Promise<Result> {
    // Read the row fresh: it may have been uploaded since the caller looked at it
    const row = db.get(rowId);
    if (!syncable(row) || inFlight.has(row.id)) return 'skipped';
    inFlight.add(row.id);
    try {
      const fileUploadId = row.kind === 'text' ? null : await uploadFile(row);
      const res = await doFetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(pageBody(dataSourceId, row, fileUploadId)),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        log.error({ status: res.status, body: (await res.text()).slice(0, 500), rowId: row.id }, 'notion upload failed');
        return 'failed';
      }
      const page = (await res.json()) as { id: string };
      // Saved right away so a crash doesn't create a duplicate on the next catch-up
      db.setNotionPage(row.id, page.id);
      log.info({ rowId: row.id, pageId: page.id }, 'notion page created');
      return 'created';
    } catch (err) {
      log.error({ err, rowId: row.id }, 'notion upload error');
      return 'failed';
    } finally {
      inFlight.delete(row.id);
    }
  }

  return {
    /** Uploads one stored message right away. Never throws; a failure is left for the catch-up. */
    upload: uploadRow,

    /** Hourly pass for rows whose immediate upload failed. Returns how many pages were created. */
    async catchUp(): Promise<number> {
      if (catchingUp) return 0;
      const rows = db.unsynced().filter((row) => !inFlight.has(row.id));
      if (rows.length === 0) {
        log.debug('notion catch-up: nothing pending');
        return 0;
      }
      catchingUp = true;
      let created = 0;
      try {
        for (const row of rows) {
          const result = await uploadRow(row.id);
          // Stop at the first failure and keep the order; the rest waits for the next pass
          if (result === 'failed') break;
          if (result === 'created') created++;
        }
        log.info({ created, pending: db.unsynced().length }, 'notion catch-up done');
      } finally {
        catchingUp = false;
      }
      return created;
    },
  };
}

export type NotionSync = ReturnType<typeof createNotionSync>;
