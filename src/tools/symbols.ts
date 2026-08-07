import { displayUri } from '../utils.js';
import { errorResult, resolvePath, structuredResult, textResult } from './helpers.js';
import { READ_ONLY_TOOL_ANNOTATIONS, type ToolDefinition, type ToolResult } from './registry.js';

const positionedSymbolInputSchema = {
  type: 'object',
  properties: {
    file: {
      type: 'string',
      description: 'Path to the file',
    },
    file_path: {
      type: 'string',
      description: 'Compatibility alias for file',
    },
    line: {
      type: 'number',
      description: 'Line number (1-indexed)',
    },
    character: {
      type: 'number',
      description: 'Character position in the line (1-indexed)',
    },
  },
  required: ['line', 'character'],
  anyOf: [{ required: ['file'] }, { required: ['file_path'] }],
};

type PositionedSymbolArgs = {
  file?: string;
  file_path?: string;
  line?: number;
  character?: number;
};

function positionArguments(
  args: Record<string, unknown>,
  operation: string
): { file: string; line: number; character: number } | { error: ToolResult } {
  const { file, file_path, line, character } = args as PositionedSymbolArgs;
  const selectedFile = file ?? file_path;
  if (!selectedFile || !Number.isInteger(line) || !Number.isInteger(character)) {
    return {
      error: errorResult(
        `${operation} requires file, line, and character. Compatibility alias: file_path.`
      ),
    };
  }
  return { file: selectedFile, line: line as number, character: character as number };
}

function semanticLocation(uri: string, line: number, character: number): Record<string, unknown> {
  const resolved = displayUri(uri);
  return {
    uri,
    ...(resolved.filePath ? { file_path: resolved.filePath } : {}),
    scheme: resolved.scheme,
    line: line + 1,
    character: character + 1,
  };
}

function formatSemanticLocation(location: Record<string, unknown>): string {
  return `${location.file_path ?? location.uri}:${location.line}:${location.character}`;
}

