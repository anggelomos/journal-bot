# journal-bot

A WhatsApp journaling core: a Baileys adapter on a spare number, a SQLite log of every message (both sides), a `send_message` MCP tool for the agent, a webhook to a Grok Bot routine for each of my texts, and an upload of each message to Notion LogsDB as it's stored.

```
my phone ──WhatsApp──▶ Baileys adapter ──▶ core ──▶ SQLite (data/journal.db, data/voice-notes/)
                                            │  ├──▶ webhook POST to the Grok Bot routine (my texts only)
Grok Bot ──MCP send_message (/mcp, bearer)──┘  └──▶ Notion page right away (Type journal / ai), hourly catch-up for failures
```

## Run

```bash
cp .env.example .env   # fill in MCP_TOKEN, WEBHOOK_*, NOTION_*
docker compose up -d --build
docker compose logs -f  # scan the QR with the bot phone (or open data/qr.png)
```

- Pairing: scan the QR in the logs or `data/qr.png` from the bot phone (WhatsApp > Linked devices > Link a device). Or set `BOT_NUMBER` and use the pairing code from the logs (Link with phone number instead).
- Auth state lives in `data/auth/`, so restarts don't need a new scan. If WhatsApp logs the bot out, delete `data/auth/` and restart.
- `GET /health` shows the WhatsApp connection state.
- The Cloudflare tunnel (host networking) points `journal-bot.lomos.dev` at `http://localhost:8787`.

## Behavior

- Only my 1:1 chat is handled (`MY_NUMBER`, matched by phone number or LID). Groups, status, broadcasts, other numbers, and the bot's own echoes (`fromMe`) are ignored and not stored.
- Text: stored, then POSTed to `WEBHOOK_URL` with `Authorization: Bearer <WEBHOOK_KEY>`. Body: `{ "id", "text", "received_at" }`. Failures (timeout 10 s, network, non-2xx) are logged, never retried.
- Reactions: stored, linked to the reacted message by WhatsApp ID. No webhook, no Notion.
- Voice notes: audio saved as `data/voice-notes/whatsapp_<local ISO time>.ogg` plus a row. No webhook, no Notion.
- `send_message(text)`: logged as outgoing, sent to me, WhatsApp ID stored. If sending fails, the row is removed and the tool returns an error.
- Notion: each text message (my journal entries and the replies sent through `send_message`) is stored in SQLite first, then uploaded to LogsDB right away (`Log`, `Date` with offset, `Type` = `journal`/`ai`, no `Tags`). The upload runs in the background: a Notion failure is logged and never blocks storing the message, the webhook, or the MCP reply.
- Notion catch-up: 10 s after startup and then every `SYNC_INTERVAL_MINUTES` (60), rows whose immediate upload failed are uploaded in order; if there are none, it does nothing. Each page ID is saved right after creation, and a row is never uploaded by both paths at once, so nothing is duplicated.

## Develop

Node 24+ runs the TypeScript directly (type stripping).

```bash
npm install
npm test          # node:test, no network
npm run typecheck
```

## Check the MCP endpoint

```bash
npx @modelcontextprotocol/inspector   # Streamable HTTP, http://localhost:8787/mcp, header Authorization: Bearer <MCP_TOKEN>
```
