import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type IncomingMessage, type Server as NodeServer, createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { logger } from './logger.js';
import { LSPClient } from './lsp-client.js';
import { createMcpServer } from './mcp-server.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 7890;
const MAX_REQUEST_BYTES = 1024 * 1024;

class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

type JsonRequest = IncomingMessage & { body?: unknown };

export type HttpServerOptions = {
  host?: string;
  port?: number;
  preload?: boolean;
  configPath?: string;
  lspClient?: LSPClient;
};

export type HttpServerRuntime = {
  host: string;
  port: number;
  mcpUrl: string;
  healthUrl: string;
  close: () => Promise<void>;
};

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_REQUEST_BYTES) {
      throw new HttpRequestError(413, 'request-too-large');
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpRequestError(400, 'invalid-json');
  }
}

function allowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    return ['127.0.0.1', '::1', 'localhost'].includes(new URL(origin).hostname);
  } catch {
    return false;
  }
}

function sendJson(response: import('node:http').ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

export async function startHttpServer(options: HttpServerOptions = {}): Promise<HttpServerRuntime> {
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error(`Refusing non-loopback cclsp HTTP host: ${host}`);
  }

  const ownsClient = options.lspClient === undefined;
  const lspClient = options.lspClient ?? new LSPClient(options.configPath);
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const mcpServers = new Map<string, ReturnType<typeof createMcpServer>>();

  const server: NodeServer = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? host}`);
    const origin = Array.isArray(request.headers.origin)
      ? request.headers.origin[0]
      : request.headers.origin;
    if (!allowedOrigin(origin)) {
      sendJson(response, 403, { error: 'origin-not-allowed' });
      return;
    }
    if (url.pathname === '/healthz') {
      sendJson(response, 200, {
        ok: true,
        server: 'cclsp',
        transport: 'streamable-http',
        host,
        port: (server.address() as import('node:net').AddressInfo).port,
        pid: process.pid,
      });
      return;
    }

    if (url.pathname !== '/mcp') {
      sendJson(response, 404, { error: 'not-found' });
      return;
    }

    try {
      if (request.method === 'POST') {
        const contentLength = Number.parseInt(request.headers['content-length'] ?? '0', 10);
        if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
          request.resume();
          throw new HttpRequestError(413, 'request-too-large');
        }
        const body = await readJsonBody(request);
        (request as JsonRequest).body = body;
        const sessionHeader = request.headers['mcp-session-id'];
        const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
        let transport = sessionId ? transports.get(sessionId) : undefined;
        let initializedServer: ReturnType<typeof createMcpServer> | undefined;

        if (!transport && !sessionId && isInitializeRequest(body)) {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            enableJsonResponse: true,
            onsessioninitialized: (newSessionId) => {
              if (transport) transports.set(newSessionId, transport);
            },
          });
          initializedServer = createMcpServer(lspClient);
          transport.onclose = () => {
            if (transport?.sessionId) {
              const mcpServer = mcpServers.get(transport.sessionId);
              transports.delete(transport.sessionId);
              mcpServers.delete(transport.sessionId);
              void mcpServer?.close();
            }
          };
          await initializedServer.connect(transport);
        }

        if (!transport) {
          sendJson(response, 400, {
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Bad Request: no valid MCP session' },
            id: null,
          });
          return;
        }
        await transport.handleRequest(request as JsonRequest, response, body);
        if (transport.sessionId && initializedServer) {
          mcpServers.set(transport.sessionId, initializedServer);
        }
        return;
      }

      const sessionHeader = request.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
      const transport = sessionId ? transports.get(sessionId) : undefined;
      if (!transport) {
        sendJson(response, 400, { error: 'invalid-mcp-session' });
        return;
      }
      await transport.handleRequest(request as JsonRequest, response);
    } catch (error) {
      if (!response.headersSent) {
        const status = error instanceof HttpRequestError ? error.status : 500;
        if (status === 500) logger.error(`cclsp HTTP request failed: ${error}\n`);
        sendJson(response, status, {
          jsonrpc: '2.0',
          error: {
            code: status === 500 ? -32603 : -32600,
            message: error instanceof HttpRequestError ? error.message : 'Internal server error',
          },
          id: null,
        });
      }
    }
  });

  server.listen(requestedPort, host);
  await once(server, 'listening');
  const port = (server.address() as import('node:net').AddressInfo).port;

  if (options.preload !== false) {
    lspClient.preloadServers().catch((error) => {
      logger.error(`Failed to preload LSP servers: ${error}\n`);
    });
  }

  return {
    host,
    port,
    mcpUrl: `http://${host}:${port}/mcp`,
    healthUrl: `http://${host}:${port}/healthz`,
    close: async () => {
      const activeServers = [...mcpServers.values()];
      for (const transport of [...transports.values()]) await transport.close();
      for (const mcpServer of activeServers) await mcpServer.close();
      if (ownsClient) lspClient.dispose();
      server.close();
      await once(server, 'close');
    },
  };
}
