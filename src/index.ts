import fs from 'node:fs';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createCore } from './core.ts';
import { createWebhook } from './webhook.ts';
import { createNotionSync } from './notion.ts';
import { createApp } from './mcp.ts';
import { startWhatsApp } from './whatsapp.ts';
import { logger as log } from './log.ts';

const config = loadConfig();
fs.mkdirSync(config.voiceNotesDir, { recursive: true });
const db = openDb(config.dbPath);

let whatsapp: Awaited<ReturnType<typeof startWhatsApp>> | undefined;

const core = createCore({
  db,
  voiceNotesDir: config.voiceNotesDir,
  sendText: (text) => {
    if (!whatsapp) throw new Error('WhatsApp is not started');
    return whatsapp.sendText(text);
  },
  notify: createWebhook(config.webhookUrl, config.webhookKey, log),
  log,
});

const app = createApp({ token: config.mcpToken, sendMessage: core.sendMessage, log, health: () => whatsapp?.status() ?? {} });
app.listen(config.port, () => log.info({ port: config.port }, 'MCP server listening on /mcp'));

whatsapp = await startWhatsApp({
  authDir: config.authDir,
  myNumber: config.myNumber,
  botNumber: config.botNumber,
  onMessage: core.handleIncoming,
  log,
});

if (config.notionToken && config.notionDataSourceId) {
  const sync = createNotionSync({ db, token: config.notionToken, dataSourceId: config.notionDataSourceId, log });
  setInterval(() => void sync(), config.syncIntervalMs);
  log.info({ everyMinutes: config.syncIntervalMs / 60_000 }, 'notion sync scheduled');
} else {
  log.warn('NOTION_TOKEN or NOTION_DATA_SOURCE_ID missing; notion sync is off');
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log.info({ signal }, 'shutting down');
    db.close();
    process.exit(0);
  });
}
