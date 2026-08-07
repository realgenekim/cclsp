import { afterEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type HttpServerRuntime, startHttpServer } from './http-server.js';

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
  test('publishes health and the complete MCP tool catalog on loopback', async () => {
    runtime = await startHttpServer({ host: '127.0.0.1', port: 0, preload: false, configPath });

    const health = await fetch(runtime.healthUrl).then((response) => response.json());
    expect(health).toMatchObject({
      ok: true,
      server: 'cclsp',
      transport: 'streamable-http',
      host: '127.0.0.1',
      port: runtime.port,
    });

    client = new Client({ name: 'cclsp-http-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(runtime.mcpUrl)));
    const tools = await client.listTools();

    expect(tools.tools.map((tool) => tool.name)).toContain('find_references');
    expect(tools.tools.map((tool) => tool.name)).toContain('get_incoming_calls');
    expect(tools.tools.map((tool) => tool.name)).toContain('resolve_var_surface');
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
