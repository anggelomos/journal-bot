# journal-bot

A WhatsApp journaling core: a Baileys adapter on a spare number, a SQLite log of every message (both sides) with images and audio kept locally, MCP tools for the agent (`send_message`, `send_image`, `send_reaction`, `get_media`), a webhook to a Grok Bot routine for each of my messages and reactions, and an upload of each message to Notion LogsDB as it's stored.

```
my phone ──WhatsApp──▶ Baileys adapter ──▶ core ──▶ SQLite (data/journal.db) + files (data/media/, data/voice-notes/)
                                            │  ├──▶ webhook POST to the Grok Bot routine (texts, images, audio, reactions)
Grok Bot ──MCP tools (/mcp, bearer)─────────┤  └──▶ Notion page right away (Type journal / ai), hourly catch-up for failures
Grok Bot ──GET /media/<id> (signed link)────┘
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

- Only my 1:1 chat is handled (`MY_NUMBER`, matched by phone number or LID), for every message type. Groups, status, broadcasts, other numbers, and the bot's own echoes (`fromMe`) are ignored and not stored.
- Text: stored, then POSTed to the webhook.
- Images: downloaded through Baileys to `data/media/whatsapp_<local ISO time>.<ext>`, then POSTed to the webhook with the caption as `text` and a signed link to the file.
- Audio (voice notes and audio files): the original file is saved to `data/voice-notes/whatsapp_<local ISO time>.<ext>` and passed to the webhook as is, never transcribed.
- Quoted replies: the payload's `quoted` has the quoted message's ID, who sent it (`user`/`bot`), and its text (from the journal, or what WhatsApp included if it's older than the bot).
- Reactions: stored, linked to the target by WhatsApp ID, and POSTed with the emoji and the target's text. Removing a reaction is stored but doesn't wake the agent.
- Webhook: `POST WEBHOOK_URL` with `Authorization: Bearer <WEBHOOK_KEY>` and the JSON below. Failures (timeout 10 s, network, non-2xx) are logged, never retried.
- Notion: text, image, and audio rows (mine as `journal`, replies sent through `send_message` as `ai`) are stored in SQLite first, then uploaded to LogsDB right away (`Log`, `Date` with offset, `Type`, no `Tags`). Media rows get a marker in `Log` (`[image] caption`, `[audio 0:42]`) and the file attached in the page body as an image or audio block; if the file upload fails, the page is created without it. Reactions don't go to Notion. A Notion failure is logged and never blocks storing, the webhook, or the MCP reply.
- Notion catch-up: 10 s after startup and then every `SYNC_INTERVAL_MINUTES` (60), rows whose immediate upload failed are uploaded in order; if there are none, it does nothing. Each page ID is saved right after creation, and a row is never uploaded by both paths at once, so nothing is duplicated.

## Webhook payload

```jsonc
{
  "id": "3A5F...",                 // WhatsApp message ID: use it with send_reaction / get_media
  "type": "text",                  // "text" | "image" | "audio" | "reaction"
  "text": "hola",                  // text, image caption ("" if none), "" for audio, the emoji for reactions
  "received_at": "2026-10-18T15:20:01-03:00",
  "quoted": null,                  // or { "id", "from": "user" | "bot" | null, "text": string | null }
  "media": null,                   // images and audio, see below
  "reaction": null                 // reactions, see below
}
```

`media` (images and audio; `null` if the download from WhatsApp failed):

```jsonc
{
  "url": "https://journal-bot.lomos.dev/media/3A5F...?exp=1792351201&sig=...", // null without PUBLIC_URL
  "expires_at": "2026-10-18T16:20:01-03:00",
  "mime_type": "image/jpeg",       // e.g. "audio/ogg" for voice notes (Opus)
  "size_bytes": 183204,
  "width": 1280, "height": 960     // images
  // "duration_s": 42              // audio
}
```

`reaction`: `{ "emoji": "❤️", "target": { "id", "from": "user" | "bot" | null, "text": string | null } }`

### Why links instead of attachments

The routine webhook takes a JSON body (the xAI docs cap it at 1 MiB) and documents no way to attach files, so the core serves them itself. `GET /media/<id>` works with a signed link (HMAC with a key derived from `MCP_TOKEN`, valid `MEDIA_LINK_TTL_MINUTES`, default 60) or with `Authorization: Bearer <MCP_TOKEN>`. The agent can also call `get_media`, which returns the file through the authenticated MCP connector, so it doesn't depend on the agent fetching URLs.

## MCP tools (`/mcp`, `Authorization: Bearer <MCP_TOKEN>`)

| Tool | Input | Returns |
|---|---|---|
| `send_message` | `text` (string) | `{ message_id }`; the text result also includes it |
| `send_image` | exactly one of `image_base64` (string, a data: URL works) or `url` (public http(s) URL), optional `caption` | `{ message_id }` |
| `send_reaction` | `message_id` (string), `emoji` (string, `""` removes) | `{ message_id }` of the reaction |
| `get_media` | `message_id` (string) | image content (images) or audio content (audio), base64 with its mime type, plus a text line |

`send_image` takes JPEG, PNG, or WebP up to 16 MB (the type is detected from the bytes). The image is saved to `data/media/`, logged as outgoing, and uploaded to Notion as `ai` with `[image] caption` and the file attached. A `url` is downloaded by the core: only public hosts (anything resolving to a private, loopback, link-local, or Tailscale/CGNAT address is refused, also after redirects), at most 3 redirects, 20 s timeout.

`send_reaction` works on any text, image, or audio message in the journal: mine (`id` from the webhook) or the bot's (`message_id` from `send_message`). Reacting again replaces the reaction.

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
