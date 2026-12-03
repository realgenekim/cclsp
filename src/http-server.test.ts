import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type HttpServerRuntime, ensureProcessLocale, startHttpServer } from './http-server.js';

const configPath = new URL('../cclsp.json', import.meta.url).pathname;
let runtime: HttpServerRuntime | undefined;
let client: Client | undefined;

afterEach(async () => {
  await client?.close();
  client = undefined;
  await runtime?.close();
  runtime = undefined;
});

describe('persistent Streamable HTTP development server', () => {
  test('supplies a UTF-8 locale for language-server children under launchd', () => {
    const environment: NodeJS.ProcessEnv = {};
    expect(ensureProcessLocale(environment)).toEqual({ lang: 'C.UTF-8', lc_all: 'C.UTF-8' });
    expect(environment).toMatchObject({ LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' });
  });

  test('hot-loads an atomically replaced workspace config without changing the server PID', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cclsp-hot-config-'));
    const firstRoot = join(root, 'first');
    const secondRoot = join(root, 'second');
    const hotConfig = join(root, 'cclsp.json');
    const config = (roots: string[]) => ({
      servers: roots.map((rootDir) => ({
        extensions: ['clj'],
        command: ['/unused/clojure-lsp'],
        rootDir,
      })),
    });

    try {
      writeFileSync(hotConfig, JSON.stringify(config([firstRoot])));
      runtime = await startHttpServer({
        host: '127.0.0.1',
        port: 0,
        preload: false,
        configPath: hotConfig,
      });
      const before = (await fetch(runtime.healthUrl).then((response) => response.json())) as {
        pid: number;
        config_path: string;
        workspace_roots: string[];
        config_generation: number;
      };

      writeFileSync(hotConfig, JSON.stringify(config([firstRoot, secondRoot])));

      const deadline = Date.now() + 2000;
      let after = before;
      while (Date.now() < deadline) {
        after = (await fetch(runtime.healthUrl).then((response) =>
          response.json()
        )) as typeof before;
        if (after.workspace_roots?.includes(secondRoot)) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(before.workspace_roots).toEqual([firstRoot]);
      expect(before.config_path).toBe(hotConfig);
      expect(after.workspace_roots).toEqual([firstRoot, secondRoot]);
      expect(after.config_generation).toBeGreaterThan(before.config_generation);
      expect(after.pid).toBe(before.pid);
    } finally {
      await runtime?.close();
      runtime = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('publishes health and the complete MCP tool catalog on loopback', async () => {
    runtime = await startHttpServer({ host: '127.0.0.1', port: 0, preload: false, configPath });

    const health = (await fetch(runtime.healthUrl).then((response) => response.json())) as Record<
      string,
      unknown
    >;
    expect(health).toMatchObject({
      ok: true,
      server: 'cclsp',
      transport: 'streamable-http',
      host: '127.0.0.1',
      port: runtime.port,
      config_path: configPath,
      server_instance_id: expect.any(String),
      server_version: expect.any(String),
      runtime_started_at: expect.any(String),
      runtime_current: true,
      restart_required: false,
      runtime_environment: {
        locale: {
          lang: expect.any(String),
          lc_all: expect.any(String),
        },
      },
      mcp_requests: {
        active_count: 0,
        active: [],
        recent: [],
      },
      workspaces: expect.arrayContaining([
        expect.objectContaining({
          workspace_root: expect.any(String),
          lsp_session: null,
          child_pid: null,
          outstanding_count: 0,
          semantic_requests: {
            active_count: 0,
            active_requests: [],
            queue_depth: 0,
            queued_requests: [],
            oldest_queued_ms: null,
          },
          recovery_count: 0,
          last_recovery: null,
          initialization_error: null,
        }),
      ]),
    });

    client = new Client({ name: 'cclsp-http-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(runtime.mcpUrl)));
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toContain('find_references');
    expect(tools.tools.map((tool) => tool.name)).toContain('get_incoming_calls');
    expect(tools.tools.map((tool) => tool.name)).toContain('resolve_var_surface');
  });

  test('fails readiness when stateful source changed after the runtime started', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cclsp-stale-runtime-'));
    const statefulSource = join(root, 'stateful.ts');
    const isolatedConfig = join(root, 'cclsp.json');
    writeFileSync(statefulSource, 'export const generation = 1;\n');
    writeFileSync(isolatedConfig, JSON.stringify({ servers: [] }));

    try {
      runtime = await startHttpServer({
        host: '127.0.0.1',
        port: 0,
        preload: false,
        configPath: isolatedConfig,
        statefulSourceFiles: [statefulSource],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      writeFileSync(statefulSource, 'export const generation = 2;\n');

      const response = await fetch(runtime.healthUrl);
      const health = (await response.json()) as Record<string, unknown>;
      expect(response.status).toBe(503);
      expect(health).toMatchObject({
        ok: false,
        runtime_current: false,
        restart_required: true,
        runtime_started_at: expect.any(String),
        runtime_source_modified_at: expect.any(String),
      });
    } finally {
      await runtime?.close();
      runtime = undefined;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('refuses foreign browser origins and oversized request bodies', async () => {
    runtime = await startHttpServer({ host: '127.0.0.1', port: 0, preload: false, configPath });

    const foreign = await fetch(runtime.mcpUrl, {
      method: 'POST',
      headers: { origin: 'https://example.com', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(foreign.status).toBe(403);
    expect(await foreign.json()).toEqual({ error: 'origin-not-allowed' });

    const oversized = await fetch(runtime.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'x'.repeat(1024 * 1024) }),
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: { message: 'request-too-large' } });
  });

  test('correlates a stale-session refusal to the exact MCP request', async () => {
    runtime = await startHttpServer({ host: '127.0.0.1', port: 0, preload: false, configPath });

    const startedAt = Date.now();
    const stale = await fetch(runtime.mcpUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'mcp-session-id': 'session-from-a-restarted-server',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 73,
        method: 'tools/call',
        params: { name: 'resolve_var_surface', arguments: {} },
      }),
    });

    expect(stale.status).toBe(404);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(await stale.json()).toEqual({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'invalid-mcp-session: reconnect, then retry the same request',
      },
      id: 73,
    });
    const health = (await fetch(runtime.healthUrl).then((response) => response.json())) as {
      mcp_requests: unknown;
    };
    expect(health.mcp_requests).toMatchObject({
      active_count: 0,
      recent: [
        {
          jsonrpc_id: 73,
          tool: 'resolve_var_surface',
          phase: 'session-validation',
          status: 'refused',
        },
      ],
    });
  });

  test('releases the port so a restarted development server keeps the same URL', async () => {
    runtime = await startHttpServer({ host: '127.0.0.1', port: 0, preload: false, configPath });
    const { host, port, mcpUrl } = runtime;
    await runtime.close();
    runtime = undefined;

    runtime = await startHttpServer({ host, port, preload: false, configPath });

    expect(runtime.mcpUrl).toBe(mcpUrl);
    expect(await fetch(runtime.healthUrl).then((response) => response.ok)).toBe(true);
  });
});
