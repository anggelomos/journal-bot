import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import type { Logger } from '../src/log.ts';

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'journal-bot-test-'));
}

export function testDb() {
  return openDb(path.join(tmpDir(), 'journal.db'));
}

export function memLog() {
  const lines: { level: string; obj: unknown; msg?: string }[] = [];
  const at = (level: string) => (obj: unknown, msg?: string) => void lines.push({ level, obj, msg });
  const log: Logger = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') } as Logger;
  return { log, lines };
}
