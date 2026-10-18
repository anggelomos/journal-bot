import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunk, createNotionSync } from '../src/notion.ts';
import { testDb, memLog } from './helpers.ts';

type Fake = { fetch: typeof globalThis.fetch; bodies: any[]; fail: boolean; release?: () => void };

function fakeNotion(opts: { fail?: boolean; hold?: boolean } = {}): Fake {
  const fake: Fake = { bodies: [], fail: !!opts.fail, fetch: undefined as never };
  fake.fetch = (async (_url: string, init: RequestInit) => {
    fake.bodies.push(JSON.parse(init.body as string));
    if (opts.hold) await new Promise<void>((r) => (fake.release = r));
    if (fake.fail) return new Response('{"message":"rate limited"}', { status: 429 });
    return Response.json({ id: `page-${fake.bodies.length}` });
  }) as typeof globalThis.fetch;
  return fake;
}

const text = (waId: string | null, t: string, direction: 'in' | 'out' = 'in') =>
  ({ waId, direction, kind: 'text', text: t, createdAt: '2026-10-17T14:16:05-03:00' }) as const;

test('chunk splits at 2000 code points without breaking emoji', () => {
  assert.deepEqual(chunk(''), ['']);
  const parts = chunk('😀'.repeat(2001));
  assert.equal(parts.length, 2);
  assert.equal(Array.from(parts[0]).length, 2000);
  assert.equal(parts[1], '😀');
});

test('upload creates one page with the right properties and saves its ID', async () => {
  const db = testDb();
  const inId = db.insert(text('A1', 'hola'))!;
  const outId = db.insert(text('O1', 'x'.repeat(4500), 'out'))!;
  const notion = fakeNotion();
  const sync = createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch: notion.fetch });

  assert.equal(await sync.upload(inId), 'created');
  assert.deepEqual(notion.bodies[0], {
    parent: { type: 'data_source_id', data_source_id: 'ds' },
    properties: {
      Log: { rich_text: [{ type: 'text', text: { content: 'hola' } }] },
      Date: { date: { start: '2026-10-17T14:16:05-03:00' } },
      Type: { select: { name: 'journal' } },
    },
  });
  assert.equal('Tags' in notion.bodies[0].properties, false);
  assert.equal(db.get(inId)!.notion_page_id, 'page-1');

  assert.equal(await sync.upload(outId), 'created');
  assert.equal(notion.bodies[1].properties.Type.select.name, 'ai');
  assert.deepEqual(notion.bodies[1].properties.Log.rich_text.map((r: any) => r.text.content.length), [2000, 2000, 500]);

  // Already uploaded: nothing more
  assert.equal(await sync.upload(inId), 'skipped');
  assert.equal(notion.bodies.length, 2);
});

test('upload skips reactions, voice notes, and outgoing rows not sent yet', async () => {
  const db = testDb();
  const ids = [
    db.insert({ waId: 'R1', direction: 'in', kind: 'reaction', text: '👍', reactedTo: 'A1', createdAt: '2026-10-17T14:16:06-03:00' })!,
    db.insert({ waId: 'V1', direction: 'in', kind: 'voice', filePath: '/x.ogg', createdAt: '2026-10-17T14:16:07-03:00' })!,
    db.insert(text(null, 'sending…', 'out'))!,
  ];
  const notion = fakeNotion();
  const sync = createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch: notion.fetch });
  for (const id of ids) assert.equal(await sync.upload(id), 'skipped');
  assert.equal(await sync.catchUp(), 0);
  assert.equal(notion.bodies.length, 0);
});

test('a failed upload is logged, not thrown, and the catch-up retries it once', async () => {
  const db = testDb();
  const id = db.insert(text('A1', 'hola'))!;
  const notion = fakeNotion({ fail: true });
  const { log, lines } = memLog();
  const sync = createNotionSync({ db, token: 't', dataSourceId: 'ds', log, fetch: notion.fetch });

  assert.equal(await sync.upload(id), 'failed');
  assert.equal(lines.find((l) => l.level === 'error')?.msg, 'notion upload failed');
  assert.equal(db.get(id)!.notion_page_id, null);

  notion.fail = false;
  assert.equal(await sync.catchUp(), 1);
  assert.equal(db.get(id)!.notion_page_id, 'page-2');
  // Nothing pending: the next pass does nothing at all
  assert.equal(await sync.catchUp(), 0);
  assert.equal(notion.bodies.length, 2);
});

test('network errors are caught too', async () => {
  const db = testDb();
  const id = db.insert(text('A1', 'hola'))!;
  const fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof globalThis.fetch;
  const sync = createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch });
  assert.equal(await sync.upload(id), 'failed');
});

test('catch-up stops at the first failure and resumes later without duplicates', async () => {
  const db = testDb();
  const ids = ['A1', 'A2', 'A3'].map((w) => db.insert(text(w, w))!);
  let calls = 0;
  const flaky = (async (_url: string, init: RequestInit) => {
    calls++;
    if (calls === 2) return new Response('{}', { status: 502 });
    return Response.json({ id: `page-${JSON.parse(init.body as string).properties.Log.rich_text[0].text.content}` });
  }) as typeof globalThis.fetch;
  const sync = createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch: flaky });

  assert.equal(await sync.catchUp(), 1);
  assert.deepEqual(ids.map((id) => db.get(id)!.notion_page_id), ['page-A1', null, null]);
  assert.equal(await sync.catchUp(), 2);
  assert.deepEqual(ids.map((id) => db.get(id)!.notion_page_id), ['page-A1', 'page-A2', 'page-A3']);
  assert.equal(calls, 4);
});

test('the catch-up never uploads a row whose immediate upload is still in progress', { timeout: 2000 }, async () => {
  const db = testDb();
  const id = db.insert(text('A1', 'hola'))!;
  const notion = fakeNotion({ hold: true });
  const sync = createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch: notion.fetch });

  const pending = sync.upload(id);
  assert.equal(await sync.catchUp(), 0);
  assert.equal(await sync.upload(id), 'skipped');
  notion.release!();
  assert.equal(await pending, 'created');
  assert.equal(notion.bodies.length, 1);
});
