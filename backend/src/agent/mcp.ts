import '../config';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { authenticateJwt, AuthenticatedRequest } from '../middleware/auth.middleware';
import { redis } from '../db/redis.client';
import { tools, Tool, invoke } from './tools';
import { z } from 'zod';
function create(owner: string) {
  const server = new McpServer({ name: 'codesphere', version: '1.0.0' });
  for (const name of Object.keys(tools) as Tool[]) {
    const spec = tools[name];
    (server.registerTool as Function).call(
      server,
      name,
      {
        description: spec.description,
        inputSchema: spec.input as z.AnyZodObject,
        outputSchema: spec.output as z.AnyZodObject,
      },
      async (args: unknown) => {
        try {
          const key = 'mcp:' + owner + ':' + Math.floor(Date.now() / 60000);
          const count = await redis.incr(key);
          await redis.expire(key, 120);
          if (count > 20) throw Error('Rate limited');
          const data = await invoke({ owner }, name, args);
          return {
            structuredContent: data,
            content: [{ type: 'text' as const, text: JSON.stringify(data) }],
          };
        } catch (e) {
          return {
            isError: true,
            content: [
              {
                type: 'text' as const,
                text:
                  e instanceof Error && e.message === 'Rate limited'
                    ? e.message
                    : 'Invalid request or execution unavailable',
              },
            ],
          };
        }
      },
    );
  }
  return server;
}
if (process.argv.includes('--stdio')) {
  const server = create(z.string().uuid().parse(process.env.MCP_USER_ID));
  server.server.onclose = () => process.exit(0);
  void server.connect(new StdioServerTransport());
} else {
  const app = express();
  app.post(
    '/mcp',
    authenticateJwt,
    express.json({ limit: '512kb' }),
    async (req: AuthenticatedRequest, res) => {
      if (req.headers.origin && req.headers.origin !== process.env.MCP_ORIGIN) {
        res.sendStatus(403);
        return;
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = create(req.user!.userId);
      res.on('close', () => void server.close());
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch {
        if (!res.headersSent) res.sendStatus(500);
      }
    },
  );
  app.all('/mcp', (_, res) => {
    res.sendStatus(405);
  });
  app.listen(Number(process.env.MCP_PORT || 3002));
}
