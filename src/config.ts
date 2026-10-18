import path from 'node:path';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig() {
  const dataDir = process.env.DATA_DIR ?? './data';
  return {
    myNumber: required('MY_NUMBER').replace(/\D/g, ''),
    mcpToken: required('MCP_TOKEN'),
    port: Number(process.env.PORT ?? 8787),
    dataDir,
    dbPath: path.join(dataDir, 'journal.db'),
    voiceNotesDir: path.join(dataDir, 'voice-notes'),
    mediaDir: path.join(dataDir, 'media'),
    authDir: path.join(dataDir, 'auth'),
    // Optional: the bot's own number, to pair with a code instead of the QR
    botNumber: process.env.BOT_NUMBER?.replace(/\D/g, '') || undefined,
    webhookUrl: process.env.WEBHOOK_URL || undefined,
    webhookKey: process.env.WEBHOOK_KEY || undefined,
    // Public base URL of this server (the Cloudflare hostname), for media links in webhook payloads
    publicUrl: process.env.PUBLIC_URL?.replace(/\/+$/, '') || undefined,
    mediaLinkTtlMs: Number(process.env.MEDIA_LINK_TTL_MINUTES ?? 60) * 60_000,
    notionToken: process.env.NOTION_TOKEN || undefined,
    notionDataSourceId: process.env.NOTION_DATA_SOURCE_ID || undefined,
    syncIntervalMs: Number(process.env.SYNC_INTERVAL_MINUTES ?? 60) * 60_000,
  };
}
