import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { LSPClient } from './lsp-client.js';
import { findDefinitionTool, findReferencesTool } from './tools/navigation.js';
import { renameSymbolTool } from './tools/refactoring.js';
import {
  getOutgoingCallsTool,
  resolveVarSurfaceTool,
  resolveVarSurfacesTool,
} from './tools/symbols.js';
import { pathToUri, uriToPath } from './utils.js';

// Platform-neutral absolute paths for test fixtures
const CANONICAL_TMP = realpathSync(tmpdir());
const SRC_IMPL = join(CANONICAL_TMP, 'src', 'impl.ts');
const SRC_CLASSES = join(CANONICAL_TMP, 'src', 'classes.ts');
const SRC_TEST = join(CANONICAL_TMP, 'src', 'test.ts');
const SRC_OTHER = join(CANONICAL_TMP, 'src', 'other.ts');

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
  synchronizeSemanticFiles: ReturnType<typeof jest.fn>;
  verifySemanticFiles: ReturnType<typeof jest.fn>;
  workspaceSymbol: ReturnType<typeof jest.fn>;
  workspaceSymbolForFile: ReturnType<typeof jest.fn>;
  configuredWorkspaceRootsForExtension: ReturnType<typeof jest.fn>;
  configuredWorkspaceCandidatesForNamespace: ReturnType<typeof jest.fn>;
  restartServers: ReturnType<typeof jest.fn>;
  getConfigStatus: ReturnType<typeof jest.fn>;
};

function createMockClient(): MockLSPClient {
  const client: MockLSPClient = {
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
    synchronizeSemanticFiles: jest.fn(async (_anchorFile: string, filePaths: string[]) => ({
      lspSession: 'lsp-test-session',
      files: Object.fromEntries(
        filePaths.map((filePath) => [
          filePath,
          {
            file: relative(realpathSync(tmpdir()), filePath).replaceAll('\\', '/'),
            filePath,
            sourceSha256: 'a'.repeat(64),
            version: 1,
          },
        ])
      ),
    })),
    verifySemanticFiles: jest.fn().mockResolvedValue(undefined),
    workspaceSymbol: jest.fn(),
    workspaceSymbolForFile: jest.fn(),
    configuredWorkspaceRootsForExtension: jest.fn().mockReturnValue([realpathSync(tmpdir())]),
    configuredWorkspaceCandidatesForNamespace: jest.fn().mockReturnValue({
      roots: [],
      files: [],
      metadata_complete: false,
      configured_root_count: 1,
    }),
    restartServers: jest.fn(),
    getConfigStatus: jest.fn().mockReturnValue({ workspaces: [] }),
  };
  client.workspaceSymbolForFile.mockImplementation((_filePath: string, query: string) =>
    client.workspaceSymbol(query)
  );
  return client;
}

function asClient(mock: MockLSPClient): LSPClient {
  return mock as unknown as LSPClient;
}

