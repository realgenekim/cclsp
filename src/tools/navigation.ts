import { logger } from '../logger.js';
import type { LSPClient } from '../lsp-client.js';
import type { DocumentSymbol, Location, SymbolInformation } from '../types.js';
import { displayUri } from '../utils.js';
import {
  errorResult,
  formatLocations,
  resolvePath,
  structuredResult,
  textResult,
  withWarning,
} from './helpers.js';
import { READ_ONLY_TOOL_ANNOTATIONS, type ToolDefinition } from './registry.js';
import { enclosingSymbolAt } from './semantic-locations.js';

export type EnrichedReference = {
  uri: string;
  file_path?: string;
  scheme: string;
  line: number;
  character: number;
  owner_status: 'found' | 'none' | 'unavailable';
  owner?: {
    name: string;
    kind: string;
    start_line: number;
    end_line: number;
  };
};

export async function enrichReferences(
  locations: Location[],
  client: LSPClient,
  symbolsByFile: Map<string, Promise<DocumentSymbol[] | SymbolInformation[] | undefined>>
): Promise<EnrichedReference[]> {
  return Promise.all(
    locations.map(async (location) => {
      const resolved = displayUri(location.uri);
      const base = {
        uri: location.uri,
        ...(resolved.filePath ? { file_path: resolved.filePath } : {}),
        scheme: resolved.scheme,
        line: location.range.start.line + 1,
        character: location.range.start.character + 1,
      };

      if (!resolved.filePath) {
        return { ...base, owner_status: 'unavailable' as const };
      }

      let symbolsPromise = symbolsByFile.get(resolved.filePath);
      if (!symbolsPromise) {
        symbolsPromise = client.documentSymbols(resolved.filePath).catch(() => undefined);
        symbolsByFile.set(resolved.filePath, symbolsPromise);
      }
      const symbols = await symbolsPromise;
      if (!symbols) {
        return { ...base, owner_status: 'unavailable' as const };
      }

      const owner = enclosingSymbolAt(symbols, location.range.start);
      if (!owner) {
        return { ...base, owner_status: 'none' as const };
      }

      return {
        ...base,
        owner_status: 'found' as const,
        owner: {
          name: owner.name,
          kind: client.symbolKindToString(owner.kind),
          start_line: owner.range.start.line + 1,
          end_line: owner.range.end.line + 1,
        },
      };
    })
  );
}

function formatEnrichedReference(reference: EnrichedReference): string {
  const location = reference.file_path ?? reference.uri;
  const owner = reference.owner
    ? ` — ${reference.owner.name} (${reference.owner.kind})`
    : ` — owner ${reference.owner_status}`;
  return `${location}:${reference.line}:${reference.character}${owner}`;
}

export const findDefinitionTool: ToolDefinition = {
  name: 'find_definition',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Find the definition of a symbol by name and kind in a file. Returns definitions for all matching symbols.',
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: 'The path to the file',
      },
      symbol_name: {
        type: 'string',
        description: 'The name of the symbol',
      },
      symbol_kind: {
        type: 'string',
        description: 'The kind of symbol (function, class, variable, method, etc.)',
      },
    },
    required: ['file_path', 'symbol_name'],
  },
  handler: async (args, client) => {
    const { file_path, symbol_name, symbol_kind } = args as {
      file_path: string;
      symbol_name: string;
      symbol_kind?: string;
    };
    const absolutePath = resolvePath(file_path);

    const result = await client.findSymbolsByName(absolutePath, symbol_name, symbol_kind);
    const { matches: symbolMatches, warning } = result;

    logger.debug(
      `[find_definition] Found ${symbolMatches.length} symbol matches for "${symbol_name}"\n`
    );

    if (symbolMatches.length === 0) {
      return textResult(
        `No symbols found with name "${symbol_name}"${symbol_kind ? ` and kind "${symbol_kind}"` : ''} in ${file_path}. Please verify the symbol name and ensure the language server is properly configured.`
      );
    }

    const results = [];
    for (const match of symbolMatches) {
      logger.debug(
        `[find_definition] Processing match: ${match.name} (${client.symbolKindToString(match.kind)}) at ${match.position.line}:${match.position.character}\n`
      );
      try {
        const locations = await client.findDefinition(absolutePath, match.position);
        logger.debug(`[find_definition] findDefinition returned ${locations.length} locations\n`);

        if (locations.length > 0) {
          const locationResults = formatLocations(locations);
          results.push(
            `Results for ${match.name} (${client.symbolKindToString(match.kind)}) at ${file_path}:${match.position.line + 1}:${match.position.character + 1}:\n${locationResults}`
          );
        } else {
          logger.debug(
            `[find_definition] No definition found for ${match.name} at position ${match.position.line}:${match.position.character}\n`
          );
        }
      } catch (error) {
        logger.error(`[find_definition] Error processing match: ${error}\n`);
      }
    }

    if (results.length === 0) {
      return textResult(
        withWarning(
          warning,
          `Found ${symbolMatches.length} symbol(s) but no definitions could be retrieved. Please ensure the language server is properly configured.`
        )
      );
    }

    return textResult(withWarning(warning, results.join('\n\n')));
  },
};

