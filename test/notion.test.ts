import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunk, createNotionSync } from '../src/notion.ts';
import { testDb, memLog } from './helpers.ts';

function fakeNotion(failOnCall?: number) {
  const bodies: any[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    if (bodies.length === failOnCall) return new Response('{"message":"rate limited"}', { status: 429 });
    return Response.json({ id: `page-${bodies.length}` });
  }) as typeof globalThis.fetch;
  return { fetch, bodies };
}

test('chunk splits at 2000 code points without breaking emoji', () => {
  assert.deepEqual(chunk(''), ['']);
  const parts = chunk('😀'.repeat(2001));
  assert.equal(parts.length, 2);
  assert.equal(Array.from(parts[0]).length, 2000);
  assert.equal(parts[1], '😀');
});

test('syncs only new text rows, with the right properties, and a second run creates nothing', async () => {
  const db = testDb();
  db.insert({ waId: 'A1', direction: 'in', kind: 'text', text: 'hola', createdAt: '2026-10-17T14:16:05-03:00' });
  db.insert({ waId: 'R1', direction: 'in', kind: 'reaction', text: '👍', reactedTo: 'A1', createdAt: '2026-10-17T14:16:06-03:00' });
  db.insert({ waId: 'V1', direction: 'in', kind: 'voice', filePath: '/x.ogg', createdAt: '2026-10-17T14:16:07-03:00' });
  db.insert({ waId: 'O1', direction: 'out', kind: 'text', text: 'x'.repeat(4500), createdAt: '2026-10-17T14:17:00-03:00' });
  db.insert({ waId: null, direction: 'out', kind: 'text', text: 'sending…', createdAt: '2026-10-17T14:18:00-03:00' });

  const { fetch, bodies } = fakeNotion();
  const sync = createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch });
  assert.equal(await sync(), 2);
  assert.deepEqual(bodies[0], {
    parent: { type: 'data_source_id', data_source_id: 'ds' },
    properties: {
      Log: { rich_text: [{ type: 'text', text: { content: 'hola' } }] },
      Date: { date: { start: '2026-10-17T14:16:05-03:00' } },
      Type: { select: { name: 'journal' } },
    },
  });
  assert.equal(bodies[1].properties.Type.select.name, 'ai');
  assert.deepEqual(bodies[1].properties.Log.rich_text.map((r: any) => r.text.content.length), [2000, 2000, 500]);
  assert.equal('Tags' in bodies[0].properties, false);

  assert.equal(await sync(), 0);
  assert.equal(bodies.length, 2);
});

test('a failure keeps the page IDs already saved and resumes next run without duplicates', async () => {
  const db = testDb();
  for (const id of ['A1', 'A2', 'A3']) db.insert({ waId: id, direction: 'in', kind: 'text', text: id, createdAt: '2026-10-17T14:16:05-03:00' });
  const first = fakeNotion(2);
  assert.equal(await createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch: first.fetch })(), 1);
  const second = fakeNotion();
  assert.equal(await createNotionSync({ db, token: 't', dataSourceId: 'ds', log: memLog().log, fetch: second.fetch })(), 2);
  assert.deepEqual(second.bodies.map((b) => b.properties.Log.rich_text[0].text.content), ['A2', 'A3']);
});
