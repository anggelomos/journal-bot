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

export function createNotionSync(opts: { db: Db; token: string; dataSourceId: string; log: Logger; fetch?: typeof fetch }) {
  const { db, token, dataSourceId, log } = opts;
  const doFetch = opts.fetch ?? fetch;
  let running = false;

  /** Creates one LogsDB page per unsynced text message. Returns how many pages were created. */
  return async function sync(): Promise<number> {
    if (running) return 0;
    running = true;
    let created = 0;
    try {
      const rows = db.unsynced();
      if (rows.length === 0) {
        log.debug('notion sync: nothing new');
        return 0;
      }
      for (const row of rows) {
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
          // Stop here and keep the order; the rest goes in the next run
          log.error({ status: res.status, body: (await res.text()).slice(0, 500), rowId: row.id }, 'notion sync failed');
          break;
        }
        const page = (await res.json()) as { id: string };
        // Saved right away so a crash mid-run doesn't create duplicates next time
        db.setNotionPage(row.id, page.id);
        created++;
      }
      log.info({ created, pending: rows.length - created }, 'notion sync done');
    } catch (err) {
      log.error({ err, created }, 'notion sync error');
    } finally {
      running = false;
    }
    return created;
  };
}
