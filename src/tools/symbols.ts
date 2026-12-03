import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { LSPClient } from '../lsp-client.js';
import { updateMcpRequestPhase } from '../mcp-request-context.js';
import { SemanticRequestError, semanticScheduler } from '../semantic-scheduler.js';
import { displayUri, pathToUri } from '../utils.js';
import { errorResult, resolvePath, structuredResult, textResult } from './helpers.js';
import { type EnrichedReference, enrichReferences } from './navigation.js';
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

type SourcePosition = { line: number; character: number };
type SourceRange = { start: SourcePosition; end: SourcePosition };
type SourceAnchor = {
  file: string;
  source_sha256: string;
  owner: string;
  range: SourceRange;
  selection_range?: SourceRange;
};

type WorkspaceSymbolOutcome = {
  workspace_root: string;
  status: 'ok' | 'timeout' | 'error';
  symbol_count?: number;
  exact_count?: number;
  reason?: string;
};

type WorkspaceSelection = {
  strategy: 'source-root-shortlist' | 'metadata-incomplete-refusal' | 'shortlist-limit-refusal';
  metadata_complete: boolean;
  configured_root_count: number;
  candidate_roots: string[];
  candidate_files: string[];
};

const MAX_WORKSPACE_SHORTLIST = 4;

/** INTENT: CCLSP-RESOLUTION-001 */
function unboundedWorkspaceSelectionRefusal({
  qualifiedVar,
  requestedRoot,
  selection,
  errorType,
}: {
  qualifiedVar: string;
  requestedRoot: string;
  selection: WorkspaceSelection;
  errorType: 'semantic-workspace-metadata-incomplete' | 'semantic-workspace-shortlist-too-large';
}): ToolResult {
  return {
    ...structuredResult(
      `resolve_var_surface refused: ${errorType}. No workspace language server was started.`,
      {
        version: 3,
        operation: 'resolve_var_surface',
        status: 'refused',
        authority: 'workspace-metadata',
        error_type: errorType,
        source_unchanged: true,
        requested_var: qualifiedVar,
        requested_workspace_root: requestedRoot,
        workspace_selection: selection,
        workspace_outcomes: [],
        candidates: [],
        next_action: 'refresh_workspace_metadata',
        next_call: null,
        remedy:
          'Run clj-surgeon up for the requested CWD to publish complete source-root metadata, then retry the same request once.',
      }
    ),
    isError: true,
  };
}

function containsPath(root: string, filePath: string): boolean {
  const relativePath = relative(root, filePath);
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
}

function authoritativeRoot(filePath: string, workspaceRoots: string[]): string | undefined {
  return workspaceRoots
    .filter((root) => containsPath(root, filePath))
    .sort((left, right) => right.length - left.length)[0];
}

function workspaceResolutionRefusal({
  qualifiedVar,
  requestedRoot,
  outcomes,
  candidates,
  selection,
}: {
  qualifiedVar: string;
  requestedRoot: string;
  outcomes: WorkspaceSymbolOutcome[];
  candidates: Array<{
    file: string | null;
    range: SourceRange;
    queried_workspace_roots: string[];
    authoritative_workspace_root: string | null;
  }>;
  selection: WorkspaceSelection;
}): ToolResult {
  const incomplete = outcomes.filter((outcome) => outcome.status !== 'ok');
  const errorType =
    incomplete.length > 0
      ? 'semantic-workspace-search-incomplete'
      : candidates.length === 0
        ? 'semantic-var-not-found'
        : 'semantic-var-ambiguous';
  const nextAction =
    incomplete.length > 0
      ? 'retry_same_request'
      : candidates.length > 0
        ? 'inspect_candidate'
        : 'check_workspace_configuration';
  const retryArguments = {
    var: qualifiedVar,
    workspace_root: requestedRoot,
    include_declaration: true,
  };
  return {
    ...structuredResult(
      `resolve_var_surface refused: ${errorType}. Queried ${outcomes.length} configured Clojure workspace(s), found ${candidates.length} unique exact definition candidate(s), and retained every per-workspace outcome.`,
      {
        version: 3,
        operation: 'resolve_var_surface',
        status: 'refused',
        authority: 'language-server',
        error_type: errorType,
        source_unchanged: true,
        requested_var: qualifiedVar,
        requested_workspace_root: requestedRoot,
        candidate_roots: [
          ...new Set(
            candidates.flatMap((candidate) =>
              candidate.authoritative_workspace_root
                ? [candidate.authoritative_workspace_root]
                : candidate.queried_workspace_roots
            )
          ),
        ],
        candidates,
        workspace_selection: selection,
        workspace_outcomes: outcomes,
        next_action: nextAction,
        next_call:
          incomplete.length > 0 ? { tool: 'resolve_var_surface', arguments: retryArguments } : null,
        remedy:
          incomplete.length > 0
            ? 'Retry next_call once after the timed-out workspace becomes ready. Completed workspace outcomes remain evidence; do not guess a different root.'
            : candidates.length > 0
              ? 'Inspect one candidate file and owner to obtain a source_anchor, then retry resolve_var_surface with that exact anchor.'
              : 'Run clj-surgeon up for the workspace that owns this namespace, then retry the same fully qualified Var once.',
      }
    ),
    isError: true,
  };
}

function lspPhase(reason: string): string {
  return reason.match(/LSP request timeout: ([^ ]+)/)?.[1] ?? 'semantic-provider';
}

function workspaceRuntime(client: LSPClient, workspaceRoot: string | undefined) {
  if (!workspaceRoot) return undefined;
  return client
    .getConfigStatus()
    .workspaces.find((workspace) => workspace.workspace_root === workspaceRoot);
}

