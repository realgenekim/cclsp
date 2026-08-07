import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { LSPClient } from './lsp-client.js';
import { codeActionTools } from './tools/code-actions.js';
import { diagnosticsTools } from './tools/diagnostics.js';
import { executeCommandTools } from './tools/execute-command.js';
import { hoverTools } from './tools/hover.js';
import { navigationTools } from './tools/navigation.js';
import { refactoringTools } from './tools/refactoring.js';
import { type ToolDefinition, registerTools } from './tools/registry.js';
import { serverTools } from './tools/server.js';
import { symbolTools } from './tools/symbols.js';
import { VERSION } from './version.js';

export const allTools: ToolDefinition[] = [
  ...navigationTools,
  ...refactoringTools,
  ...diagnosticsTools,
  ...hoverTools,
  ...symbolTools,
  ...serverTools,
  ...executeCommandTools,
  ...codeActionTools,
];

export function createMcpServer(lspClient: LSPClient): Server {
  const server = new Server({ name: 'cclsp', version: VERSION }, { capabilities: { tools: {} } });
  registerTools(server, allTools, lspClient);
  return server;
}
