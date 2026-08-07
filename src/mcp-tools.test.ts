import { beforeEach, describe, expect, it, jest } from 'bun:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { LSPClient } from './lsp-client.js';
import { findDefinitionTool, findReferencesTool } from './tools/navigation.js';
import { renameSymbolTool } from './tools/refactoring.js';
import { getOutgoingCallsTool, resolveVarSurfaceTool } from './tools/symbols.js';
import { pathToUri, uriToPath } from './utils.js';

// Platform-neutral absolute paths for test fixtures
const SRC_IMPL = join(tmpdir(), 'src', 'impl.ts');
const SRC_CLASSES = join(tmpdir(), 'src', 'classes.ts');
const SRC_TEST = join(tmpdir(), 'src', 'test.ts');
const SRC_OTHER = join(tmpdir(), 'src', 'other.ts');

type MockLSPClient = {
  findSymbolsByName: ReturnType<typeof jest.fn>;
  findDefinition: ReturnType<typeof jest.fn>;
  findReferences: ReturnType<typeof jest.fn>;
  documentSymbols: ReturnType<typeof jest.fn>;
  prepareCallHierarchy: ReturnType<typeof jest.fn>;
  outgoingCalls: ReturnType<typeof jest.fn>;
  renameSymbol: ReturnType<typeof jest.fn>;
  symbolKindToString: ReturnType<typeof jest.fn>;
  syncFileContent: ReturnType<typeof jest.fn>;
  workspaceSymbol: ReturnType<typeof jest.fn>;
};

function createMockClient(): MockLSPClient {
  return {
    findSymbolsByName: jest.fn(),
    findDefinition: jest.fn(),
    findReferences: jest.fn(),
    documentSymbols: jest.fn().mockResolvedValue([]),
    prepareCallHierarchy: jest.fn(),
    outgoingCalls: jest.fn(),
    renameSymbol: jest.fn(),
    symbolKindToString: jest.fn((kind: number) => {
      const kindMap: Record<number, string> = {
        5: 'class',
        6: 'method',
        12: 'function',
        13: 'variable',
      };
      return kindMap[kind] || 'unknown';
    }),
    syncFileContent: jest.fn().mockResolvedValue(undefined),
    workspaceSymbol: jest.fn(),
  };
}

function asClient(mock: MockLSPClient): LSPClient {
  return mock as unknown as LSPClient;
}

