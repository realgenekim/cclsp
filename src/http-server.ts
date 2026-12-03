import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, statSync, unwatchFile, watchFile } from 'node:fs';
import { type IncomingMessage, type Server as NodeServer, createServer } from 'node:http';
import { resolve } from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { logger } from './logger.js';
import { LSPClient } from './lsp-client.js';
import { withMcpRequestContext } from './mcp-request-context.js';
import { createMcpServer } from './mcp-server.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 7890;
const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_STATEFUL_SOURCE_FILES = [
  'index.ts',
  'src/http-server.ts',
  'src/lsp-client.ts',
  'src/semantic-scheduler.ts',
  'src/lsp/config.ts',
  'src/lsp/document-manager.ts',
  'src/lsp/json-rpc.ts',
  'src/lsp/server-manager.ts',
].map((file) => resolve(process.cwd(), file));

export function ensureProcessLocale(environment: NodeJS.ProcessEnv = process.env): {
  lang: string;
  lc_all: string;
} {
  const lang = environment.LANG || environment.LC_ALL || 'C.UTF-8';
  const lcAll = environment.LC_ALL || environment.LANG || 'C.UTF-8';
  environment.LANG = lang;
  environment.LC_ALL = lcAll;
  return { lang, lc_all: lcAll };
}

class HttpRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

type JsonRequest = IncomingMessage & { body?: unknown };

function jsonRpcRequestId(body: unknown): string | number | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const id = (body as Record<string, unknown>).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

type McpAdmission = {
  admission_id: number;
  jsonrpc_id: string | number | null;
  method: string;
  tool: string | null;
  workspace_root: string | null;
  subject: string | null;
  phase: string;
  admitted_at: number;
  completed_at?: number;
  status?: 'completed' | 'refused' | 'failed';
};

function mcpAdmission(body: unknown, admissionId: number): McpAdmission | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const message = body as Record<string, unknown>;
  if (message.method !== 'tools/call') return null;
  const params = message.params as Record<string, unknown> | undefined;
  const args = params?.arguments as Record<string, unknown> | undefined;
  return {
    admission_id: admissionId,
    jsonrpc_id: jsonRpcRequestId(body),
    method: 'tools/call',
    tool: typeof params?.name === 'string' ? params.name : null,
    workspace_root: typeof args?.workspace_root === 'string' ? args.workspace_root : null,
    subject: typeof args?.var === 'string' ? args.var : null,
    phase: 'session-validation',
    admitted_at: Date.now(),
  };
}

function publicAdmission(record: McpAdmission, now = Date.now()): Record<string, unknown> {
  return {
    admission_id: record.admission_id,
    jsonrpc_id: record.jsonrpc_id,
    method: record.method,
    tool: record.tool,
    workspace_root: record.workspace_root,
    subject: record.subject,
    phase: record.phase,
    elapsed_ms: (record.completed_at ?? now) - record.admitted_at,
    ...(record.status ? { status: record.status } : {}),
  };
}