function semanticProviderRefusal({
  client,
  qualifiedVar,
  workspaceRoot,
  reason,
  startedAt,
  sourceAnchor,
  recovery,
}: {
  client: LSPClient;
  qualifiedVar: string;
  workspaceRoot?: string;
  reason: string;
  startedAt: number;
  sourceAnchor?: SourceAnchor;
  recovery?: Record<string, unknown>;
}): ToolResult {
  const runtime = workspaceRuntime(client, workspaceRoot);
  const providerState = runtime?.initialization_state ?? 'warming';
  const retryArguments = {
    var: qualifiedVar,
    ...(workspaceRoot ? { workspace_root: workspaceRoot } : {}),
    include_declaration: true,
    ...(sourceAnchor ? { source_anchor: sourceAnchor } : {}),
  };
  const nextAction = sourceAnchor ? 'retry_same_request' : 'retry_with_source_anchor';
  return {
    ...structuredResult(
      `resolve_var_surface refused: semantic-provider-timeout during ${lspPhase(reason)}. ${sourceAnchor ? 'The exact source anchor was retained; retry the same request after recovery.' : 'Inspect the exact owner, then retry with its source_anchor.'}`,
      {
        version: 3,
        operation: 'resolve_var_surface',
        status: 'refused',
        authority: 'language-server',
        error_type: 'semantic-provider-timeout',
        source_unchanged: true,
        requested_var: qualifiedVar,
        workspace_root: workspaceRoot ?? null,
        failed_lsp_phase: lspPhase(reason),
        reason,
        elapsed_ms: Date.now() - startedAt,
        lsp_session: runtime?.lsp_session ?? null,
        child_pid: runtime?.child_pid ?? null,
        recovery_attempted: Boolean(recovery),
        recovery_result: recovery ?? null,
        retained_definition_evidence: sourceAnchor ?? null,
        next_action: nextAction,
        next_call: sourceAnchor ? { tool: 'resolve_var_surface', arguments: retryArguments } : null,
        remedy: sourceAnchor
          ? 'Retry next_call once. If it refuses again, use explicit clj-kondo resolved analysis.'
          : 'Call inspect_clojure for the exact file and owner, then retry resolve_var_surface with the returned source_anchor.',
      }
    ),
    isError: true,
  };
}

function semanticProviderWarming({
  client,
  qualifiedVar,
  workspaceRoot,
  reason,
  startedAt,
  sourceAnchor,
}: {
  client: LSPClient;
  qualifiedVar: string;
  workspaceRoot: string;
  reason: string;
  startedAt: number;
  sourceAnchor: SourceAnchor;
}): ToolResult {
  const runtime = workspaceRuntime(client, workspaceRoot);
  const providerState = runtime?.initialization_state ?? 'warming';
  const retryArguments = {
    var: qualifiedVar,
    workspace_root: workspaceRoot,
    include_declaration: true,
    source_anchor: sourceAnchor,
  };
  return {
    ...structuredResult(
      'resolve_var_surface is waiting for the workspace language server to finish initializing. The shared initialization remains active; do not restart it.',
      {
        version: 3,
        operation: 'resolve_var_surface',
        status: 'warming',
        provider_state: providerState,
        authority: 'language-server',
        error_type: 'semantic-provider-warming',
        source_unchanged: true,
        requested_var: qualifiedVar,
        workspace_root: workspaceRoot,
        reason,
        elapsed_ms: Date.now() - startedAt,
        lsp_session: runtime?.lsp_session ?? null,
        child_pid: runtime?.child_pid ?? null,
        initialization_started_at: runtime?.started_at ?? null,
        initialization_elapsed_ms: runtime?.initialization_elapsed_ms ?? null,
        initialization_timeout_ms: runtime?.initialization_timeout_ms ?? null,
        retained_definition_evidence: sourceAnchor,
        next_action: 'wait_for_workspace',
        next_call: { tool: 'resolve_var_surface', arguments: retryArguments },
        remedy: 'Wait for this workspace initialization to finish, then retry next_call once.',
      }
    ),
    isError: true,
  };
}

function validSourcePosition(value: unknown): value is SourcePosition {
  if (!value || typeof value !== 'object') return false;
  const position = value as Record<string, unknown>;
  return (
    Number.isInteger(position.line) &&
    (position.line as number) >= 0 &&
    Number.isInteger(position.character) &&
    (position.character as number) >= 0
  );
}

function compareSourcePositions(left: SourcePosition, right: SourcePosition): number {
  return left.line === right.line ? left.character - right.character : left.line - right.line;
}

function validSourceRange(value: unknown): value is SourceRange {
  if (!value || typeof value !== 'object') return false;
  const range = value as Record<string, unknown>;
  return (
    validSourcePosition(range.start) &&
    validSourcePosition(range.end) &&
    compareSourcePositions(range.start, range.end) <= 0
  );
}

function rangeContains(outer: SourceRange, inner: SourceRange): boolean {
  return (
    compareSourcePositions(outer.start, inner.start) <= 0 &&
    compareSourcePositions(inner.end, outer.end) <= 0
  );
}

function sourceTextAtRange(source: string, range: SourceRange): string | undefined {
  if (range.start.line !== range.end.line) return undefined;
  const line = source.split('\n')[range.start.line];
  if (
    line === undefined ||
    range.start.character > line.length ||
    range.end.character > line.length
  ) {
    return undefined;
  }
  return line.slice(range.start.character, range.end.character);
}