describe('MCP Tool Handlers', () => {
  let mockClient: MockLSPClient;

  beforeEach(() => {
    mockClient = createMockClient();
  });

  describe('resolve_var_surface', () => {
    it('resolves one fully qualified Var directly to owner-enriched references', async () => {
      mockClient.workspaceSymbol.mockResolvedValue([
        {
          name: 'target',
          containerName: 'sample.core',
          kind: 12,
          location: {
            uri: pathToUri(SRC_IMPL),
            range: {
              start: { line: 4, character: 6 },
              end: { line: 4, character: 12 },
            },
          },
        },
      ]);
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'target',
            kind: 12,
            position: { line: 4, character: 6 },
            range: { start: { line: 4, character: 0 }, end: { line: 6, character: 1 } },
          },
        ],
      });
      mockClient.findReferences.mockResolvedValue([
        {
          uri: pathToUri(SRC_OTHER),
          range: {
            start: { line: 9, character: 3 },
            end: { line: 9, character: 9 },
          },
        },
      ]);
      mockClient.documentSymbols.mockResolvedValue([
        {
          name: 'caller',
          kind: 12,
          range: {
            start: { line: 7, character: 0 },
            end: { line: 12, character: 20 },
          },
          selectionRange: {
            start: { line: 7, character: 6 },
            end: { line: 7, character: 12 },
          },
        },
      ]);

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.core/target' },
        asClient(mockClient)
      );

      expect(mockClient.workspaceSymbol).toHaveBeenCalledWith('target');
      expect(mockClient.findReferences).toHaveBeenCalledWith(
        SRC_IMPL,
        { line: 4, character: 6 },
        true
      );
      expect(result.structuredContent).toMatchObject({
        operation: 'resolve_var_surface',
        definition: { qualified_var: 'sample.core/target', file_path: SRC_IMPL },
        reference_count: 1,
        references: [{ owner_status: 'found', owner: { name: 'caller' } }],
      });
    });

    it('refuses an ambiguous fully qualified Var instead of guessing', async () => {
      const symbol = {
        name: 'target',
        containerName: 'sample.core',
        kind: 12,
        location: {
          uri: pathToUri(SRC_IMPL),
          range: { start: { line: 4, character: 6 }, end: { line: 4, character: 12 } },
        },
      };
      mockClient.workspaceSymbol.mockResolvedValue([symbol, symbol]);

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.core/target' },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('expected exactly one');
      expect(mockClient.findReferences).not.toHaveBeenCalled();
    });

    it('uses the Clojure namespace file convention when LSP omits containerName', async () => {
      const clojureFile = join(tmpdir(), 'src', 'sample', 'my_core.clj');
      mockClient.workspaceSymbol.mockResolvedValue([
        {
          name: 'target',
          kind: 12,
          location: {
            uri: pathToUri(clojureFile),
            range: { start: { line: 2, character: 6 }, end: { line: 2, character: 12 } },
          },
        },
      ]);
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'target',
            kind: 12,
            position: { line: 2, character: 6 },
            range: { start: { line: 2, character: 0 }, end: { line: 4, character: 1 } },
          },
        ],
      });
      mockClient.findReferences.mockResolvedValue([]);

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.my-core/target' },
        asClient(mockClient)
      );

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        definition: { qualified_var: 'sample.my-core/target', file_path: clojureFile },
      });
    });
  });

  describe('find_definition', () => {
    it('should find definition via symbol name lookup', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'testFunction',
            kind: 12,
            position: { line: 4, character: 9 },
            range: {
              start: { line: 4, character: 0 },
              end: { line: 6, character: 1 },
            },
          },
        ],
      });

      mockClient.findDefinition.mockResolvedValue([
        {
          uri: pathToUri(SRC_IMPL),
          range: {
            start: { line: 10, character: 5 },
            end: { line: 10, character: 17 },
          },
        },
      ]);

      const result = await findDefinitionTool.handler(
        { file_path: 'test.ts', symbol_name: 'testFunction' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain(`${uriToPath(pathToUri(SRC_IMPL))}:11:6`);
      expect(result.content[0]?.text).toContain('testFunction (function)');
      expect(mockClient.findSymbolsByName).toHaveBeenCalledWith(
        resolve('test.ts'),
        'testFunction',
        undefined
      );
    });

    it('should pass symbol_kind to findSymbolsByName', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'MyClass',
            kind: 5,
            position: { line: 0, character: 6 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 10, character: 1 },
            },
          },
        ],
      });

      mockClient.findDefinition.mockResolvedValue([
        {
          uri: pathToUri(SRC_CLASSES),
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 10 },
          },
        },
      ]);

      const result = await findDefinitionTool.handler(
        { file_path: 'test.ts', symbol_name: 'MyClass', symbol_kind: 'class' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('MyClass (class)');
      expect(mockClient.findSymbolsByName).toHaveBeenCalledWith(
        resolve('test.ts'),
        'MyClass',
        'class'
      );
    });

    it('should return no-symbols message when no matches found', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({ matches: [] });

      const result = await findDefinitionTool.handler(
        { file_path: 'test.ts', symbol_name: 'nonExistent' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('No symbols found with name "nonExistent"');
      expect(mockClient.findDefinition).not.toHaveBeenCalled();
    });

    it('should include kind in no-symbols message when symbol_kind specified', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({ matches: [] });

      const result = await findDefinitionTool.handler(
        { file_path: 'test.ts', symbol_name: 'test', symbol_kind: 'class' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain(
        'No symbols found with name "test" and kind "class"'
      );
    });

    it('should propagate warning from findSymbolsByName', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'test',
            kind: 12,
            position: { line: 0, character: 9 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 2, character: 1 },
            },
          },
        ],
        warning: 'No symbols found with kind "class". Found 1 symbol(s) of other kinds: function',
      });

      mockClient.findDefinition.mockResolvedValue([
        {
          uri: pathToUri(SRC_TEST),
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 10 },
          },
        },
      ]);

      const result = await findDefinitionTool.handler(
        { file_path: 'test.ts', symbol_name: 'test', symbol_kind: 'class' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('No symbols found with kind "class"');
      expect(result.content[0]?.text).toContain(`${uriToPath(pathToUri(SRC_TEST))}:1:1`);
    });

    it('should handle findDefinition returning empty array', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'test',
            kind: 12,
            position: { line: 0, character: 0 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 10 },
            },
          },
        ],
      });

      mockClient.findDefinition.mockResolvedValue([]);

      const result = await findDefinitionTool.handler(
        { file_path: 'test.ts', symbol_name: 'test' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('no definitions could be retrieved');
    });
  });

  describe('find_references', () => {
    it('should find references via symbol name lookup', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'myVar',
            kind: 13,
            position: { line: 3, character: 6 },
            range: {
              start: { line: 3, character: 0 },
              end: { line: 3, character: 20 },
            },
          },
        ],
      });

      mockClient.findReferences.mockResolvedValue([
        {
          uri: pathToUri(SRC_TEST),
          range: {
            start: { line: 3, character: 6 },
            end: { line: 3, character: 11 },
          },
        },
        {
          uri: pathToUri(SRC_OTHER),
          range: {
            start: { line: 20, character: 3 },
            end: { line: 20, character: 8 },
          },
        },
      ]);

      const result = await findReferencesTool.handler(
        { file_path: 'test.ts', symbol_name: 'myVar' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain(`${uriToPath(pathToUri(SRC_TEST))}:4:7`);
      expect(result.content[0]?.text).toContain(`${uriToPath(pathToUri(SRC_OTHER))}:21:4`);
      expect(result.content[0]?.text).toContain('myVar (variable)');
      expect(result.structuredContent).toMatchObject({
        version: 1,
        operation: 'find_references',
        status: 'ok',
        authority: 'language-server',
        include_declaration: true,
      });
      expect(result.structuredContent?.queries).toHaveLength(1);
    });

    it('accepts the agent-native file and symbol argument names', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'myVar',
            kind: 13,
            position: { line: 3, character: 6 },
            range: {
              start: { line: 3, character: 0 },
              end: { line: 3, character: 20 },
            },
          },
        ],
      });
      mockClient.findReferences.mockResolvedValue([]);

      await findReferencesTool.handler({ file: 'test.ts', symbol: 'myVar' }, asClient(mockClient));

      expect(mockClient.findSymbolsByName).toHaveBeenCalledWith(
        resolve('test.ts'),
        'myVar',
        undefined
      );
    });

    it('returns an executable diagnostic instead of leaking a Node path error', async () => {
      const result = await findReferencesTool.handler({ file: 'test.ts' }, asClient(mockClient));

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe(
        'find_references requires file and symbol. Compatibility aliases: file_path and symbol_name.'
      );
      expect(mockClient.findSymbolsByName).not.toHaveBeenCalled();
    });

    it('adds the smallest enclosing symbol and reads each reference file once per request', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'myVar',
            kind: 13,
            position: { line: 3, character: 6 },
            range: {
              start: { line: 3, character: 0 },
              end: { line: 3, character: 20 },
            },
          },
        ],
      });
      mockClient.findReferences.mockResolvedValue([
        {
          uri: pathToUri(SRC_TEST),
          range: {
            start: { line: 8, character: 4 },
            end: { line: 8, character: 9 },
          },
        },
        {
          uri: pathToUri(SRC_TEST),
          range: {
            start: { line: 11, character: 4 },
            end: { line: 11, character: 9 },
          },
        },
      ]);
      mockClient.documentSymbols.mockResolvedValue([
        {
          name: 'outer',
          kind: 12,
          range: {
            start: { line: 5, character: 0 },
            end: { line: 15, character: 99 },
          },
          selectionRange: {
            start: { line: 5, character: 0 },
            end: { line: 5, character: 5 },
          },
          children: [
            {
              name: 'inner',
              kind: 12,
              range: {
                start: { line: 7, character: 0 },
                end: { line: 9, character: 99 },
              },
              selectionRange: {
                start: { line: 7, character: 0 },
                end: { line: 7, character: 5 },
              },
            },
          ],
        },
      ]);

      const result = await findReferencesTool.handler(
        { file_path: 'test.ts', symbol_name: 'myVar' },
        asClient(mockClient)
      );
      const queries = result.structuredContent?.queries as Array<{
        references: Array<Record<string, unknown>>;
      }>;

      expect(mockClient.documentSymbols).toHaveBeenCalledTimes(1);
      expect(queries[0]?.references).toMatchObject([
        { owner_status: 'found', owner: { name: 'inner', kind: 'function' } },
        { owner_status: 'found', owner: { name: 'outer', kind: 'function' } },
      ]);
      expect(result.content[0]?.text).toContain('— inner (function)');
      expect(result.content[0]?.text).toContain('— outer (function)');
    });

    it('shares the document-symbol cache across ambiguous symbol matches', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'shared',
            kind: 12,
            position: { line: 1, character: 1 },
            range: {
              start: { line: 1, character: 0 },
              end: { line: 2, character: 0 },
            },
          },
          {
            name: 'shared',
            kind: 12,
            position: { line: 5, character: 1 },
            range: {
              start: { line: 5, character: 0 },
              end: { line: 6, character: 0 },
            },
          },
        ],
      });
      mockClient.findReferences.mockResolvedValue([
        {
          uri: pathToUri(SRC_OTHER),
          range: {
            start: { line: 10, character: 2 },
            end: { line: 10, character: 8 },
          },
        },
      ]);
      mockClient.documentSymbols.mockResolvedValue([]);

      await findReferencesTool.handler(
        { file_path: 'test.ts', symbol_name: 'shared' },
        asClient(mockClient)
      );

      expect(mockClient.findReferences).toHaveBeenCalledTimes(2);
      expect(mockClient.documentSymbols).toHaveBeenCalledTimes(1);
    });

    it('keeps references when document-symbol enrichment is unavailable', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'myVar',
            kind: 13,
            position: { line: 3, character: 6 },
            range: {
              start: { line: 3, character: 0 },
              end: { line: 3, character: 20 },
            },
          },
        ],
      });
      mockClient.findReferences.mockResolvedValue([
        {
          uri: pathToUri(SRC_OTHER),
          range: {
            start: { line: 20, character: 3 },
            end: { line: 20, character: 8 },
          },
        },
      ]);
      mockClient.documentSymbols.mockRejectedValue(new Error('document symbols unavailable'));

      const result = await findReferencesTool.handler(
        { file_path: 'test.ts', symbol_name: 'myVar' },
        asClient(mockClient)
      );
      const queries = result.structuredContent?.queries as Array<{
        reference_count: number;
        references: Array<Record<string, unknown>>;
      }>;

      expect(queries[0]?.reference_count).toBe(1);
      expect(queries[0]?.references).toMatchObject([{ owner_status: 'unavailable' }]);
      expect(result.content[0]?.text).toContain('owner unavailable');
    });

    it('should pass include_declaration to findReferences', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'myVar',
            kind: 13,
            position: { line: 0, character: 0 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 10 },
            },
          },
        ],
      });

      mockClient.findReferences.mockResolvedValue([]);

      await findReferencesTool.handler(
        {
          file_path: 'test.ts',
          symbol_name: 'myVar',
          include_declaration: false,
        },
        asClient(mockClient)
      );

      expect(mockClient.findReferences).toHaveBeenCalledWith(
        resolve('test.ts'),
        { line: 0, character: 0 },
        false
      );
    });

    it('should default include_declaration to true', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'myVar',
            kind: 13,
            position: { line: 0, character: 0 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 10 },
            },
          },
        ],
      });

      mockClient.findReferences.mockResolvedValue([]);

      await findReferencesTool.handler(
        { file_path: 'test.ts', symbol_name: 'myVar' },
        asClient(mockClient)
      );

      expect(mockClient.findReferences).toHaveBeenCalledWith(
        resolve('test.ts'),
        { line: 0, character: 0 },
        true
      );
    });

    it('should return no-symbols message when no matches found', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({ matches: [] });

      const result = await findReferencesTool.handler(
        { file_path: 'test.ts', symbol_name: 'nonExistent' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('No symbols found with name "nonExistent"');
      expect(mockClient.findReferences).not.toHaveBeenCalled();
    });
  });

  describe('get_outgoing_calls', () => {
    it('preserves file and non-file call targets in text and structured output', async () => {
      const sourceItem = {
        name: 'handler',
        kind: 12,
        uri: pathToUri(SRC_TEST),
        range: {
          start: { line: 1, character: 0 },
          end: { line: 5, character: 1 },
        },
        selectionRange: {
          start: { line: 1, character: 5 },
          end: { line: 1, character: 12 },
        },
      };
      mockClient.prepareCallHierarchy.mockResolvedValue([sourceItem]);
      mockClient.outgoingCalls.mockResolvedValue([
        {
          to: {
            ...sourceItem,
            name: 'local-call',
            uri: pathToUri(SRC_OTHER),
          },
          fromRanges: [],
        },
        {
          to: {
            ...sourceItem,
            name: 'library-call',
            uri: 'jar:file:///tmp/library.jar!/core.clj',
          },
          fromRanges: [],
        },
      ]);

      const result = await getOutgoingCallsTool.handler(
        { file: SRC_TEST, line: 2, character: 6 },
        asClient(mockClient)
      );

      expect(mockClient.prepareCallHierarchy).toHaveBeenCalledWith(resolve(SRC_TEST), {
        line: 1,
        character: 5,
      });
      expect(result.content[0]?.text).toContain(`${SRC_OTHER}:2:6`);
      expect(result.content[0]?.text).toContain('jar:file:///tmp/library.jar!/core.clj:2:6');
      expect(result.structuredContent).toMatchObject({
        version: 1,
        operation: 'get_outgoing_calls',
        status: 'ok',
        call_count: 2,
        calls: [
          { name: 'local-call', scheme: 'file', file_path: SRC_OTHER },
          { name: 'library-call', scheme: 'jar' },
        ],
      });
    });

    it('keeps file_path as a compatibility alias', async () => {
      mockClient.prepareCallHierarchy.mockResolvedValue([]);

      await getOutgoingCallsTool.handler(
        { file_path: SRC_TEST, line: 2, character: 6 },
        asClient(mockClient)
      );

      expect(mockClient.prepareCallHierarchy).toHaveBeenCalledWith(resolve(SRC_TEST), {
        line: 1,
        character: 5,
      });
    });

    it('returns a stable diagnostic for an incomplete position', async () => {
      const result = await getOutgoingCallsTool.handler(
        { line: 2, character: 6 },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toBe(
        'get_outgoing_calls requires file, line, and character. Compatibility alias: file_path.'
      );
      expect(mockClient.prepareCallHierarchy).not.toHaveBeenCalled();
    });
  });

  describe('rename_symbol', () => {
    it('should rename single matching symbol in dry_run mode', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'oldName',
            kind: 12,
            position: { line: 5, character: 9 },
            range: {
              start: { line: 5, character: 0 },
              end: { line: 7, character: 1 },
            },
          },
        ],
      });

      mockClient.renameSymbol.mockResolvedValue({
        changes: {
          [pathToUri(SRC_TEST)]: [
            {
              range: {
                start: { line: 5, character: 9 },
                end: { line: 5, character: 16 },
              },
              newText: 'newName',
            },
          ],
        },
      });

      const result = await renameSymbolTool.handler(
        {
          file_path: 'test.ts',
          symbol_name: 'oldName',
          new_name: 'newName',
          dry_run: true,
        },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('[DRY RUN]');
      expect(result.content[0]?.text).toContain('oldName (function)');
      expect(result.content[0]?.text).toContain('"newName"');
    });

    it('should return candidate list when multiple symbols match', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'test',
            kind: 12,
            position: { line: 0, character: 9 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 2, character: 1 },
            },
          },
          {
            name: 'test',
            kind: 13,
            position: { line: 5, character: 6 },
            range: {
              start: { line: 5, character: 0 },
              end: { line: 5, character: 20 },
            },
          },
        ],
      });

      const result = await renameSymbolTool.handler(
        { file_path: 'test.ts', symbol_name: 'test', new_name: 'newTest' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('Multiple symbols found');
      expect(result.content[0]?.text).toContain('rename_symbol_strict');
      expect(result.content[0]?.text).toContain('function');
      expect(result.content[0]?.text).toContain('variable');
      expect(mockClient.renameSymbol).not.toHaveBeenCalled();
    });

    it('should return no-symbols message when no matches found', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({ matches: [] });

      const result = await renameSymbolTool.handler(
        {
          file_path: 'test.ts',
          symbol_name: 'nonExistent',
          new_name: 'newName',
        },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('No symbols found with name "nonExistent"');
      expect(mockClient.renameSymbol).not.toHaveBeenCalled();
    });

    it('should handle empty workspace edit', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'test',
            kind: 12,
            position: { line: 0, character: 0 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 10 },
            },
          },
        ],
      });

      mockClient.renameSymbol.mockResolvedValue({});

      const result = await renameSymbolTool.handler(
        {
          file_path: 'test.ts',
          symbol_name: 'test',
          new_name: 'newTest',
          dry_run: true,
        },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('No rename edits available');
    });

    it('should handle renameSymbol throwing an error', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'test',
            kind: 12,
            position: { line: 0, character: 0 },
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 10 },
            },
          },
        ],
      });

      mockClient.renameSymbol.mockRejectedValue(new Error('LSP error'));

      const result = await renameSymbolTool.handler(
        { file_path: 'test.ts', symbol_name: 'test', new_name: 'newTest' },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('Error renaming symbol: LSP error');
    });

    it('should propagate warning from findSymbolsByName', async () => {
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [],
        warning: 'Invalid symbol kind "xyz"',
      });

      const result = await renameSymbolTool.handler(
        {
          file_path: 'test.ts',
          symbol_name: 'test',
          symbol_kind: 'xyz',
          new_name: 'newTest',
        },
        asClient(mockClient)
      );

      expect(result.content[0]?.text).toContain('Invalid symbol kind "xyz"');
    });
  });
});