export type HttpServerOptions = {
  host?: string;
  port?: number;
  preload?: boolean;
  configPath?: string;
  lspClient?: LSPClient;
  statefulSourceFiles?: string[];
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
  const locale = ensureProcessLocale();
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new Error(`Refusing non-loopback cclsp HTTP host: ${host}`);
  }

  const ownsClient = options.lspClient === undefined;
  const lspClient = options.lspClient ?? new LSPClient(options.configPath);
  const statefulSourceFiles = options.statefulSourceFiles ?? DEFAULT_STATEFUL_SOURCE_FILES;
  const watchedConfigPath = ownsClient
    ? (process.env.CCLSP_CONFIG_PATH ?? options.configPath)
    : undefined;
  let configReloading = false;
  let configReloadError: string | null = null;
  let reloadChain = Promise.resolve();
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const mcpServers = new Map<string, ReturnType<typeof createMcpServer>>();
  const activeMcpRequests = new Map<number, McpAdmission>();
  const recentMcpRequests: McpAdmission[] = [];
  let nextAdmissionId = 1;

  const finishAdmission = (
    admission: McpAdmission | null,
    status: 'completed' | 'refused' | 'failed',
    phase: string
  ) => {
    if (!admission) return;
    admission.status = status;
    admission.phase = phase;
    admission.completed_at = Date.now();
    activeMcpRequests.delete(admission.admission_id);
    recentMcpRequests.unshift(admission);
    if (recentMcpRequests.length > 20) recentMcpRequests.length = 20;
    logger.info(
      `${JSON.stringify({
        event: 'mcp_request_complete',
        timestamp: new Date(admission.completed_at).toISOString(),
        ...publicAdmission(admission),
      })}\n`
    );
  };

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
      const configStatus = lspClient.getConfigStatus();
      const runtime = lspClient.getRuntimeStatus();
      const runtimeStartedAt = Date.parse(runtime.started_at as string);
      const sourceModifiedAt = statefulSourceFiles.reduce<number | null>((latest, file) => {
        if (!existsSync(file)) return latest;
        const modified = statSync(file).mtimeMs;
        return latest === null ? modified : Math.max(latest, modified);
      }, null);
      const runtimeCurrent = sourceModifiedAt === null || sourceModifiedAt <= runtimeStartedAt;
      sendJson(response, runtimeCurrent ? 200 : 503, {
        ok: runtimeCurrent,
        server: 'cclsp',
        transport: 'streamable-http',
        host,
        port: (server.address() as import('node:net').AddressInfo).port,
        pid: process.pid,
        server_instance_id: runtime.server_instance_id,
        server_version: runtime.server_version,
        runtime_started_at: runtime.started_at,
        runtime_source_modified_at:
          sourceModifiedAt === null ? null : new Date(sourceModifiedAt).toISOString(),
        runtime_current: runtimeCurrent,
        restart_required: !runtimeCurrent,
        runtime_environment: { locale },
        config_path: watchedConfigPath ? resolve(watchedConfigPath) : null,
        config_generation: configStatus.configGeneration,
        workspace_roots: configStatus.workspaceRoots,
        workspaces: configStatus.workspaces,
        config_reloading: configReloading,
        config_error: configReloadError,
        mcp_requests: {
          active_count: activeMcpRequests.size,
          active: [...activeMcpRequests.values()].map((record) => publicAdmission(record)),
          recent: recentMcpRequests.map((record) => publicAdmission(record)),
        },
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
        const admission = mcpAdmission(body, nextAdmissionId++);
        if (admission) activeMcpRequests.set(admission.admission_id, admission);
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
          finishAdmission(admission, 'refused', 'session-validation');
          // Streamable HTTP reserves 404 for an expired or otherwise unknown
          // session. Clients use that status to discard their stale session,
          // initialize a new one, and retry the request.
          sendJson(response, 404, {
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'invalid-mcp-session: reconnect, then retry the same request',
            },
            id: jsonRpcRequestId(body),
          });
          return;
        }
        if (admission) admission.phase = 'mcp-dispatch';
        try {
          await withMcpRequestContext(
            {
              updatePhase: (phase) => {
                if (admission && activeMcpRequests.has(admission.admission_id)) {
                  admission.phase = phase;
                }
              },
            },
            () => transport.handleRequest(request as JsonRequest, response, body)
          );
          finishAdmission(admission, 'completed', 'response-complete');
        } catch (error) {
          finishAdmission(admission, 'failed', 'mcp-dispatch');
          throw error;
        }
        if (transport.sessionId && initializedServer) {
          mcpServers.set(transport.sessionId, initializedServer);
        }
        return;
      }

      const sessionHeader = request.headers['mcp-session-id'];
      const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
      const transport = sessionId ? transports.get(sessionId) : undefined;
      if (!transport) {
        sendJson(response, 404, { error: 'invalid-mcp-session' });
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

  if (options.preload === true) {
    lspClient.preloadServers().catch((error) => {
      logger.error(`Failed to preload LSP servers: ${error}\n`);
    });
  }

  if (watchedConfigPath) {
    watchFile(watchedConfigPath, { interval: 100 }, (current, previous) => {
      if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
      configReloading = true;
      reloadChain = reloadChain
        .catch(() => undefined)
        .then(async () => {
          try {
            await lspClient.reloadConfig(options.preload === true);
            configReloadError = null;
          } catch (error) {
            configReloadError = error instanceof Error ? error.message : String(error);
            logger.error(`Failed to hot-load cclsp config: ${configReloadError}\n`);
          } finally {
            configReloading = false;
          }
        });
    });
  }

  return {
    host,
    port,
    mcpUrl: `http://${host}:${port}/mcp`,
    healthUrl: `http://${host}:${port}/healthz`,
    close: async () => {
      if (watchedConfigPath) unwatchFile(watchedConfigPath);
      await reloadChain.catch(() => undefined);
      const activeServers = [...mcpServers.values()];
      for (const transport of [...transports.values()]) await transport.close();
      for (const mcpServer of activeServers) await mcpServer.close();
      if (ownsClient) lspClient.dispose();
      server.close();
      await once(server, 'close');
    },
  };
}