function validSourceAnchor(value: unknown): value is SourceAnchor {
  if (!value || typeof value !== 'object') return false;
  const anchor = value as Record<string, unknown>;
  return (
    typeof anchor.file === 'string' &&
    anchor.file.length > 0 &&
    !isAbsolute(anchor.file) &&
    typeof anchor.source_sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(anchor.source_sha256) &&
    typeof anchor.owner === 'string' &&
    anchor.owner.length > 0 &&
    validSourceRange(anchor.range) &&
    (anchor.selection_range === undefined || validSourceRange(anchor.selection_range))
  );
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

const resolveVarSurfaceToolBase: ToolDefinition = {
  name: 'resolve_var_surface',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Resolve one fully qualified Clojure Var to its exact definition and all language-server references. Version 3 binds every location to one LSP session and exact source hash. Owner status is found or unresolved so an exact-source consumer can safely resolve project macros.',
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
      workspace_root: {
        type: 'string',
        description:
          'Optional existing absolute workspace root. It anchors symbol resolution to the deepest configured LSP root.',
      },
      source_anchor: {
        type: 'object',
        additionalProperties: false,
        description:
          'Optional exact-source definition anchor. When present, cclsp verifies and synchronizes these bytes before any semantic range query.',
        properties: {
          file: {
            type: 'string',
            description: 'Project-relative Clojure source file.',
          },
          source_sha256: {
            type: 'string',
            pattern: '^[0-9a-f]{64}$',
            description: 'SHA-256 of the exact source bytes read by the caller.',
          },
          owner: {
            type: 'string',
            description: 'Exact named top-level owner. Must equal the Var name.',
          },
          range: {
            type: 'object',
            additionalProperties: false,
            properties: {
              start: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  line: { type: 'integer', minimum: 0 },
                  character: { type: 'integer', minimum: 0 },
                },
                required: ['line', 'character'],
              },
              end: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  line: { type: 'integer', minimum: 0 },
                  character: { type: 'integer', minimum: 0 },
                },
                required: ['line', 'character'],
              },
            },
            required: ['start', 'end'],
          },
          selection_range: {
            type: 'object',
            additionalProperties: false,
            description:
              'Optional zero-based, end-exclusive range of the exact owner-name token. A verified selection bypasses documentSymbol and addresses references directly.',
            properties: {
              start: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  line: { type: 'integer', minimum: 0 },
                  character: { type: 'integer', minimum: 0 },
                },
                required: ['line', 'character'],
              },
              end: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  line: { type: 'integer', minimum: 0 },
                  character: { type: 'integer', minimum: 0 },
                },
                required: ['line', 'character'],
              },
            },
            required: ['start', 'end'],
          },
        },
        required: ['file', 'source_sha256', 'owner', 'range'],
      },
    },
    required: ['var'],
  },
  handler: async (args, client) => {
    const startedAt = Date.now();
    const {
      var: qualifiedVar,
      include_declaration = true,
      workspace_root: requestedRoot,
      source_anchor: sourceAnchor,
    } = args as {
      var?: string;
      include_declaration?: boolean;
      workspace_root?: string;
      source_anchor?: unknown;
    };
    if (!qualifiedVar || !qualifiedVar.includes('/')) {
      return errorResult(
        'resolve_var_surface requires a fully qualified Clojure Var: namespace/name'
      );
    }

    let workspaceRoot: string | undefined;
    if (requestedRoot !== undefined) {
      if (typeof requestedRoot !== 'string' || !isAbsolute(requestedRoot)) {
        return errorResult('resolve_var_surface workspace_root must be an absolute directory');
      }
      try {
        workspaceRoot = realpathSync(requestedRoot);
        if (!statSync(workspaceRoot).isDirectory()) {
          return errorResult('resolve_var_surface workspace_root must be an existing directory');
        }
      } catch {
        return errorResult('resolve_var_surface workspace_root must be an existing directory');
      }
    }

    if (sourceAnchor !== undefined && !workspaceRoot) {
      return errorResult('resolve_var_surface source_anchor requires workspace_root');
    }
    if (sourceAnchor !== undefined && !validSourceAnchor(sourceAnchor)) {
      return errorResult('resolve_var_surface source_anchor is invalid');
    }

    const namespaceName = qualifiedVar.slice(0, qualifiedVar.lastIndexOf('/'));
    const namespaceSuffix = namespaceName.replaceAll('-', '_').replaceAll('.', '/');
    const symbolName = qualifiedVar.slice(qualifiedVar.lastIndexOf('/') + 1);
    const exactSymbols = (symbols: Awaited<ReturnType<typeof client.workspaceSymbol>>) =>
      symbols.filter((symbol) => {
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

    if (sourceAnchor) {
      if (sourceAnchor.owner !== symbolName) {
        return errorResult(
          `resolve_var_surface source-anchor-owner-mismatch: expected ${symbolName}, found ${sourceAnchor.owner}`
        );
      }

      let definitionFile: string;
      try {
        const candidate = resolve(workspaceRoot as string, sourceAnchor.file);
        definitionFile = realpathSync(candidate);
        const relativeFile = relative(workspaceRoot as string, definitionFile);
        if (relativeFile.startsWith('..') || isAbsolute(relativeFile)) {
          return errorResult(`resolve_var_surface source-anchor-path-escape: ${sourceAnchor.file}`);
        }
      } catch {
        return errorResult(
          `resolve_var_surface source-anchor-file-not-found: ${sourceAnchor.file}`
        );
      }

      const definitionBytes = readFileSync(definitionFile);
      const actualHash = createHash('sha256').update(definitionBytes).digest('hex');
      if (actualHash !== sourceAnchor.source_sha256) {
        return errorResult(
          `resolve_var_surface source-anchor-drift: ${sourceAnchor.file} expected ${sourceAnchor.source_sha256}, found ${actualHash}`
        );
      }
      if (
        sourceAnchor.selection_range &&
        !rangeContains(sourceAnchor.range, sourceAnchor.selection_range)
      ) {
        return errorResult(
          `resolve_var_surface source-anchor-selection-outside-owner: ${sourceAnchor.file}`
        );
      }
      if (sourceAnchor.selection_range) {
        const selectedText = sourceTextAtRange(
          definitionBytes.toString('utf8'),
          sourceAnchor.selection_range
        );
        if (selectedText !== sourceAnchor.owner) {
          return errorResult(
            `resolve_var_surface source-anchor-selection-token-mismatch: expected ${sourceAnchor.owner}, found ${selectedText ?? 'no source'}`
          );
        }
      }

      let semanticRecovery:
        | {
            attempted: true;
            workspace_root: string;
            reason: string;
            restarted: string[];
            workspace_recovery: Awaited<
              ReturnType<LSPClient['restartServers']>
            >['workspaceRecoveries'][number];
          }
        | undefined;
      for (let recoveryAttempt = 0; recoveryAttempt < 2; recoveryAttempt += 1) {
        try {
          let proof = await client.synchronizeSemanticFiles(definitionFile, [definitionFile]);
          let documentSymbol:
            | Awaited<ReturnType<typeof client.findSymbolsByName>>['matches'][number]
            | undefined;
          let definitionPosition = sourceAnchor.selection_range?.start;
          let definitionName = symbolName;
          let definitionKind = 'variable';
          let definitionRange = sourceAnchor.range;
          let locations = [] as Awaited<ReturnType<typeof client.findReferences>>;

          for (let attempt = 0; attempt < 3; attempt += 1) {
            const definitionProof = proof.files[definitionFile];
            if (!definitionProof || definitionProof.sourceSha256 !== sourceAnchor.source_sha256) {
              return errorResult(
                `resolve_var_surface source-anchor-drift: ${sourceAnchor.file} changed during synchronization`
              );
            }

            if (!sourceAnchor.selection_range) {
              const documentMatches = await client.findSymbolsByName(definitionFile, symbolName);
              const exactDocumentMatches = documentMatches.matches.filter(
                (match) =>
                  match.name === symbolName && rangeContains(sourceAnchor.range, match.range)
              );
              if (exactDocumentMatches.length !== 1) {
                const namedMatches = documentMatches.matches.filter(
                  (match) => match.name === symbolName
                );
                const reason =
                  namedMatches.length > 0 ? 'outside-source-anchor' : 'document-symbol-not-found';
                return errorResult(
                  `resolve_var_surface ${reason}: expected one current ${symbolName} symbol inside ${sourceAnchor.file}; found ${exactDocumentMatches.length}`
                );
              }
              documentSymbol = exactDocumentMatches[0];
              if (!documentSymbol) {
                return errorResult(`resolve_var_surface could not position ${qualifiedVar}`);
              }
              definitionPosition = documentSymbol.position;
              definitionName = documentSymbol.name;
              definitionKind = client.symbolKindToString(documentSymbol.kind);
              definitionRange = documentSymbol.range;
            }

            if (!definitionPosition) {
              return errorResult(`resolve_var_surface could not position ${qualifiedVar}`);
            }
            locations = await client.findReferences(
              definitionFile,
              definitionPosition,
              include_declaration
            );
            const locationFiles = locations.map((location) => displayUri(location.uri).filePath);
            if (locationFiles.some((filePath) => typeof filePath !== 'string')) {
              return errorResult(
                `resolve_var_surface found a non-file reference for ${qualifiedVar}`
              );
            }
            const allFiles = [definitionFile, ...(locationFiles as string[])];
            const missingFiles = allFiles.filter((filePath) => !proof.files[filePath]);
            if (missingFiles.length === 0) break;
            proof = await client.synchronizeSemanticFiles(definitionFile, allFiles);
            if (attempt === 2) {
              return errorResult(
                `resolve_var_surface reference set did not stabilize for ${qualifiedVar}`
              );
            }
          }

          if (!definitionPosition) {
            return errorResult(`resolve_var_surface could not prove ${qualifiedVar}`);
          }
          const enrichedReferences: EnrichedReference[] = sourceAnchor.selection_range
            ? locations.map((location) => {
                const resolved = displayUri(location.uri);
                return {
                  uri: location.uri,
                  ...(resolved.filePath ? { file_path: resolved.filePath } : {}),
                  scheme: resolved.scheme,
                  line: location.range.start.line + 1,
                  character: location.range.start.character + 1,
                  owner_status: 'unavailable' as const,
                };
              })
            : await enrichReferences(locations, client, new Map());
          if (enrichedReferences.some((reference) => !reference.file_path)) {
            return errorResult('resolve_var_surface could not prove a file for every reference');
          }
          await client.verifySemanticFiles(definitionFile, proof);

          const definitionProof = proof.files[definitionFile];
          if (!definitionProof) {
            return errorResult(`resolve_var_surface lost definition proof for ${qualifiedVar}`);
          }
          const definitionLocation = semanticLocation(
            pathToUri(definitionFile),
            definitionPosition.line,
            definitionPosition.character
          );
          const references = enrichedReferences.map((reference, index) => {
            const location = locations[index];
            const fileProof = reference.file_path ? proof.files[reference.file_path] : undefined;
            if (!location || !fileProof) {
              throw new Error(`resolve_var_surface lost reference proof for ${qualifiedVar}`);
            }
            return {
              ...reference,
              lsp_session: proof.lspSession,
              file: fileProof.file,
              source_sha256: fileProof.sourceSha256,
              owner_status: reference.owner ? 'found' : 'unresolved',
              owner: reference.owner?.name ?? null,
              owner_details: reference.owner ?? null,
              range: location.range,
            };
          });
          const definition = {
            name: definitionName,
            qualified_var: qualifiedVar,
            kind: definitionKind,
            container: namespaceName,
            ...definitionLocation,
            lsp_session: proof.lspSession,
            file: definitionProof.file,
            source_sha256: definitionProof.sourceSha256,
            owner_status: 'found',
            owner: definitionName,
            owner_details: {
              name: definitionName,
              kind: definitionKind,
              start_line: definitionRange.start.line + 1,
              end_line: definitionRange.end.line + 1,
            },
            range: definitionRange,
          };

          return structuredResult(
            `${semanticRecovery ? 'Recovered the unresponsive workspace LSP, then r' : 'R'}esolved ${qualifiedVar} from exact source anchor: ${formatSemanticLocation(definition)}; ${references.length} reference(s).`,
            {
              version: 3,
              operation: 'resolve_var_surface',
              status: 'ok',
              authority: 'language-server',
              resolution: 'source-anchor',
              lsp_session: proof.lspSession,
              workspace_root: workspaceRoot,
              source_anchor: sourceAnchor,
              include_declaration,
              definition,
              reference_count: references.length,
              references,
              ...(semanticRecovery ? { semantic_recovery: semanticRecovery } : {}),
            }
          );
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (reason.includes('LSP workspace initialization still in progress')) {
            return semanticProviderWarming({
              client,
              qualifiedVar,
              workspaceRoot: workspaceRoot as string,
              reason,
              startedAt,
              sourceAnchor,
            });
          }
          const recoverable =
            reason.includes('LSP request timeout: textDocument/documentSymbol') ||
            (Boolean(sourceAnchor.selection_range) &&
              reason.includes('LSP request timeout: textDocument/references'));
          if (recoveryAttempt === 0 && recoverable) {
            const recovery = await client.restartServers(undefined, workspaceRoot, reason);
            if (!recovery.success) {
              return semanticProviderRefusal({
                client,
                qualifiedVar,
                workspaceRoot,
                reason,
                startedAt,
                sourceAnchor,
                recovery: {
                  attempted: true,
                  success: false,
                  message: recovery.message,
                  restarted: recovery.restarted,
                  failed: recovery.failed,
                },
              });
            }
            const workspaceRecovery = recovery.workspaceRecoveries.find(
              (candidate) => candidate.workspace_root === workspaceRoot
            );
            if (!workspaceRecovery) {
              return semanticProviderRefusal({
                client,
                qualifiedVar,
                workspaceRoot,
                reason,
                startedAt,
                sourceAnchor,
                recovery: {
                  attempted: true,
                  success: false,
                  message: 'Recovery completed without exact workspace lifecycle evidence',
                  restarted: recovery.restarted,
                  failed: recovery.failed,
                },
              });
            }
            semanticRecovery = {
              attempted: true,
              workspace_root: workspaceRoot as string,
              reason,
              restarted: recovery.restarted,
              workspace_recovery: workspaceRecovery,
            };
            if (!workspaceRuntime(client, workspaceRoot)?.initialized) {
              return semanticProviderRefusal({
                client,
                qualifiedVar,
                workspaceRoot,
                reason,
                startedAt,
                sourceAnchor,
                recovery: {
                  ...semanticRecovery,
                  success: true,
                  ready: false,
                },
              });
            }
            continue;
          }
          if (reason.includes('LSP request timeout:')) {
            return semanticProviderRefusal({
              client,
              qualifiedVar,
              workspaceRoot,
              reason,
              startedAt,
              sourceAnchor,
              recovery: semanticRecovery,
            });
          }
          return errorResult(`resolve_var_surface proof failed: ${reason}`);
        }
      }
      return errorResult(`resolve_var_surface proof failed after recovery for ${qualifiedVar}`);
    }

    let definitionSymbol: Awaited<ReturnType<typeof client.workspaceSymbol>>[number] | undefined;
    let workspaceSearch:
      | {
          requested_workspace_root: string;
          authoritative_workspace_root: string;
          outcomes: WorkspaceSymbolOutcome[];
          selection: WorkspaceSelection;
        }
      | undefined;
    if (workspaceRoot) {
      const configuredRoots = client.configuredWorkspaceRootsForExtension('clj');
      const namespaceCandidates = client.configuredWorkspaceCandidatesForNamespace(
        'clj',
        namespaceSuffix
      );
      if (!namespaceCandidates.metadata_complete) {
        return unboundedWorkspaceSelectionRefusal({
          qualifiedVar,
          requestedRoot: workspaceRoot,
          errorType: 'semantic-workspace-metadata-incomplete',
          selection: {
            strategy: 'metadata-incomplete-refusal',
            metadata_complete: false,
            configured_root_count: namespaceCandidates.configured_root_count,
            candidate_roots: namespaceCandidates.roots,
            candidate_files: namespaceCandidates.files,
          },
        });
      }
      if (namespaceCandidates.roots.length > MAX_WORKSPACE_SHORTLIST) {
        return unboundedWorkspaceSelectionRefusal({
          qualifiedVar,
          requestedRoot: workspaceRoot,
          errorType: 'semantic-workspace-shortlist-too-large',
          selection: {
            strategy: 'shortlist-limit-refusal',
            metadata_complete: true,
            configured_root_count: namespaceCandidates.configured_root_count,
            candidate_roots: namespaceCandidates.roots,
            candidate_files: namespaceCandidates.files,
          },
        });
      }
      const queryRoots = namespaceCandidates.roots;
      const selection = {
        strategy: 'source-root-shortlist' as const,
        metadata_complete: namespaceCandidates.metadata_complete,
        configured_root_count: namespaceCandidates.configured_root_count,
        candidate_roots: namespaceCandidates.roots,
        candidate_files: namespaceCandidates.files,
      };
      const queried = await Promise.all(
        queryRoots.map(async (root) => {
          try {
            const symbols = await client.workspaceSymbolForFile(
              join(root, '.clj-surgeon-workspace-anchor.clj'),
              symbolName
            );
            const exact = exactSymbols(symbols);
            return {
              outcome: {
                workspace_root: root,
                status: 'ok' as const,
                symbol_count: symbols.length,
                exact_count: exact.length,
              },
              exact,
            };
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return {
              outcome: {
                workspace_root: root,
                status: reason.includes('LSP request timeout:')
                  ? ('timeout' as const)
                  : ('error' as const),
                reason,
              },
              exact: [] as Awaited<ReturnType<typeof client.workspaceSymbol>>,
            };
          }
        })
      );
      const candidateMap = new Map<
        string,
        {
          symbol: Awaited<ReturnType<typeof client.workspaceSymbol>>[number];
          queriedRoots: Set<string>;
        }
      >();
      for (const result of queried) {
        for (const symbol of result.exact) {
          const range = symbol.location.range;
          const key = `${symbol.location.uri}:${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
          const existing = candidateMap.get(key);
          if (existing) {
            existing.queriedRoots.add(result.outcome.workspace_root);
          } else {
            candidateMap.set(key, {
              symbol,
              queriedRoots: new Set([result.outcome.workspace_root]),
            });
          }
        }
      }
      const outcomes = queried.map((result) => result.outcome);
      const candidates = [...candidateMap.values()].map(({ symbol, queriedRoots }) => {
        const displayedFile = displayUri(symbol.location.uri).filePath ?? null;
        let filePath = displayedFile;
        if (displayedFile) {
          try {
            filePath = realpathSync(displayedFile);
          } catch {
            filePath = resolve(displayedFile);
          }
        }
        return {
          symbol,
          file: filePath,
          range: symbol.location.range,
          queried_workspace_roots: [...queriedRoots].sort(),
          authoritative_workspace_root: filePath
            ? (authoritativeRoot(filePath, configuredRoots) ?? null)
            : null,
        };
      });
      if (candidates.length !== 1 || outcomes.some((outcome) => outcome.status !== 'ok')) {
        return workspaceResolutionRefusal({
          qualifiedVar,
          requestedRoot: workspaceRoot,
          outcomes,
          candidates: candidates.map(({ symbol: _symbol, ...candidate }) => candidate),
          selection,
        });
      }
      const candidate = candidates[0];
      if (!candidate?.authoritative_workspace_root) {
        return errorResult(
          `resolve_var_surface could not bind ${qualifiedVar} to one configured workspace root`
        );
      }
      definitionSymbol = candidate.symbol;
      workspaceSearch = {
        requested_workspace_root: workspaceRoot,
        authoritative_workspace_root: candidate.authoritative_workspace_root,
        outcomes,
        selection,
      };
    } else {
      let symbols: Awaited<ReturnType<typeof client.workspaceSymbol>>;
      try {
        symbols = await client.workspaceSymbol(symbolName);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (reason.includes('LSP request timeout:')) {
          return semanticProviderRefusal({
            client,
            qualifiedVar,
            workspaceRoot,
            reason,
            startedAt,
          });
        }
        throw error;
      }
      const exact = exactSymbols(symbols);
      if (exact.length !== 1) {
        return errorResult(
          `resolve_var_surface expected exactly one workspace symbol for ${qualifiedVar}; found ${exact.length}`
        );
      }
      [definitionSymbol] = exact;
    }

    if (!definitionSymbol) {
      return errorResult(`resolve_var_surface could not resolve ${qualifiedVar}`);
    }
    const workspaceLocation = semanticLocation(
      definitionSymbol.location.uri,
      definitionSymbol.location.range.start.line,
      definitionSymbol.location.range.start.character
    );
    const displayedDefinitionFile = workspaceLocation.file_path;
    if (typeof displayedDefinitionFile !== 'string') {
      return errorResult(
        `resolve_var_surface cannot read non-file definition ${definitionSymbol.location.uri}`
      );
    }
    let definitionFile = displayedDefinitionFile;
    try {
      definitionFile = realpathSync(displayedDefinitionFile);
    } catch {
      definitionFile = resolve(displayedDefinitionFile);
    }

    try {
      let proof = await client.synchronizeSemanticFiles(definitionFile, [definitionFile]);
      let provenDefinitionSymbol = definitionSymbol;
      let documentSymbol:
        | Awaited<ReturnType<typeof client.findSymbolsByName>>['matches'][number]
        | undefined;
      let locations = [] as Awaited<ReturnType<typeof client.findReferences>>;

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const synchronizedSymbols = exactSymbols(
          await client.workspaceSymbolForFile(definitionFile, symbolName)
        );
        if (synchronizedSymbols.length !== 1) {
          return errorResult(
            `resolve_var_surface expected one synchronized workspace symbol for ${qualifiedVar}; found ${synchronizedSymbols.length}`
          );
        }
        const [candidateDefinition] = synchronizedSymbols;
        const candidateFile = candidateDefinition
          ? semanticLocation(
              candidateDefinition.location.uri,
              candidateDefinition.location.range.start.line,
              candidateDefinition.location.range.start.character
            ).file_path
          : undefined;
        if (!candidateDefinition || candidateFile !== definitionFile) {
          return errorResult(
            `resolve_var_surface definition changed while proving ${qualifiedVar}`
          );
        }
        provenDefinitionSymbol = candidateDefinition;

        const documentMatches = await client.findSymbolsByName(definitionFile, symbolName);
        const exactDocumentMatches = documentMatches.matches.filter(
          (match) => match.name === symbolName
        );
        if (exactDocumentMatches.length !== 1) {
          return errorResult(
            `resolve_var_surface expected one document symbol for ${qualifiedVar}; found ${exactDocumentMatches.length}`
          );
        }
        const candidateDocument = exactDocumentMatches[0];
        if (!candidateDocument) {
          return errorResult(`resolve_var_surface could not position ${qualifiedVar}`);
        }
        documentSymbol = candidateDocument;
        locations = await client.findReferences(
          definitionFile,
          documentSymbol.position,
          include_declaration
        );

        const locationFiles = locations.map((location) => displayUri(location.uri).filePath);
        if (locationFiles.some((filePath) => typeof filePath !== 'string')) {
          return errorResult(`resolve_var_surface found a non-file reference for ${qualifiedVar}`);
        }
        const allFiles = [definitionFile, ...(locationFiles as string[])];
        const missingFiles = allFiles.filter((filePath) => !proof.files[filePath]);
        if (missingFiles.length === 0) break;
        proof = await client.synchronizeSemanticFiles(definitionFile, allFiles);
        if (attempt === 2) {
          return errorResult(
            `resolve_var_surface reference set did not stabilize for ${qualifiedVar}`
          );
        }
      }

      const enrichedReferences = await enrichReferences(locations, client, new Map());
      if (!documentSymbol) {
        return errorResult(`resolve_var_surface could not prove ${qualifiedVar}`);
      }
      if (enrichedReferences.some((reference) => !reference.file_path)) {
        return errorResult('resolve_var_surface could not prove a file for every reference');
      }
      await client.verifySemanticFiles(definitionFile, proof);

      const definitionProof = proof.files[definitionFile];
      if (!definitionProof) {
        return errorResult(`resolve_var_surface lost definition proof for ${qualifiedVar}`);
      }
      const definitionLocation = semanticLocation(
        pathToUri(definitionFile),
        provenDefinitionSymbol.location.range.start.line,
        provenDefinitionSymbol.location.range.start.character
      );
      const references = enrichedReferences.map((reference, index) => {
        const location = locations[index];
        const fileProof = reference.file_path ? proof.files[reference.file_path] : undefined;
        if (!location || !fileProof) {
          throw new Error(`resolve_var_surface lost reference proof for ${qualifiedVar}`);
        }
        return {
          ...reference,
          lsp_session: proof.lspSession,
          file: fileProof.file,
          source_sha256: fileProof.sourceSha256,
          owner_status: reference.owner ? 'found' : 'unresolved',
          owner: reference.owner?.name ?? null,
          owner_details: reference.owner ?? null,
          range: location.range,
        };
      });
      const definition = {
        name: provenDefinitionSymbol.name,
        qualified_var: qualifiedVar,
        kind: client.symbolKindToString(documentSymbol.kind),
        container: provenDefinitionSymbol.containerName,
        ...definitionLocation,
        lsp_session: proof.lspSession,
        file: definitionProof.file,
        source_sha256: definitionProof.sourceSha256,
        owner_status: 'found',
        owner: documentSymbol.name,
        owner_details: {
          name: documentSymbol.name,
          kind: client.symbolKindToString(documentSymbol.kind),
          start_line: documentSymbol.range.start.line + 1,
          end_line: documentSymbol.range.end.line + 1,
        },
        range: provenDefinitionSymbol.location.range,
      };

      return structuredResult(
        `Resolved ${qualifiedVar}: ${formatSemanticLocation(definition)}; ${references.length} reference(s).`,
        {
          version: 3,
          operation: 'resolve_var_surface',
          status: 'ok',
          authority: 'language-server',
          lsp_session: proof.lspSession,
          ...(workspaceSearch
            ? {
                workspace_root: workspaceSearch.authoritative_workspace_root,
                requested_workspace_root: workspaceSearch.requested_workspace_root,
                authoritative_workspace_root: workspaceSearch.authoritative_workspace_root,
                workspace_search: {
                  selection: workspaceSearch.selection,
                  outcomes: workspaceSearch.outcomes,
                },
              }
            : workspaceRoot
              ? { workspace_root: workspaceRoot }
              : {}),
          include_declaration,
          definition,
          reference_count: references.length,
          references,
        }
      );
    } catch (error) {
      return errorResult(
        `resolve_var_surface proof failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  },
};

export const resolveVarSurfaceTool: ToolDefinition = {
  ...resolveVarSurfaceToolBase,
  handler: async (args, client) => {
    const requestedRoot = args.workspace_root;
    const workspaceRoot =
      typeof requestedRoot === 'string' && isAbsolute(requestedRoot)
        ? resolve(requestedRoot)
        : '<unscoped>';
    const label = typeof args.var === 'string' ? args.var : 'invalid-resolve-var-surface-request';
    try {
      updateMcpRequestPhase('semantic-queue');
      return await semanticScheduler.run(workspaceRoot, label, () => {
        updateMcpRequestPhase('semantic-execution');
        return resolveVarSurfaceToolBase.handler(args, client);
      });
    } catch (error) {
      if (error instanceof SemanticRequestError) {
        return {
          ...structuredResult(
            `resolve_var_surface refused: ${error.code}. Retry after the named workspace queue drains.`,
            {
              version: 1,
              operation: 'resolve_var_surface',
              status: 'refused',
              error_type: error.code,
              source_unchanged: true,
              ...error.details,
            }
          ),
          isError: true,
        };
      }
      throw error;
    }
  },
};

export const resolveVarSurfacesTool: ToolDefinition = {
  name: 'resolve_var_surfaces',
  annotations: READ_ONLY_TOOL_ANNOTATIONS,
  description:
    'Resolve up to four related fully qualified Clojure Vars as one bounded semantic audit. Every subject requires the exact source_anchor returned by inspect_clojure. Results preserve each complete surface or typed refusal in input order.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      workspace_root: {
        type: 'string',
        description: 'Existing absolute workspace root shared by every subject.',
      },
      include_declaration: {
        type: 'boolean',
        description: 'Whether references include each declaration.',
        default: true,
      },
      subjects: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            var: {
              type: 'string',
              description: 'Fully qualified Clojure Var.',
            },
            source_anchor: {
              type: 'object',
              additionalProperties: false,
              properties: {
                file: { type: 'string' },
                source_sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
                owner: { type: 'string' },
                range: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    start: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        line: { type: 'integer', minimum: 0 },
                        character: { type: 'integer', minimum: 0 },
                      },
                      required: ['line', 'character'],
                    },
                    end: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        line: { type: 'integer', minimum: 0 },
                        character: { type: 'integer', minimum: 0 },
                      },
                      required: ['line', 'character'],
                    },
                  },
                  required: ['start', 'end'],
                },
                selection_range: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    start: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        line: { type: 'integer', minimum: 0 },
                        character: { type: 'integer', minimum: 0 },
                      },
                      required: ['line', 'character'],
                    },
                    end: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        line: { type: 'integer', minimum: 0 },
                        character: { type: 'integer', minimum: 0 },
                      },
                      required: ['line', 'character'],
                    },
                  },
                  required: ['start', 'end'],
                },
              },
              required: ['file', 'source_sha256', 'owner', 'range'],
            },
          },
          required: ['var', 'source_anchor'],
        },
      },
    },
    required: ['workspace_root', 'subjects'],
  },
  handler: async (args, client) => {
    const requestedRoot = args.workspace_root;
    const subjects = Array.isArray(args.subjects) ? args.subjects : [];
    if (
      typeof requestedRoot !== 'string' ||
      !isAbsolute(requestedRoot) ||
      subjects.length < 1 ||
      subjects.length > 4
    ) {
      return errorResult(
        'resolve_var_surfaces requires an absolute workspace_root and one to four anchored subjects'
      );
    }
    const workspaceRoot = resolve(requestedRoot);
    const includeDeclaration = args.include_declaration !== false;
    try {
      updateMcpRequestPhase('semantic-queue');
      return await semanticScheduler.run(
        workspaceRoot,
        `resolve-var-surfaces[${subjects.length}]`,
        async () => {
          updateMcpRequestPhase('semantic-execution');
          const outcomes: Record<string, unknown>[] = [];
          for (const subject of subjects) {
            const request = subject as Record<string, unknown>;
            const result = await resolveVarSurfaceToolBase.handler(
              {
                var: request.var,
                source_anchor: request.source_anchor,
                workspace_root: workspaceRoot,
                include_declaration: includeDeclaration,
              },
              client
            );
            outcomes.push(
              result.structuredContent ?? {
                operation: 'resolve_var_surface',
                status: 'error',
                requested_var: request.var,
                diagnostic: result.content[0]?.text ?? 'No diagnostic returned',
              }
            );
          }
          const resolvedCount = outcomes.filter((outcome) => outcome.status === 'ok').length;
          const refusedCount = outcomes.length - resolvedCount;
          const status = refusedCount === 0 ? 'ok' : resolvedCount === 0 ? 'refused' : 'partial';
          return {
            ...structuredResult(
              `Resolved ${resolvedCount}/${outcomes.length} related Var surface(s) from exact source anchors${refusedCount > 0 ? `; ${refusedCount} retained typed refusal(s)` : ''}.`,
              {
                version: 1,
                operation: 'resolve_var_surfaces',
                status,
                authority: 'language-server',
                workspace_root: workspaceRoot,
                include_declaration: includeDeclaration,
                outcome_count: outcomes.length,
                resolved_count: resolvedCount,
                refused_count: refusedCount,
                outcomes,
              }
            ),
            ...(status === 'refused' ? { isError: true } : {}),
          };
        }
      );
    } catch (error) {
      if (error instanceof SemanticRequestError) {
        return {
          ...structuredResult(`resolve_var_surfaces refused: ${error.code}.`, {
            version: 1,
            operation: 'resolve_var_surfaces',
            status: 'refused',
            error_type: error.code,
            source_unchanged: true,
            ...error.details,
          }),
          isError: true,
        };
      }
      throw error;
    }
  },
};

export const symbolTools: ToolDefinition[] = [
  findWorkspaceSymbolsTool,
  prepareCallHierarchyTool,
  getIncomingCallsTool,
  getOutgoingCallsTool,
  resolveVarSurfaceTool,
  resolveVarSurfacesTool,
];
