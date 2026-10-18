import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Core } from './core.ts';
import { describe } from './db.ts';
import type { MediaSigner } from './media.ts';
import type { Logger } from './log.ts';

export type AppCore = Pick<Core, 'sendMessage' | 'sendReaction' | 'getMedia'>;

function tokenMatches(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

const errorResult = (action: string, err: unknown) => ({
  isError: true,
  content: [{ type: 'text' as const, text: `Failed to ${action}: ${(err as Error).message}` }],
});

function buildServer(core: AppCore) {
  const server = new McpServer({ name: 'journal-bot', version: '1.1.0' });

  server.registerTool(
    'send_message',
    {
      title: 'Send WhatsApp message',
      description:
        'Send a WhatsApp text message to the user (the journal owner). The recipient is always the user. ' +
        'The message is logged in their journal. Returns the message_id, which send_reaction can refer to.',
      inputSchema: { text: z.string().min(1).describe('The message text') },
      outputSchema: { message_id: z.string().describe('WhatsApp ID of the sent message') },
    },
    async ({ text }) => {
      try {
        const id = await core.sendMessage(text);
        return { content: [{ type: 'text', text: `Sent (message_id ${id})` }], structuredContent: { message_id: id } };
      } catch (err) {
        return errorResult('send', err);
      }
    },
  );

  server.registerTool(
    'send_reaction',
    {
      title: 'React to a WhatsApp message',
      description:
        "React with an emoji to a message in the user's chat: one of theirs (the id from the webhook payload) " +
        'or one you sent (the message_id from send_message). Reacting again replaces the reaction; an empty emoji removes it.',
      inputSchema: {
        message_id: z.string().min(1).describe('WhatsApp ID of the message to react to'),
        emoji: z.string().max(16).describe('A single emoji, e.g. "❤️". Empty string removes your reaction'),
      },
      outputSchema: { message_id: z.string().describe('WhatsApp ID of the reaction') },
    },
    async ({ message_id, emoji }) => {
      try {
        const id = await core.sendReaction(message_id, emoji);
        return {
          content: [{ type: 'text', text: emoji ? `Reacted ${emoji} to ${message_id}` : `Removed the reaction on ${message_id}` }],
          structuredContent: { message_id: id },
        };
      } catch (err) {
        return errorResult('react', err);
      }
    },
  );

  server.registerTool(
    'get_media',
    {
      title: 'Get an image or voice note',
      description:
        'Fetch the original image or audio file the user sent, by the id from the webhook payload. ' +
        'Images come back as image content, voice notes and other audio as audio content (not transcribed).',
      inputSchema: { message_id: z.string().min(1).describe('WhatsApp ID of an image or audio message') },
      annotations: { readOnlyHint: true },
    },
    async ({ message_id }) => {
      try {
        const { row, data } = await core.getMedia(message_id);
        const mimeType = row.mime_type ?? (row.kind === 'image' ? 'image/jpeg' : 'audio/ogg');
        return {
          content: [
            { type: row.kind === 'image' ? 'image' : 'audio', data: data.toString('base64'), mimeType },
            { type: 'text', text: `${describe(row)} (${mimeType}, ${data.length} bytes, received ${row.created_at})` },
          ],
        };
      } catch (err) {
        return errorResult('get the media', err);
      }
    },
  );

  return server;
}

export function createApp(opts: { token: string; core: AppCore; signer?: MediaSigner; log: Logger; health?: () => object }) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true, ...opts.health?.() });
  });

  // Stored media, for the links in webhook payloads: a valid signed link or the MCP bearer token
  app.get('/media/:id', async (req, res) => {
    const id = req.params.id;
    const signed = opts.signer?.verify(id, req.query.exp, req.query.sig) ?? false;
    if (!signed && !tokenMatches(req.headers.authorization, opts.token)) {
      res.status(403).json({ error: 'Invalid or expired link' });
      return;
    }
    try {
      const { row, data } = await opts.core.getMedia(id);
      res.set({
        'Content-Type': row.mime_type ?? 'application/octet-stream',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.send(data);
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  app.use('/mcp', (req, res, next) => {
    if (tokenMatches(req.headers.authorization, opts.token)) return next();
    opts.log.warn({ ip: req.ip }, 'mcp request rejected: bad or missing token');
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  });

  // Stateless: a fresh server and transport per request
  app.post('/mcp', async (req, res) => {
    const server = buildServer(opts.core);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      opts.log.error({ err }, 'mcp request failed');
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });

  const methodNotAllowed: express.RequestHandler = (_req, res) => {
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  return app;
}
