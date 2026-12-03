import { isAbsolute, resolve } from 'node:path';
import { errorResult, structuredResult } from './helpers.js';
import { READ_ONLY_TOOL_ANNOTATIONS, type ToolDefinition } from './registry.js';

export const inspectRuntimeTool: ToolDefinition = {
  name: 'inspect_runtime',
  description:
    'Inspect bounded live cclsp state. With no arguments, returns server identity and all configured workspace summaries. Add workspace_root for one workspace or request_id for one active/queued semantic request. Use this before reading logs or inspecting processes.',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  inputSchema: {
    type: 'object',
    properties: {
      workspace_root: {
        type: 'string',
        description: 'Optional absolute canonical workspace root.',
      },
      request_id: {
        type: 'integer',
        minimum: 1,
        description: 'Optional semantic request ID from a workspace summary.',
      },
    },
    additionalProperties: false,
  },
  handler: async (args, client) => {
    const { workspace_root: workspaceRoot, request_id: requestId } = args as {
      workspace_root?: string;
      request_id?: number;
    };
    if (workspaceRoot !== undefined && !isAbsolute(workspaceRoot)) {
      return errorResult('inspect_runtime workspace_root must be absolute');
    }
    if (requestId !== undefined && (!Number.isInteger(requestId) || requestId < 1)) {
      return errorResult('inspect_runtime request_id must be a positive integer');
    }

    const runtime = client.getRuntimeStatus(workspaceRoot, requestId);
    const workspaces = runtime.workspaces as Array<{
      workspace_root: string;
      initialized: boolean;
      outstanding_count: number;
      semantic_requests: { active_count: number; queue_depth: number };
    }>;
    if (workspaceRoot && workspaces.length === 0) {
      return errorResult(`inspect_runtime workspace is not configured: ${resolve(workspaceRoot)}`);
    }

    const active = workspaces.reduce(
      (count, workspace) => count + workspace.semantic_requests.active_count,
      0
    );
    const queued = workspaces.reduce(
      (count, workspace) => count + workspace.semantic_requests.queue_depth,
      0
    );
    const outstanding = workspaces.reduce(
      (count, workspace) => count + workspace.outstanding_count,
      0
    );
    const initialized = workspaces.filter((workspace) => workspace.initialized).length;
    const requestSuffix =
      requestId === undefined
        ? ''
        : runtime.request
          ? `\nrequest ${requestId}: ${(runtime.request as { state: string }).state}`
          : `\nrequest ${requestId}: not active or queued`;
    const text = [
      `cclsp ${runtime.server_version} · ${runtime.server_instance_id}`,
      `${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'} · ${initialized} initialized`,
      `${active} active semantic · ${queued} queued · ${outstanding} outstanding LSP${requestSuffix}`,
    ].join('\n');
    return structuredResult(text, runtime);
  },
};

export const restartServerTool: ToolDefinition = {
  name: 'restart_server',
  description:
    'Restart only the LSP server for one canonical workspace, optionally narrowed by file extension. Omit workspace_root only when intentionally restarting every matching server.',
  inputSchema: {
    type: 'object',
    properties: {
      extensions: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Array of file extensions to restart servers for (e.g., ["ts", "tsx"]). If not provided, all servers will be restarted.',
      },
      workspace_root: {
        type: 'string',
        description:
          'Optional absolute canonical workspace root. When present, no other workspace LSP process is restarted.',
      },
    },
  },
  handler: async (args, client) => {
    const { extensions, workspace_root: workspaceRoot } = args as {
      extensions?: string[];
      workspace_root?: string;
    };

    if (workspaceRoot !== undefined && !isAbsolute(workspaceRoot)) {
      return errorResult('restart_server workspace_root must be absolute');
    }

    try {
      const canonicalRoot = workspaceRoot ? resolve(workspaceRoot) : undefined;
      const result = await client.restartServers(
        extensions,
        canonicalRoot,
        'restart_server MCP request'
      );

      let response = result.message;

      if (result.restarted.length > 0) {
        response += `\n\nRestarted servers:\n${result.restarted.map((s) => `• ${s}`).join('\n')}`;
      }

      if (result.failed.length > 0) {
        response += `\n\nFailed to restart:\n${result.failed.map((s) => `• ${s}`).join('\n')}`;
      }

      if (result.workspaceInitializations.length > 0) {
        response += `\n\nAttached to initializing workspaces:\n${result.workspaceInitializations
          .map((workspace) => `• ${workspace.workspace_root} (${workspace.lsp_session})`)
          .join('\n')}`;
      }

      return structuredResult(response, {
        version: 1,
        operation: 'restart_server',
        status: result.success ? 'ok' : 'refused',
        workspace_root: canonicalRoot ?? null,
        extensions: extensions ?? null,
        restarted: result.restarted,
        failed: result.failed,
        workspace_recoveries: result.workspaceRecoveries,
        workspace_initializations: result.workspaceInitializations,
      });
    } catch (error) {
      return errorResult(
        `Error restarting servers: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const serverTools: ToolDefinition[] = [inspectRuntimeTool, restartServerTool];
