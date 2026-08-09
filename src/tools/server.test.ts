import { describe, expect, test } from 'bun:test';
import type { LSPClient } from '../lsp-client.js';
import { inspectRuntimeTool } from './server.js';

describe('inspect_runtime', () => {
  test('returns one bounded typed workspace snapshot', async () => {
    const workspaceRoot = '/tmp/example';
    const runtime = {
      version: 1,
      operation: 'inspect_runtime',
      status: 'ok',
      server_instance_id: 'cclsp-42-test',
      server_version: 'test',
      process_id: 42,
      started_at: '2026-08-08T00:00:00.000Z',
      uptime_ms: 100,
      config_path: '/tmp/cclsp.json',
      config_generation: 2,
      config_sha256: 'abc',
      workspace_count: 1,
      workspaces: [
        {
          workspace_root: workspaceRoot,
          lsp_session: 'lsp-test',
          child_pid: 43,
          initialized: true,
          started_at: '2026-08-08T00:00:00.000Z',
          outstanding_count: 1,
          outstanding_requests: [{ id: 7, method: 'textDocument/references', elapsed_ms: 20 }],
          semantic_requests: {
            active_count: 1,
            active_requests: [
              { id: 8, label: 'sample.core/target', elapsed_ms: 20, deadline_ms: 55000 },
            ],
            queue_depth: 0,
            queued_requests: [],
            oldest_queued_ms: null,
          },
          recovery_count: 0,
          last_recovery: null,
          initialization_error: null,
        },
      ],
    };
    const client = {
      getRuntimeStatus: (root?: string, requestId?: number) => {
        expect(root).toBe(workspaceRoot);
        expect(requestId).toBeUndefined();
        return runtime;
      },
    } as unknown as LSPClient;

    const result = await inspectRuntimeTool.handler({ workspace_root: workspaceRoot }, client);

    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toContain('1 workspace · 1 initialized');
    expect(result.content[0]?.text).toContain('1 active semantic · 0 queued · 1 outstanding LSP');
    expect(result.structuredContent).toBe(runtime);
  });

  test('refuses non-absolute roots before runtime inspection', async () => {
    let called = false;
    const client = {
      getRuntimeStatus: () => {
        called = true;
        return {};
      },
    } as unknown as LSPClient;

    const result = await inspectRuntimeTool.handler({ workspace_root: 'relative' }, client);

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('must be absolute');
    expect(called).toBe(false);
  });
});
