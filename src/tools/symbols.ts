import { displayUri } from '../utils.js';
import { errorResult, resolvePath, structuredResult, textResult } from './helpers.js';
import { enrichReferences } from './navigation.js';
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

export const resolveVarSurfaceTool: ToolDefinition = {
  name: 'resolve_var_surface',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Resolve one fully qualified Clojure Var to its exact definition and all language-server references. Returns owner-enriched structured locations for downstream structural tools.',
  inputSchema: {
    type: 'object',
    properties: {
      var: {
        type: 'string',
        description: 'Fully qualified Clojure Var, for example clj-surgeon.core/-main',
      },
      include_declaration: {
        type: 'boolean',
        description: 'Whether references include the declaration',
        default: true,
      },
    },
    required: ['var'],
  },
  handler: async (args, client) => {
    const { var: qualifiedVar, include_declaration = true } = args as {
      var?: string;
      include_declaration?: boolean;
    };
    if (!qualifiedVar || !qualifiedVar.includes('/')) {
      return errorResult(
        'resolve_var_surface requires a fully qualified Clojure Var: namespace/name'
      );
    }

    const namespaceName = qualifiedVar.slice(0, qualifiedVar.lastIndexOf('/'));
    const namespaceSuffix = namespaceName.replaceAll('-', '_').replaceAll('.', '/');
    const symbolName = qualifiedVar.slice(qualifiedVar.lastIndexOf('/') + 1);
    const symbols = await client.workspaceSymbol(symbolName);
    const exact = symbols.filter((symbol) => {
      const candidate = symbol.name.includes('/')
        ? symbol.name
        : symbol.containerName
          ? `${symbol.containerName}/${symbol.name}`
          : symbol.name;
      const filePath = displayUri(symbol.location.uri).filePath?.replaceAll('\\', '/');
      const namespaceFile = filePath
        ? ['.clj', '.cljs', '.cljc'].some((extension) =>
            filePath.endsWith(`/${namespaceSuffix}${extension}`)
          )
        : false;
      return candidate === qualifiedVar || (symbol.name === symbolName && namespaceFile);
    });

    if (exact.length !== 1) {
      return errorResult(
        `resolve_var_surface expected exactly one workspace symbol for ${qualifiedVar}; found ${exact.length}`
      );
    }

    const [definitionSymbol] = exact;
    if (!definitionSymbol) {
      return errorResult(`resolve_var_surface could not resolve ${qualifiedVar}`);
    }
    const workspaceLocation = semanticLocation(
      definitionSymbol.location.uri,
      definitionSymbol.location.range.start.line,
      definitionSymbol.location.range.start.character
    );
    const definitionFile = workspaceLocation.file_path;
    if (typeof definitionFile !== 'string') {
      return errorResult(
        `resolve_var_surface cannot read non-file definition ${definitionSymbol.location.uri}`
      );
    }

    const documentMatches = await client.findSymbolsByName(definitionFile, symbolName);
    const exactDocumentMatches = documentMatches.matches.filter(
      (match) => match.name === symbolName
    );
    if (exactDocumentMatches.length !== 1) {
      return errorResult(
        `resolve_var_surface expected one document symbol for ${qualifiedVar}; found ${exactDocumentMatches.length}`
      );
    }
    const [documentSymbol] = exactDocumentMatches;
    if (!documentSymbol) {
      return errorResult(`resolve_var_surface could not position ${qualifiedVar}`);
    }
    const definitionLocation = semanticLocation(
      definitionSymbol.location.uri,
      documentSymbol.position.line,
      documentSymbol.position.character
    );

    const locations = await client.findReferences(
      definitionFile,
      documentSymbol.position,
      include_declaration
    );
    const references = await enrichReferences(locations, client, new Map());
    const definition = {
      name: definitionSymbol.name,
      qualified_var: qualifiedVar,
      kind: client.symbolKindToString(documentSymbol.kind),
      container: definitionSymbol.containerName,
      ...definitionLocation,
    };

    return structuredResult(
      `Resolved ${qualifiedVar}: ${formatSemanticLocation(definition)}; ${references.length} reference(s).`,
      {
        version: 1,
        operation: 'resolve_var_surface',
        status: 'ok',
        authority: 'language-server',
        include_declaration,
        definition,
        reference_count: references.length,
        references,
      }
    );
  },
};

export const symbolTools: ToolDefinition[] = [
  findWorkspaceSymbolsTool,
  prepareCallHierarchyTool,
  getIncomingCallsTool,
  getOutgoingCallsTool,
  resolveVarSurfaceTool,
];
