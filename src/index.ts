import fs from 'node:fs';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createCore } from './core.ts';
import { createWebhook } from './webhook.ts';
import { createNotionSync } from './notion.ts';
import { createApp } from './mcp.ts';
import { createMediaSigner } from './media.ts';
import { startWhatsApp } from './whatsapp.ts';
import { logger as log } from './log.ts';

const config = loadConfig();
fs.mkdirSync(config.voiceNotesDir, { recursive: true });
fs.mkdirSync(config.mediaDir, { recursive: true });
const db = openDb(config.dbPath);

let whatsapp: Awaited<ReturnType<typeof startWhatsApp>> | undefined;

const notion =
  config.notionToken && config.notionDataSourceId
    ? createNotionSync({ db, token: config.notionToken, dataSourceId: config.notionDataSourceId, log })
    : undefined;

const signer = createMediaSigner(config.mcpToken);
if (!config.publicUrl) log.warn('PUBLIC_URL missing; webhook payloads will have no media links (get_media still works)');

function wa() {
  if (!whatsapp) throw new Error('WhatsApp is not started');
  return whatsapp;
}

const core = createCore({
  db,
  voiceNotesDir: config.voiceNotesDir,
  mediaDir: config.mediaDir,
  sendText: (text) => wa().sendText(text),
  sendImage: (image) => wa().sendImage(image),
  sendReaction: (target, emoji) => wa().sendReaction(target, emoji),
  notify: createWebhook(config.webhookUrl, config.webhookKey, log),
  upload: notion?.upload,
  mediaLink: (waId) => {
    if (!config.publicUrl) return null;
    const { path, expiresAt } = signer.link(waId, config.mediaLinkTtlMs);
    return { url: config.publicUrl + path, expiresAt };
  },
  log,
});

const app = createApp({ token: config.mcpToken, core, signer, log, health: () => whatsapp?.status() ?? {} });
app.listen(config.port, () => log.info({ port: config.port }, 'MCP server listening on /mcp'));

whatsapp = await startWhatsApp({
  authDir: config.authDir,
  myNumber: config.myNumber,
  botNumber: config.botNumber,
  onMessage: core.handleIncoming,
  log,
});

if (notion) {
  // Also once shortly after startup, for rows left pending before a restart
  setTimeout(() => void notion.catchUp(), 10_000);
  setInterval(() => void notion.catchUp(), config.syncIntervalMs);
  log.info({ catchUpEveryMinutes: config.syncIntervalMs / 60_000 }, 'notion upload on store, with catch-up scheduled');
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
