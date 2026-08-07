import { describe, expect, it } from 'bun:test';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { LSPClient } from '../lsp-client.js';
import { applyCodeActionTool, getCodeActionsTool } from './code-actions.js';
import { getDiagnosticsTool } from './diagnostics.js';
import { getHoverTool } from './hover.js';
import { navigationTools } from './navigation.js';
import { READ_ONLY_TOOL_ANNOTATIONS, registerTools } from './registry.js';
import { symbolTools } from './symbols.js';

describe('MCP tool annotations', () => {
  it('marks every navigation and inspection tool as local read-only work', () => {
    const readTools = [
      ...navigationTools,
      ...symbolTools,
      getDiagnosticsTool,
      getHoverTool,
      getCodeActionsTool,
    ];

    for (const tool of readTools) {
      expect(tool.annotations).toEqual(READ_ONLY_TOOL_ANNOTATIONS);
    }
    expect(applyCodeActionTool.annotations).toBeUndefined();
  });

  it('publishes annotations through tools/list without inventing them for writes', async () => {
    const readTool = navigationTools[0];
    if (!readTool) throw new Error('navigation tool fixture is missing');
    const handlers: Array<(request: unknown) => Promise<unknown>> = [];
    const server = {
      setRequestHandler: (_schema: unknown, handler: (request: unknown) => Promise<unknown>) => {
        handlers.push(handler);
      },
    } as unknown as Server;

    registerTools(server, [readTool, applyCodeActionTool], {} as LSPClient);

    const listTools = handlers[0];
    expect(listTools).toBeDefined();
    const result = (await listTools?.({})) as {
      tools: Array<{ name: string; annotations?: Record<string, boolean> }>;
    };

    expect(result.tools[0]).toMatchObject({
      name: 'find_definition',
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    });
    expect(result.tools[1]).toEqual(expect.objectContaining({ name: 'apply_code_action' }));
    expect(result.tools[1]).not.toHaveProperty('annotations');
  });
});