export const findWorkspaceSymbolsTool: ToolDefinition = {
  name: 'find_workspace_symbols',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Search for symbols across the entire workspace by name. Returns matching symbols from all files.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'The symbol name or pattern to search for',
      },
    },
    required: ['query'],
  },
  handler: async (args, client) => {
    const { query } = args as { query: string };

    try {
      const symbols = await client.workspaceSymbol(query);

      if (symbols.length === 0) {
        return textResult(`No symbols found matching "${query}"`);
      }

      const symbolList = symbols.map((sym) => {
        const { start } = sym.location.range;
        const location = semanticLocation(sym.location.uri, start.line, start.character);
        return `• ${sym.name} (${client.symbolKindToString(sym.kind)}) at ${formatSemanticLocation(location)}`;
      });

      return textResult(
        `Found ${symbols.length} symbol(s) matching "${query}":\n\n${symbolList.join('\n')}`
      );
    } catch (error) {
      return textResult(
        `Error searching symbols: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const prepareCallHierarchyTool: ToolDefinition = {
  name: 'prepare_call_hierarchy',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Get call hierarchy item at a position. Use this to prepare for incoming_calls or outgoing_calls.',
  inputSchema: positionedSymbolInputSchema,
  handler: async (args, client) => {
    const position = positionArguments(args, 'prepare_call_hierarchy');
    if ('error' in position) return position.error;
    const { file, line, character } = position;
    const absolutePath = resolvePath(file);

    try {
      const items = await client.prepareCallHierarchy(absolutePath, {
        line: line - 1,
        character: character - 1,
      });

      if (items.length === 0) {
        return textResult(`No call hierarchy item found at ${file}:${line}:${character}`);
      }

      const itemList = items.map((item) => {
        const { start } = item.selectionRange;
        const location = semanticLocation(item.uri, start.line, start.character);
        return `• ${item.name} (${client.symbolKindToString(item.kind)}) at ${formatSemanticLocation(location)}${item.detail ? ` - ${item.detail}` : ''}`;
      });

      return textResult(
        `Call hierarchy item(s) at ${file}:${line}:${character}:\n\n${itemList.join('\n')}`
      );
    } catch (error) {
      return textResult(
        `Error preparing call hierarchy: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const getIncomingCallsTool: ToolDefinition = {
  name: 'get_incoming_calls',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Find all functions or methods that call the symbol at a position. This is a one-shot query; do not call prepare_call_hierarchy first. Returns compact text plus structured data.',
  inputSchema: positionedSymbolInputSchema,
  handler: async (args, client) => {
    const position = positionArguments(args, 'get_incoming_calls');
    if ('error' in position) return position.error;
    const { file, line, character } = position;
    const absolutePath = resolvePath(file);

    try {
      const items = await client.prepareCallHierarchy(absolutePath, {
        line: line - 1,
        character: character - 1,
      });

      if (items.length === 0) {
        return textResult(`No call hierarchy item found at ${file}:${line}:${character}`);
      }

      const allCalls: Array<Record<string, unknown>> = [];
      for (const item of items) {
        const calls = await client.incomingCalls(item);
        for (const call of calls) {
          const { start } = call.from.selectionRange;
          allCalls.push({
            name: call.from.name,
            kind: client.symbolKindToString(call.from.kind),
            ...semanticLocation(call.from.uri, start.line, start.character),
          });
        }
      }

      if (allCalls.length === 0) {
        return textResult(
          `No incoming calls found for the function at ${file}:${line}:${character}`
        );
      }

      const lines = allCalls.map(
        (call) => `• ${call.name} (${call.kind}) at ${formatSemanticLocation(call)}`
      );
      return structuredResult(`Found ${allCalls.length} incoming call(s):\n\n${lines.join('\n')}`, {
        version: 1,
        operation: 'get_incoming_calls',
        status: 'ok',
        authority: 'language-server',
        call_count: allCalls.length,
        calls: allCalls,
      });
    } catch (error) {
      return textResult(
        `Error finding incoming calls: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const getOutgoingCallsTool: ToolDefinition = {
  name: 'get_outgoing_calls',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Find all functions or methods called by the symbol at a position. This is a one-shot query; do not call prepare_call_hierarchy first. Preserves external library targets and returns compact text plus structured data.',
  inputSchema: positionedSymbolInputSchema,
  handler: async (args, client) => {
    const position = positionArguments(args, 'get_outgoing_calls');
    if ('error' in position) return position.error;
    const { file, line, character } = position;
    const absolutePath = resolvePath(file);

    try {
      const items = await client.prepareCallHierarchy(absolutePath, {
        line: line - 1,
        character: character - 1,
      });

      if (items.length === 0) {
        return textResult(`No call hierarchy item found at ${file}:${line}:${character}`);
      }

      const allCalls: Array<Record<string, unknown>> = [];
      for (const item of items) {
        const calls = await client.outgoingCalls(item);
        for (const call of calls) {
          const { start } = call.to.selectionRange;
          allCalls.push({
            name: call.to.name,
            kind: client.symbolKindToString(call.to.kind),
            ...semanticLocation(call.to.uri, start.line, start.character),
          });
        }
      }

      if (allCalls.length === 0) {
        return textResult(
          `No outgoing calls found for the function at ${file}:${line}:${character}`
        );
      }

      const lines = allCalls.map(
        (call) => `• ${call.name} (${call.kind}) at ${formatSemanticLocation(call)}`
      );
      return structuredResult(`Found ${allCalls.length} outgoing call(s):\n\n${lines.join('\n')}`, {
        version: 1,
        operation: 'get_outgoing_calls',
        status: 'ok',
        authority: 'language-server',
        call_count: allCalls.length,
        calls: allCalls,
      });
    } catch (error) {
      return textResult(
        `Error finding outgoing calls: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const symbolTools: ToolDefinition[] = [
  findWorkspaceSymbolsTool,
  prepareCallHierarchyTool,
  getIncomingCallsTool,
  getOutgoingCallsTool,
];
