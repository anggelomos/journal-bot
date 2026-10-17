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
    authDir: path.join(dataDir, 'auth'),
    // Optional: the bot's own number, to pair with a code instead of the QR
    botNumber: process.env.BOT_NUMBER?.replace(/\D/g, '') || undefined,
    webhookUrl: process.env.WEBHOOK_URL || undefined,
    webhookKey: process.env.WEBHOOK_KEY || undefined,
    notionToken: process.env.NOTION_TOKEN || undefined,
    notionDataSourceId: process.env.NOTION_DATA_SOURCE_ID || undefined,
    syncIntervalMs: Number(process.env.SYNC_INTERVAL_MINUTES ?? 60) * 60_000,
  };
}
