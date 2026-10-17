import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { Logger } from './log.ts';

function tokenMatches(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function buildServer(sendMessage: (text: string) => Promise<string>) {
  const server = new McpServer({ name: 'journal-bot', version: '1.0.0' });
  server.registerTool(
    'send_message',
    {
      title: 'Send WhatsApp message',
      description:
        'Send a WhatsApp text message to the user (the journal owner). The recipient is always the user. ' +
        'The message is logged in their journal.',
      inputSchema: { text: z.string().min(1).describe('The message text') },
    },
    async ({ text }) => {
      try {
        const id = await sendMessage(text);
        return { content: [{ type: 'text', text: `Sent (WhatsApp message ID ${id})` }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: `Failed to send: ${(err as Error).message}` }] };
      }
    },
  );
  return server;
}

export function createApp(opts: { token: string; sendMessage: (text: string) => Promise<string>; log: Logger; health?: () => object }) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true, ...opts.health?.() });
  });

  app.use('/mcp', (req, res, next) => {
    if (tokenMatches(req.headers.authorization, opts.token)) return next();
    opts.log.warn({ ip: req.ip }, 'mcp request rejected: bad or missing token');
    res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  });

  // Stateless: a fresh server and transport per request
  app.post('/mcp', async (req, res) => {
    const server = buildServer(opts.sendMessage);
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
