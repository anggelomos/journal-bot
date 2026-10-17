import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localIso, voiceNoteName } from '../src/time.ts';

test('local ISO and voice note name use the TZ offset', () => {
  process.env.TZ = 'America/Montevideo';
  const d = new Date('2026-10-17T17:16:05.789Z');
  assert.equal(localIso(d), '2026-10-17T14:16:05-03:00');
  assert.equal(voiceNoteName(d), 'whatsapp_2026-10-17T14-16-05-0300.ogg');
  process.env.TZ = 'Asia/Kolkata';
  assert.equal(voiceNoteName(d), 'whatsapp_2026-10-17T22-46-05+0530.ogg');
  process.env.TZ = 'America/Montevideo';
});