export const findReferencesTool: ToolDefinition = {
  name: 'find_references',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Find all references to a symbol across the workspace. Each result includes its enclosing symbol when the language server provides document symbols. Returns compact text plus structured data.',
  inputSchema: {
    type: 'object',
    properties: {
      file: {
        type: 'string',
        description: 'Path to the file where the symbol is defined',
      },
      symbol: {
        type: 'string',
        description: 'Symbol name',
      },
      file_path: {
        type: 'string',
        description: 'Compatibility alias for file',
      },
      symbol_name: {
        type: 'string',
        description: 'Compatibility alias for symbol',
      },
      symbol_kind: {
        type: 'string',
        description: 'The kind of symbol (function, class, variable, method, etc.)',
      },
      include_declaration: {
        type: 'boolean',
        description: 'Whether to include the declaration',
        default: true,
      },
    },
    anyOf: [{ required: ['file', 'symbol'] }, { required: ['file_path', 'symbol_name'] }],
  },
  handler: async (args, client) => {
    const {
      file,
      symbol,
      file_path,
      symbol_name,
      symbol_kind,
      include_declaration = true,
    } = args as {
      file?: string;
      symbol?: string;
      file_path?: string;
      symbol_name?: string;
      symbol_kind?: string;
      include_declaration?: boolean;
    };
    const selectedFile = file ?? file_path;
    const selectedSymbol = symbol ?? symbol_name;
    if (!selectedFile || !selectedSymbol) {
      return errorResult(
        'find_references requires file and symbol. Compatibility aliases: file_path and symbol_name.'
      );
    }
    const absolutePath = resolvePath(selectedFile);

    const result = await client.findSymbolsByName(absolutePath, selectedSymbol, symbol_kind);
    const { matches: symbolMatches, warning } = result;

    if (symbolMatches.length === 0) {
      return textResult(
        withWarning(
          warning,
          `No symbols found with name "${selectedSymbol}"${symbol_kind ? ` and kind "${symbol_kind}"` : ''} in ${selectedFile}. Please verify the symbol name and ensure the language server is properly configured.`
        )
      );
    }

    const results: string[] = [];
    const queries: Array<Record<string, unknown>> = [];
    const symbolsByFile = new Map<
      string,
      Promise<DocumentSymbol[] | SymbolInformation[] | undefined>
    >();
    for (const match of symbolMatches) {
      try {
        const locations = await client.findReferences(
          absolutePath,
          match.position,
          include_declaration
        );

        if (locations.length > 0) {
          const references = await enrichReferences(locations, client, symbolsByFile);
          const locationResults = references.map(formatEnrichedReference).join('\n');
          results.push(
            `Results for ${match.name} (${client.symbolKindToString(match.kind)}) at ${selectedFile}:${match.position.line + 1}:${match.position.character + 1}:\n${locationResults}`
          );
          queries.push({
            symbol: {
              name: match.name,
              kind: client.symbolKindToString(match.kind),
              file_path: absolutePath,
              line: match.position.line + 1,
              character: match.position.character + 1,
            },
            reference_count: references.length,
            references,
          });
        }
      } catch (_error) {
        // Continue trying other symbols if one fails
      }
    }

    if (results.length === 0) {
      return textResult(
        withWarning(
          warning,
          `Found ${symbolMatches.length} symbol(s) but no references could be retrieved. Please ensure the language server is properly configured.`
        )
      );
    }

    return structuredResult(withWarning(warning, results.join('\n\n')), {
      version: 1,
      operation: 'find_references',
      status: 'ok',
      authority: 'language-server',
      include_declaration,
      ...(warning ? { warning } : {}),
      queries,
    });
  },
};

export const findImplementationTool: ToolDefinition = {
  name: 'find_implementation',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Find implementations of an interface or abstract method. Returns locations of all implementations.',
  inputSchema: {
    type: 'object',
    properties: {
      file_path: {
        type: 'string',
        description: 'The path to the file',
      },
      line: {
        type: 'number',
        description: 'The line number (1-indexed)',
      },
      character: {
        type: 'number',
        description: 'The character position in the line (1-indexed)',
      },
    },
    required: ['file_path', 'line', 'character'],
  },
  handler: async (args, client) => {
    const { file_path, line, character } = args as {
      file_path: string;
      line: number;
      character: number;
    };
    const absolutePath = resolvePath(file_path);

    try {
      const locations = await client.findImplementation(absolutePath, {
        line: line - 1,
        character: character - 1,
      });

      if (locations.length === 0) {
        return textResult(`No implementations found at ${file_path}:${line}:${character}`);
      }

      const locationList = formatLocations(locations);

      return textResult(`Found ${locations.length} implementation(s):\n\n${locationList}`);
    } catch (error) {
      return textResult(
        `Error finding implementations: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const navigationTools: ToolDefinition[] = [
  findDefinitionTool,
  findReferencesTool,
  findImplementationTool,
];
