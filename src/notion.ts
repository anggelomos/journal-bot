import type { Db, MessageRow } from './db.ts';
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

function pageBody(dataSourceId: string, row: MessageRow) {
  return {
    parent: { type: 'data_source_id', data_source_id: dataSourceId },
    properties: {
      Log: { rich_text: chunk(row.text ?? '').map((content) => ({ type: 'text', text: { content } })) },
      Date: { date: { start: row.created_at } },
      Type: { select: { name: row.direction === 'in' ? 'journal' : 'ai' } },
    },
  };
}

const syncable = (row: MessageRow | undefined): row is MessageRow =>
  !!row && row.kind === 'text' && row.wa_id !== null && row.notion_page_id === null;

export function createNotionSync(opts: { db: Db; token: string; dataSourceId: string; log: Logger; fetch?: typeof fetch }) {
  const { db, token, dataSourceId, log } = opts;
  const doFetch = opts.fetch ?? fetch;
  // Rows with an upload in progress, so the immediate upload and the catch-up never both create a page
  const inFlight = new Set<number>();
  let catchingUp = false;

  type Result = 'created' | 'skipped' | 'failed';

  async function uploadRow(rowId: number): Promise<Result> {
    // Read the row fresh: it may have been uploaded since the caller looked at it
    const row = db.get(rowId);
    if (!syncable(row) || inFlight.has(row.id)) return 'skipped';
    inFlight.add(row.id);
    try {
      const res = await doFetch('https://api.notion.com/v1/pages', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': NOTION_VERSION,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(pageBody(dataSourceId, row)),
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