describe('MCP Tool Handlers', () => {
  let mockClient: MockLSPClient;
  const temporaryDirectories: string[] = [];

  beforeEach(() => {
    mockClient = createMockClient();
  });

  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe('resolve_var_surface', () => {
    it('uses an exact owner-token anchor without requesting document symbols', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-source-anchor-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n\n(defn target [] :current)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');
      const calls: string[] = [];

      mockClient.workspaceSymbol.mockRejectedValue(new Error('stale fuzzy lookup must not run'));
      mockClient.workspaceSymbolForFile.mockRejectedValue(
        new Error('stale fuzzy lookup must not run')
      );
      mockClient.synchronizeSemanticFiles.mockImplementation(
        async (_anchorFile: string, filePaths: string[]) => {
          calls.push('synchronize');
          return {
            lspSession: 'lsp-anchored-session',
            files: Object.fromEntries(
              filePaths.map((filePath) => [
                filePath,
                {
                  file: 'src/sample/core.clj',
                  filePath,
                  sourceSha256,
                  version: 2,
                },
              ])
            ),
          };
        }
      );
      mockClient.findReferences.mockResolvedValue([]);

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: sourceSha256,
            owner: 'target',
            range: {
              start: { line: 2, character: 0 },
              end: { line: 2, character: 25 },
            },
            selection_range: {
              start: { line: 2, character: 6 },
              end: { line: 2, character: 12 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(calls).toEqual(['synchronize']);
      expect(mockClient.workspaceSymbol).not.toHaveBeenCalled();
      expect(mockClient.workspaceSymbolForFile).not.toHaveBeenCalled();
      expect(mockClient.findSymbolsByName).not.toHaveBeenCalled();
      expect(mockClient.documentSymbols).not.toHaveBeenCalled();
      expect(mockClient.findReferences).toHaveBeenCalledWith(
        realpathSync(definitionFile),
        { line: 2, character: 6 },
        true
      );
      expect(result.structuredContent).toMatchObject({
        version: 3,
        workspace_root: realpathSync(workspaceRoot),
        lsp_session: 'lsp-anchored-session',
        definition: {
          qualified_var: 'sample.core/target',
          file: 'src/sample/core.clj',
          source_sha256: sourceSha256,
          owner: 'target',
          range: {
            start: { line: 2, character: 0 },
            end: { line: 2, character: 25 },
          },
        },
      });
    });

    it('refuses an anchored owner-token mismatch before semantic synchronization', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-owner-token-mismatch-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n\n(defn target [] :current)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: sourceSha256,
            owner: 'target',
            range: {
              start: { line: 2, character: 0 },
              end: { line: 2, character: 25 },
            },
            selection_range: {
              start: { line: 2, character: 6 },
              end: { line: 2, character: 11 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('source-anchor-selection-token-mismatch');
      expect(mockClient.synchronizeSemanticFiles).not.toHaveBeenCalled();
      expect(mockClient.findReferences).not.toHaveBeenCalled();
    });

    it('refuses an owner-token selection outside the whole owner range', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-owner-token-outside-range-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n\n(defn target [] :current)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: sourceSha256,
            owner: 'target',
            range: {
              start: { line: 2, character: 7 },
              end: { line: 2, character: 25 },
            },
            selection_range: {
              start: { line: 2, character: 6 },
              end: { line: 2, character: 12 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('source-anchor-selection-outside-owner');
      expect(mockClient.synchronizeSemanticFiles).not.toHaveBeenCalled();
      expect(mockClient.findReferences).not.toHaveBeenCalled();
    });

    it('restarts only the anchored workspace after a document-symbol timeout and rebuilds the proof', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-source-anchor-recovery-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n\n(defn target [] :current)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');
      let session = 0;
      mockClient.synchronizeSemanticFiles.mockImplementation(
        async (_anchorFile: string, filePaths: string[]) => {
          session += 1;
          return {
            lspSession: `lsp-session-${session}`,
            files: Object.fromEntries(
              filePaths.map((filePath) => [
                filePath,
                {
                  file: 'src/sample/core.clj',
                  filePath,
                  sourceSha256,
                  version: 1,
                },
              ])
            ),
          };
        }
      );
      mockClient.findSymbolsByName
        .mockRejectedValueOnce(
          new Error('LSP request timeout: textDocument/documentSymbol (30000ms)')
        )
        .mockResolvedValue({
          matches: [
            {
              name: 'target',
              kind: 12,
              position: { line: 2, character: 6 },
              range: { start: { line: 2, character: 0 }, end: { line: 2, character: 25 } },
            },
          ],
        });
      mockClient.findReferences.mockResolvedValue([]);
      mockClient.restartServers.mockResolvedValue({
        success: true,
        restarted: ['clojure-lsp (clj, cljs, cljc, edn)'],
        failed: [],
        message: 'Successfully restarted 1 LSP server(s)',
        workspaceRecoveries: [
          {
            workspace_root: realpathSync(workspaceRoot),
            count: 1,
            at: '2026-08-08T00:00:00.000Z',
            reason: 'LSP request timeout: textDocument/documentSymbol (30000ms)',
            previous_session: 'lsp-session-1',
            current_session: 'lsp-session-2',
            previous_child_pid: 111,
            current_child_pid: 222,
            previous_exit: 'graceful',
            termination_elapsed_ms: 33,
          },
        ],
      });
      mockClient.getConfigStatus.mockReturnValue({
        workspaces: [{ workspace_root: realpathSync(workspaceRoot), initialized: true }],
      });

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: sourceSha256,
            owner: 'target',
            range: {
              start: { line: 2, character: 0 },
              end: { line: 2, character: 25 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(mockClient.restartServers).toHaveBeenCalledWith(
        undefined,
        realpathSync(workspaceRoot),
        'LSP request timeout: textDocument/documentSymbol (30000ms)'
      );
      expect(mockClient.findSymbolsByName).toHaveBeenCalledTimes(2);
      expect(mockClient.synchronizeSemanticFiles).toHaveBeenCalledTimes(2);
      expect(result.content[0]?.text).toContain('Recovered the unresponsive workspace LSP');
      expect(result.structuredContent).toMatchObject({
        lsp_session: 'lsp-session-2',
        semantic_recovery: {
          attempted: true,
          workspace_root: realpathSync(workspaceRoot),
          reason: 'LSP request timeout: textDocument/documentSymbol (30000ms)',
          workspace_recovery: {
            previous_session: 'lsp-session-1',
            current_session: 'lsp-session-2',
            previous_child_pid: 111,
            current_child_pid: 222,
            previous_exit: 'graceful',
            termination_elapsed_ms: 33,
          },
        },
      });
    });

    it('returns retained source evidence when recovery starts but is not ready', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-source-anchor-bounded-recovery-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n\n(defn target [] :current)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');
      mockClient.synchronizeSemanticFiles.mockResolvedValue({
        lspSession: 'lsp-before-timeout',
        files: {
          [realpathSync(definitionFile)]: {
            file: 'src/sample/core.clj',
            filePath: realpathSync(definitionFile),
            sourceSha256,
            version: 1,
          },
        },
      });
      mockClient.findSymbolsByName.mockRejectedValue(
        new Error('LSP request timeout: textDocument/documentSymbol (30000ms)')
      );
      mockClient.restartServers.mockResolvedValue({
        success: true,
        restarted: ['clojure-lsp (clj, cljs, cljc, edn)'],
        failed: [],
        message: 'Successfully restarted 1 LSP server(s)',
        workspaceRecoveries: [
          {
            workspace_root: realpathSync(workspaceRoot),
            count: 1,
            at: '2026-08-08T00:00:00.000Z',
            reason: 'LSP request timeout: textDocument/documentSymbol (30000ms)',
            previous_session: 'lsp-before-timeout',
            current_session: 'lsp-after-timeout',
            previous_child_pid: 111,
            current_child_pid: 222,
            previous_exit: 'forced',
            termination_elapsed_ms: 3001,
          },
        ],
      });
      mockClient.getConfigStatus.mockReturnValue({
        workspaces: [
          {
            workspace_root: realpathSync(workspaceRoot),
            initialized: false,
            lsp_session: null,
            child_pid: null,
          },
        ],
      });

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: sourceSha256,
            owner: 'target',
            range: {
              start: { line: 2, character: 0 },
              end: { line: 2, character: 25 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(mockClient.findSymbolsByName).toHaveBeenCalledTimes(1);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'refused',
        error_type: 'semantic-provider-timeout',
        failed_lsp_phase: 'textDocument/documentSymbol',
        recovery_attempted: true,
        recovery_result: { success: true, ready: false },
        retained_definition_evidence: {
          file: 'src/sample/core.clj',
          source_sha256: sourceSha256,
          owner: 'target',
        },
        next_action: 'retry_same_request',
      });
    });

    it('turns workspace-symbol timeout into an anchored-retry diagnostic', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-workspace-symbol-timeout-'));
      temporaryDirectories.push(workspaceRoot);
      mockClient.workspaceSymbolForFile.mockRejectedValue(
        new Error('LSP request timeout: workspace/symbol (30000ms)')
      );
      mockClient.configuredWorkspaceRootsForExtension.mockReturnValue([
        realpathSync(workspaceRoot),
      ]);
      mockClient.configuredWorkspaceCandidatesForNamespace.mockReturnValue({
        roots: [realpathSync(workspaceRoot)],
        files: [join(realpathSync(workspaceRoot), 'src', 'sample', 'core.clj')],
        metadata_complete: true,
        configured_root_count: 1,
      });
      mockClient.getConfigStatus.mockReturnValue({
        workspaces: [
          {
            workspace_root: realpathSync(workspaceRoot),
            initialized: true,
            lsp_session: 'lsp-timeout-session',
            child_pid: 1234,
          },
        ],
      });

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.core/target', workspace_root: workspaceRoot },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(mockClient.restartServers).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        status: 'refused',
        error_type: 'semantic-workspace-search-incomplete',
        requested_workspace_root: realpathSync(workspaceRoot),
        candidate_roots: [],
        next_action: 'retry_same_request',
        next_call: {
          tool: 'resolve_var_surface',
          arguments: {
            var: 'sample.core/target',
            workspace_root: realpathSync(workspaceRoot),
          },
        },
      });
    });

    it('returns warming evidence without restarting an initializing workspace', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-workspace-warming-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n\n(defn target [] :current)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');
      mockClient.synchronizeSemanticFiles.mockRejectedValue(
        new Error('LSP workspace initialization still in progress (10000ms)')
      );
      mockClient.getConfigStatus.mockReturnValue({
        workspaces: [
          {
            workspace_root: realpathSync(workspaceRoot),
            initialized: false,
            initialization_state: 'warming',
            lsp_session: 'lsp-warming',
            child_pid: 505,
            started_at: '2026-08-09T18:13:05.000Z',
          },
        ],
      });

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: sourceSha256,
            owner: 'target',
            range: {
              start: { line: 2, character: 0 },
              end: { line: 2, character: 30 },
            },
            selection_range: {
              start: { line: 2, character: 6 },
              end: { line: 2, character: 12 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(mockClient.restartServers).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        status: 'warming',
        provider_state: 'warming',
        error_type: 'semantic-provider-warming',
        workspace_root: realpathSync(workspaceRoot),
        lsp_session: 'lsp-warming',
        child_pid: 505,
        source_unchanged: true,
        retained_definition_evidence: { owner: 'target' },
        next_action: 'wait_for_workspace',
      });
    });

    it('resolves a unique Var from a configured sibling workspace while retaining the caller root', async () => {
      const parent = mkdtempSync(join(tmpdir(), 'cclsp-sibling-resolution-'));
      temporaryDirectories.push(parent);
      const callerRoot = join(parent, 'server2');
      const siblingRoot = join(parent, 'sibling-service');
      const definitionFile = join(siblingRoot, 'src', 'sample', 'storage.clj');
      mkdirSync(callerRoot, { recursive: true });
      mkdirSync(join(siblingRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, '(ns sample.storage)\n(defn start [] :started)\n');
      const canonicalDefinitionFile = realpathSync(definitionFile);
      const caller = realpathSync(callerRoot);
      const sibling = realpathSync(siblingRoot);
      const definition = {
        name: 'start',
        containerName: 'sample.storage',
        kind: 12,
        location: {
          uri: pathToUri(canonicalDefinitionFile),
          range: { start: { line: 1, character: 6 }, end: { line: 1, character: 11 } },
        },
      };
      mockClient.configuredWorkspaceRootsForExtension.mockReturnValue([caller, sibling]);
      mockClient.configuredWorkspaceCandidatesForNamespace.mockReturnValue({
        roots: [sibling],
        files: [canonicalDefinitionFile],
        metadata_complete: true,
        configured_root_count: 2,
      });
      mockClient.workspaceSymbolForFile.mockImplementation(async (filePath: string) =>
        filePath.startsWith(sibling) ? [definition] : []
      );
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'start',
            kind: 12,
            position: { line: 1, character: 6 },
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 24 } },
          },
        ],
      });
      mockClient.findReferences.mockResolvedValue([]);

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.storage/start', workspace_root: caller },
        asClient(mockClient)
      );

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'ok',
        requested_workspace_root: caller,
        authoritative_workspace_root: sibling,
        workspace_root: sibling,
        definition: {
          qualified_var: 'sample.storage/start',
          file_path: canonicalDefinitionFile,
        },
        workspace_search: {
          selection: {
            strategy: 'source-root-shortlist',
            metadata_complete: true,
            configured_root_count: 2,
            candidate_roots: [sibling],
            candidate_files: [canonicalDefinitionFile],
          },
          outcomes: [{ workspace_root: sibling, status: 'ok', exact_count: 1 }],
        },
      });
      expect(mockClient.workspaceSymbolForFile).toHaveBeenCalledTimes(2);
      expect(mockClient.workspaceSymbolForFile.mock.calls).toEqual([
        [join(sibling, '.clj-surgeon-workspace-anchor.clj'), 'start'],
        [canonicalDefinitionFile, 'start'],
      ]);
      expect(
        mockClient.workspaceSymbolForFile.mock.calls.every(([filePath]) =>
          String(filePath).startsWith(sibling)
        )
      ).toBe(true);
    });

    // INTENT-TEST: CCLSP-RESOLUTION-001
    it('workspace-resolution-refuses-unbounded-fallback', async () => {
      const parent = mkdtempSync(join(tmpdir(), 'cclsp-cross-root-miss-'));
      temporaryDirectories.push(parent);
      const callerRoot = join(parent, 'caller');
      const siblingRoot = join(parent, 'sibling');
      mkdirSync(callerRoot, { recursive: true });
      mkdirSync(siblingRoot, { recursive: true });
      const caller = realpathSync(callerRoot);
      const sibling = realpathSync(siblingRoot);
      mockClient.configuredWorkspaceRootsForExtension.mockReturnValue([caller, sibling]);

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.missing/target', workspace_root: caller },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'refused',
        error_type: 'semantic-workspace-metadata-incomplete',
        requested_workspace_root: caller,
        candidates: [],
        workspace_outcomes: [],
        workspace_selection: { strategy: 'metadata-incomplete-refusal' },
        next_action: 'refresh_workspace_metadata',
      });
      expect(mockClient.workspaceSymbolForFile).not.toHaveBeenCalled();
    });

    it('returns a typed clean miss without starting a worker when complete metadata has no candidate', async () => {
      const root = mkdtempSync(join(tmpdir(), 'cclsp-cross-root-clean-miss-'));
      temporaryDirectories.push(root);
      const caller = realpathSync(root);
      mockClient.configuredWorkspaceRootsForExtension.mockReturnValue([caller]);
      mockClient.configuredWorkspaceCandidatesForNamespace.mockReturnValue({
        roots: [],
        files: [],
        metadata_complete: true,
        configured_root_count: 1,
      });

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.missing/target', workspace_root: caller },
        asClient(mockClient)
      );

      expect(result.structuredContent).toMatchObject({
        status: 'refused',
        error_type: 'semantic-var-not-found',
        workspace_outcomes: [],
      });
      expect(mockClient.workspaceSymbolForFile).not.toHaveBeenCalled();
    });

    it('returns all exact candidates instead of guessing across workspaces', async () => {
      const parent = mkdtempSync(join(tmpdir(), 'cclsp-cross-root-ambiguous-'));
      temporaryDirectories.push(parent);
      const callerRoot = join(parent, 'caller');
      const siblingRoot = join(parent, 'sibling');
      const relativeDefinition = join('src', 'sample', 'core.clj');
      const callerFile = join(callerRoot, relativeDefinition);
      const siblingFile = join(siblingRoot, relativeDefinition);
      mkdirSync(join(callerRoot, 'src', 'sample'), { recursive: true });
      mkdirSync(join(siblingRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(callerFile, '(ns sample.core)\n(defn target [] :caller)\n');
      writeFileSync(siblingFile, '(ns sample.core)\n(defn target [] :sibling)\n');
      const caller = realpathSync(callerRoot);
      const sibling = realpathSync(siblingRoot);
      mockClient.configuredWorkspaceRootsForExtension.mockReturnValue([caller, sibling]);
      mockClient.configuredWorkspaceCandidatesForNamespace.mockReturnValue({
        roots: [caller, sibling],
        files: [realpathSync(callerFile), realpathSync(siblingFile)],
        metadata_complete: true,
        configured_root_count: 2,
      });
      mockClient.workspaceSymbolForFile.mockImplementation(async (filePath: string) => {
        const root = filePath.startsWith(caller) ? caller : sibling;
        return [
          {
            name: 'target',
            containerName: 'sample.core',
            kind: 12,
            location: {
              uri: pathToUri(join(root, relativeDefinition)),
              range: { start: { line: 1, character: 6 }, end: { line: 1, character: 12 } },
            },
          },
        ];
      });

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.core/target', workspace_root: caller },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'refused',
        error_type: 'semantic-var-ambiguous',
        requested_workspace_root: caller,
        candidate_roots: [caller, sibling],
        next_action: 'inspect_candidate',
      });
      expect((result.structuredContent?.candidates as unknown[]).length).toBe(2);
      expect(mockClient.synchronizeSemanticFiles).not.toHaveBeenCalled();
    });

    it('retains completed sibling candidates when another workspace times out', async () => {
      const parent = mkdtempSync(join(tmpdir(), 'cclsp-cross-root-partial-'));
      temporaryDirectories.push(parent);
      const callerRoot = join(parent, 'caller');
      const siblingRoot = join(parent, 'sibling');
      const wedgedRoot = join(parent, 'wedged');
      const definitionFile = join(siblingRoot, 'src', 'sample', 'core.clj');
      for (const root of [callerRoot, siblingRoot, wedgedRoot])
        mkdirSync(root, { recursive: true });
      mkdirSync(join(siblingRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, '(ns sample.core)\n(defn target [] :sibling)\n');
      const canonicalDefinitionFile = realpathSync(definitionFile);
      const caller = realpathSync(callerRoot);
      const sibling = realpathSync(siblingRoot);
      const wedged = realpathSync(wedgedRoot);
      mockClient.configuredWorkspaceRootsForExtension.mockReturnValue([caller, sibling, wedged]);
      mockClient.configuredWorkspaceCandidatesForNamespace.mockReturnValue({
        roots: [caller, sibling, wedged],
        files: [canonicalDefinitionFile],
        metadata_complete: true,
        configured_root_count: 3,
      });
      mockClient.workspaceSymbolForFile.mockImplementation(async (filePath: string) => {
        if (filePath.startsWith(wedged)) {
          throw new Error('LSP request timeout: workspace/symbol (10000ms)');
        }
        if (filePath.startsWith(sibling)) {
          return [
            {
              name: 'target',
              containerName: 'sample.core',
              kind: 12,
              location: {
                uri: pathToUri(canonicalDefinitionFile),
                range: { start: { line: 1, character: 6 }, end: { line: 1, character: 12 } },
              },
            },
          ];
        }
        return [];
      });

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.core/target', workspace_root: caller },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'refused',
        error_type: 'semantic-workspace-search-incomplete',
        candidate_roots: [sibling],
        candidates: [{ file: canonicalDefinitionFile, authoritative_workspace_root: sibling }],
        next_action: 'retry_same_request',
        next_call: {
          tool: 'resolve_var_surface',
          arguments: { var: 'sample.core/target', workspace_root: caller },
        },
      });
      expect(result.structuredContent?.workspace_outcomes).toEqual([
        { workspace_root: caller, status: 'ok', symbol_count: 0, exact_count: 0 },
        { workspace_root: sibling, status: 'ok', symbol_count: 1, exact_count: 1 },
        {
          workspace_root: wedged,
          status: 'timeout',
          reason: 'LSP request timeout: workspace/symbol (10000ms)',
        },
      ]);
    });

    it('refuses a stale source anchor before synchronizing or querying the language server', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-stale-anchor-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, '(ns sample.core)\n(defn target [] :current)\n');

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: '0'.repeat(64),
            owner: 'target',
            range: {
              start: { line: 1, character: 0 },
              end: { line: 1, character: 24 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('source-anchor-drift');
      expect(mockClient.synchronizeSemanticFiles).not.toHaveBeenCalled();
      expect(mockClient.findSymbolsByName).not.toHaveBeenCalled();
    });

    it('refuses a current document symbol outside the anchored owner range', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-owner-range-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n(defn other [] 1)\n(defn target [] 2)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');
      mockClient.synchronizeSemanticFiles.mockResolvedValue({
        lspSession: 'lsp-anchored-session',
        files: {
          [realpathSync(definitionFile)]: {
            file: 'src/sample/core.clj',
            filePath: realpathSync(definitionFile),
            sourceSha256,
            version: 2,
          },
        },
      });
      mockClient.findSymbolsByName.mockResolvedValue({
        matches: [
          {
            name: 'target',
            kind: 12,
            position: { line: 2, character: 6 },
            range: { start: { line: 2, character: 0 }, end: { line: 2, character: 18 } },
          },
        ],
      });

      const result = await resolveVarSurfaceTool.handler(
        {
          var: 'sample.core/target',
          workspace_root: workspaceRoot,
          source_anchor: {
            file: 'src/sample/core.clj',
            source_sha256: sourceSha256,
            owner: 'target',
            range: {
              start: { line: 1, character: 0 },
              end: { line: 1, character: 18 },
            },
          },
        },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside-source-anchor');
      expect(mockClient.findReferences).not.toHaveBeenCalled();
    });

    it('resolves one fully qualified Var directly to owner-enriched references', async () => {
      mockClient.configuredWorkspaceCandidatesForNamespace.mockReturnValue({
        roots: [realpathSync(tmpdir())],
        files: [SRC_IMPL],
        metadata_complete: true,
        configured_root_count: 1,
      });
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
        { var: 'sample.core/target', workspace_root: tmpdir() },
        asClient(mockClient)
      );

      expect(mockClient.workspaceSymbolForFile).toHaveBeenNthCalledWith(
        1,
        join(realpathSync(tmpdir()), '.clj-surgeon-workspace-anchor.clj'),
        'target'
      );
      expect(mockClient.findReferences).toHaveBeenCalledWith(
        SRC_IMPL,
        { line: 4, character: 6 },
        true
      );
      expect(result.structuredContent).toMatchObject({
        version: 3,
        operation: 'resolve_var_surface',
        workspace_root: realpathSync(tmpdir()),
        lsp_session: 'lsp-test-session',
        definition: {
          qualified_var: 'sample.core/target',
          file_path: SRC_IMPL,
          file: 'src/impl.ts',
          source_sha256: 'a'.repeat(64),
          lsp_session: 'lsp-test-session',
          owner: 'target',
          range: {
            start: { line: 4, character: 6 },
            end: { line: 4, character: 12 },
          },
        },
        reference_count: 1,
        references: [
          {
            owner_status: 'found',
            owner: 'caller',
            file: 'src/other.ts',
            source_sha256: 'a'.repeat(64),
            lsp_session: 'lsp-test-session',
            range: {
              start: { line: 9, character: 3 },
              end: { line: 9, character: 9 },
            },
          },
        ],
      });
      expect(mockClient.verifySemanticFiles).toHaveBeenCalledTimes(1);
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

    it('preserves ownerless references for exact-source owner resolution', async () => {
      mockClient.workspaceSymbol.mockResolvedValue([
        {
          name: 'target',
          containerName: 'sample.core',
          kind: 12,
          location: {
            uri: pathToUri(SRC_IMPL),
            range: { start: { line: 4, character: 6 }, end: { line: 4, character: 12 } },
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
          range: { start: { line: 9, character: 3 }, end: { line: 9, character: 9 } },
        },
      ]);
      mockClient.documentSymbols.mockResolvedValue([]);

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.core/target' },
        asClient(mockClient)
      );

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        version: 3,
        lsp_session: 'lsp-test-session',
        reference_count: 1,
        references: [
          {
            file: 'src/other.ts',
            source_sha256: 'a'.repeat(64),
            owner_status: 'unresolved',
            owner: null,
            owner_details: null,
            range: {
              start: { line: 9, character: 3 },
              end: { line: 9, character: 9 },
            },
          },
        ],
      });
      expect(mockClient.verifySemanticFiles).toHaveBeenCalledTimes(1);
    });

    it('returns stable proof failure when source changes after the LSP query', async () => {
      mockClient.workspaceSymbol.mockResolvedValue([
        {
          name: 'target',
          containerName: 'sample.core',
          kind: 12,
          location: {
            uri: pathToUri(SRC_IMPL),
            range: { start: { line: 4, character: 6 }, end: { line: 4, character: 12 } },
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
      mockClient.findReferences.mockResolvedValue([]);
      mockClient.verifySemanticFiles.mockRejectedValue(
        new Error(
          `semantic-source-drift: src/impl.ts changed from ${'a'.repeat(64)} to ${'b'.repeat(64)}`
        )
      );

      const result = await resolveVarSurfaceTool.handler(
        { var: 'sample.core/target' },
        asClient(mockClient)
      );

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('semantic-source-drift');
      expect(result.structuredContent).toBeUndefined();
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

  describe('resolve_var_surfaces', () => {
    it('resolves related anchored Vars as one ordered audit without workspace-symbol discovery', async () => {
      const workspaceRoot = mkdtempSync(join(tmpdir(), 'cclsp-anchored-surface-batch-'));
      temporaryDirectories.push(workspaceRoot);
      const definitionFile = join(workspaceRoot, 'src', 'sample', 'core.clj');
      const source = '(ns sample.core)\n\n(defn alpha [] :alpha)\n\n(defn beta [] :beta)\n';
      mkdirSync(join(workspaceRoot, 'src', 'sample'), { recursive: true });
      writeFileSync(definitionFile, source);
      const sourceSha256 = createHash('sha256').update(source).digest('hex');
      mockClient.synchronizeSemanticFiles.mockImplementation(
        async (_anchorFile: string, filePaths: string[]) => ({
          lspSession: 'lsp-batched-session',
          files: Object.fromEntries(
            filePaths.map((filePath) => [
              filePath,
              {
                file: 'src/sample/core.clj',
                filePath,
                sourceSha256,
                version: 1,
              },
            ])
          ),
        })
      );
      mockClient.findSymbolsByName.mockImplementation(
        async (_filePath: string, symbolName: string) => {
          const line = symbolName === 'alpha' ? 2 : 4;
          return {
            matches: [
              {
                name: symbolName,
                kind: 12,
                position: { line, character: 6 },
                range: { start: { line, character: 0 }, end: { line, character: 22 } },
              },
            ],
          };
        }
      );
      mockClient.findReferences.mockResolvedValue([]);

      const result = await resolveVarSurfacesTool.handler(
        {
          workspace_root: workspaceRoot,
          subjects: [
            {
              var: 'sample.core/alpha',
              source_anchor: {
                file: 'src/sample/core.clj',
                source_sha256: sourceSha256,
                owner: 'alpha',
                range: {
                  start: { line: 2, character: 0 },
                  end: { line: 2, character: 22 },
                },
              },
            },
            {
              var: 'sample.core/beta',
              source_anchor: {
                file: 'src/sample/core.clj',
                source_sha256: sourceSha256,
                owner: 'beta',
                range: {
                  start: { line: 4, character: 0 },
                  end: { line: 4, character: 22 },
                },
              },
            },
          ],
        },
        asClient(mockClient)
      );

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        operation: 'resolve_var_surfaces',
        status: 'ok',
        outcome_count: 2,
        resolved_count: 2,
        refused_count: 0,
      });
      expect(
        (result.structuredContent?.outcomes as Array<Record<string, unknown>>).map(
          (outcome) => (outcome.definition as Record<string, unknown>).qualified_var
        )
      ).toEqual(['sample.core/alpha', 'sample.core/beta']);
      expect(mockClient.workspaceSymbol).not.toHaveBeenCalled();
      expect(mockClient.workspaceSymbolForFile).not.toHaveBeenCalled();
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
