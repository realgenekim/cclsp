import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { loadGitignore, scanDirectoryForExtensions } from './file-scanner.js';
import { logger } from './logger.js';
import { loadConfig } from './lsp/config.js';
import {
  getValidSymbolKinds,
  codeAction as opsCodeAction,
  executeCommand as opsExecuteCommand,
  findDefinition as opsFindDefinition,
  findImplementation as opsFindImplementation,
  findReferences as opsFindReferences,
  findSymbolsByName as opsFindSymbolsByName,
  getDiagnostics as opsGetDiagnostics,
  getDocumentSymbols as opsGetDocumentSymbols,
  hover as opsHover,
  incomingCalls as opsIncomingCalls,
  outgoingCalls as opsOutgoingCalls,
  prepareCallHierarchy as opsPrepareCallHierarchy,
  renameSymbol as opsRenameSymbol,
  workspaceSymbol as opsWorkspaceSymbol,
  symbolKindToString,
} from './lsp/operations.js';
import { ServerManager, awaitServerInitialization } from './lsp/server-manager.js';
import type {
  CallHierarchyIncomingCall,
  CallHierarchyItem,
  CallHierarchyOutgoingCall,
  Config,
  Diagnostic,
  DocumentSymbol,
  LSPServerConfig,
  Location,
  Position,
  ServerState,
  SymbolInformation,
  SymbolMatch,
} from './lsp/types.js';
import type { SymbolKind } from './lsp/types.js';
import { type WorkspaceLifecycle, projectWorkspaceLifecycle } from './lsp/workspace-lifecycle.js';
import { type SemanticQueueStatus, semanticScheduler } from './semantic-scheduler.js';
import { uriToPath } from './utils.js';
import { VERSION } from './version.js';

export type SemanticFileProof = {
  file: string;
  filePath: string;
  sourceSha256: string;
  version: number;
};

export type SemanticSyncProof = {
  lspSession: string;
  files: Record<string, SemanticFileProof>;
};

type WorkspaceRecovery = {
  count: number;
  at: string;
  reason: string;
  previous_session: string | null;
  current_session: string;
  previous_child_pid: number | null;
  current_child_pid: number | null;
  previous_exit: 'not-running' | 'already-exited' | 'graceful' | 'forced';
  termination_elapsed_ms: number;
};

function authoritativeRootForConfiguredFile(
  filePath: string,
  configuredRoots: string[]
): string | undefined {
  return configuredRoots
    .filter((root) => {
      const relativePath = relative(root, filePath);
      return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
    })
    .sort((left, right) => right.length - left.length)[0];
}

async function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  )
    return true;
  if (typeof child.once !== 'function' || typeof child.off !== 'function') return true;

  return await new Promise((resolveExit) => {
    let finished = false;
    const finish = (exited: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolveExit(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

export async function terminateLspProcess(
  child: ChildProcess,
  gracefulTimeoutMs = 3000,
  forcedTimeoutMs = 1000
): Promise<{ previousExit: WorkspaceRecovery['previous_exit']; elapsedMs: number }> {
  const startedAt = Date.now();
  if (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  ) {
    return { previousExit: 'already-exited', elapsedMs: 0 };
  }

  child.kill('SIGTERM');
  if (await waitForProcessExit(child, gracefulTimeoutMs)) {
    return { previousExit: 'graceful', elapsedMs: Date.now() - startedAt };
  }

  child.kill('SIGKILL');
  if (!(await waitForProcessExit(child, forcedTimeoutMs))) {
    throw new Error(`LSP process ${child.pid ?? 'unknown'} did not exit after SIGKILL`);
  }
  return { previousExit: 'forced', elapsedMs: Date.now() - startedAt };
}

export class LSPClient {
  private config: Config;
  private serverManager = new ServerManager();
  private readonly configPath?: string;
  private configGeneration = 1;
  private readonly workspaceRecoveries = new Map<string, WorkspaceRecovery>();
  private readonly runtimeStartedAt = Date.now();
  private readonly runtimeInstanceId = `cclsp-${process.pid}-${randomUUID()}`;

  constructor(configPath?: string) {
    this.configPath = process.env.CCLSP_CONFIG_PATH ?? configPath;
    this.config = loadConfig(configPath);
  }

  getConfigStatus(): {
    configGeneration: number;
    workspaceRoots: string[];
    workspaces: Array<{
      workspace_root: string;
      lsp_session: string | null;
      child_pid: number | null;
      initialized: boolean;
      initialization_state: WorkspaceLifecycle;
      initialization_elapsed_ms: number | null;
      initialization_timeout_ms: number | null;
      started_at: string | null;
      outstanding_count: number;
      outstanding_requests: Array<{ id: number; method: string; elapsed_ms: number }>;
      semantic_requests: SemanticQueueStatus;
      recovery_count: number;
      last_recovery: Omit<WorkspaceRecovery, 'count'> | null;
      initialization_error: { at: string; reason: string; child_pid: number | null } | null;
      active_leases: number;
      last_used_at: string | null;
      idle_ms: number | null;
      eviction_eligible: boolean;
      eviction_protection: string | null;
    }>;
    pool: Record<string, unknown>;
  } {
    // INTENT: CCLSP-OBSERVABILITY-001
    const running = [...this.serverManager.getRunningServers().values()];
    const initializationFailures = this.serverManager.getInitializationFailures();
    const roots = [
      ...new Set(
        this.config.servers.flatMap((server) => (server.rootDir ? [resolve(server.rootDir)] : []))
      ),
    ];
    return {
      configGeneration: this.configGeneration,
      workspaceRoots: roots,
      pool: this.serverManager.getPoolStatus(),
      workspaces: roots.map((workspaceRoot) => {
        const state = running.find(
          (candidate) => resolve(candidate.config.rootDir ?? process.cwd()) === workspaceRoot
        );
        const recovery = this.workspaceRecoveries.get(workspaceRoot);
        const transport = state?.transport.getStatus();
        const initializationFailure = initializationFailures.get(workspaceRoot);
        const initializationState = projectWorkspaceLifecycle({
          running: Boolean(state),
          initialized: state?.initialized ?? false,
          initializationError: state?.initializationError ?? initializationFailure?.reason,
          childExited: Boolean(
            state && (state.process.exitCode != null || state.process.signalCode != null)
          ),
        });
        const poolState = this.serverManager.getWorkspacePoolStatus(workspaceRoot);
        return {
          workspace_root: workspaceRoot,
          lsp_session: state?.sessionId ?? null,
          child_pid: state?.process.pid ?? null,
          initialized: initializationState === 'ready',
          initialization_state: initializationState,
          initialization_elapsed_ms: state ? Date.now() - state.startTime : null,
          initialization_timeout_ms: state?.initializationTimeout ?? null,
          started_at: state ? new Date(state.startTime).toISOString() : null,
          outstanding_count: transport?.outstanding_count ?? 0,
          outstanding_requests: transport?.outstanding_requests ?? [],
          semantic_requests: semanticScheduler.status(workspaceRoot),
          recovery_count: recovery?.count ?? 0,
          last_recovery: recovery
            ? {
                at: recovery.at,
                reason: recovery.reason,
                previous_session: recovery.previous_session,
                current_session: recovery.current_session,
                previous_child_pid: recovery.previous_child_pid,
                current_child_pid: recovery.current_child_pid,
                previous_exit: recovery.previous_exit,
                termination_elapsed_ms: recovery.termination_elapsed_ms,
              }
            : null,
          initialization_error: initializationFailure ?? null,
          ...poolState,
        };
      }),
    };
  }

  getRuntimeStatus(workspaceRoot?: string, requestId?: number): Record<string, unknown> {
    const configStatus = this.getConfigStatus();
    const canonicalRoot = workspaceRoot ? resolve(workspaceRoot) : undefined;
    const workspaces = canonicalRoot
      ? configStatus.workspaces.filter((workspace) => workspace.workspace_root === canonicalRoot)
      : configStatus.workspaces;
    const request =
      requestId === undefined
        ? undefined
        : (workspaces
            .flatMap((workspace) => [
              ...workspace.semantic_requests.active_requests.map((candidate) => ({
                workspace_root: workspace.workspace_root,
                state: 'active',
                ...candidate,
              })),
              ...workspace.semantic_requests.queued_requests.map((candidate) => ({
                workspace_root: workspace.workspace_root,
                state: 'queued',
                ...candidate,
              })),
            ])
            .find((candidate) => candidate.id === requestId) ?? null);

    return {
      version: 1,
      operation: 'inspect_runtime',
      status: 'ok',
      server_instance_id: this.runtimeInstanceId,
      server_version: VERSION,
      process_id: process.pid,
      started_at: new Date(this.runtimeStartedAt).toISOString(),
      uptime_ms: Date.now() - this.runtimeStartedAt,
      config_path: this.configPath ? resolve(this.configPath) : null,
      config_generation: configStatus.configGeneration,
      config_sha256: createHash('sha256').update(JSON.stringify(this.config)).digest('hex'),
      workspace_count: workspaces.length,
      pool: configStatus.pool,
      workspaces,
      ...(requestId === undefined ? {} : { request_id: requestId, request }),
    };
  }

  configuredWorkspaceRootsForExtension(extension: string): string[] {
    const normalizedExtension = extension.replace(/^\./, '');
    return [
      ...new Set(
        this.config.servers.flatMap((server) =>
          server.rootDir && server.extensions.includes(normalizedExtension)
            ? [resolve(server.rootDir)]
            : []
        )
      ),
    ].sort();
  }

  configuredWorkspaceCandidatesForNamespace(
    extension: string,
    namespaceSuffix: string
  ): {
    roots: string[];
    files: string[];
    metadata_complete: boolean;
    configured_root_count: number;
  } {
    const normalizedExtension = extension.replace(/^\./, '');
    const servers = this.config.servers.filter(
      (server) => server.rootDir && server.extensions.includes(normalizedExtension)
    );
    const files = new Set<string>();
    let metadataComplete = true;
    for (const server of servers) {
      if (!Array.isArray(server.sourceRoots)) {
        metadataComplete = false;
        continue;
      }
      const root = resolve(server.rootDir as string);
      for (const sourceRoot of server.sourceRoots) {
        const normalizedRoot = normalize(sourceRoot);
        const segments = normalizedRoot.split(/[\\/]+/);
        if (isAbsolute(normalizedRoot) || segments.includes('..')) {
          metadataComplete = false;
          continue;
        }
        for (const sourceExtension of ['.clj', '.cljc', '.cljs']) {
          const candidate = join(root, normalizedRoot, `${namespaceSuffix}${sourceExtension}`);
          if (existsSync(candidate)) files.add(resolve(candidate));
        }
      }
    }
    const configuredRoots = this.configuredWorkspaceRootsForExtension(normalizedExtension);
    return {
      roots: [
        ...new Set(
          [...files]
            .map((file) => authoritativeRootForConfiguredFile(file, configuredRoots))
            .filter((root): root is string => Boolean(root))
        ),
      ].sort(),
      files: [...files].sort(),
      metadata_complete: metadataComplete,
      configured_root_count: configuredRoots.length,
    };
  }

  async reloadConfig(preload = true): Promise<{
    changed: boolean;
    configGeneration: number;
    workspaceRoots: string[];
    removed: string[];
  }> {
    const next = loadConfig(this.configPath);
    const changed = JSON.stringify(next) !== JSON.stringify(this.config);
    if (changed) {
      this.config = next;
      this.configGeneration += 1;
    }
    const removed = changed ? this.serverManager.retainConfigurations(next.servers) : [];
    if (changed && preload) {
      await this.preloadServers(false);
    }
    return { changed, removed, ...this.getConfigStatus() };
  }

  private getServerForFile(filePath: string): LSPServerConfig | null {
    const extension = filePath.split('.').pop();
    if (!extension) return null;

    logger.debug(`Looking for server for extension: ${extension}\n`);
    logger.debug(
      `Available servers: ${this.config.servers.map((s) => s.extensions.join(',')).join(' | ')}\n`
    );

    // Find all servers that support this extension
    const matchingServers = this.config.servers.filter((server) =>
      server.extensions.includes(extension)
    );

    if (matchingServers.length === 0) {
      logger.debug(`No server found for extension: ${extension}\n`);
      return null;
    }

    // If only one server matches, use it
    if (matchingServers.length === 1) {
      const server = matchingServers[0];
      if (server) {
        logger.debug(`Found server for ${extension}: ${server.command.join(' ')}\n`);
      }
      return server || null;
    }

    // Multiple servers match - pick the one with most specific rootDir
    // Check if filePath is already absolute (Unix: /, Windows: C:\ or UNC paths)
    const isAbsolutePath =
      filePath.startsWith('/') || filePath.startsWith('\\') || /^[a-zA-Z]:/.test(filePath);
    const absoluteFilePath = normalize(isAbsolutePath ? filePath : join(process.cwd(), filePath));
    let bestMatch: LSPServerConfig | null = null;
    let longestRootLength = -1;

    for (const server of matchingServers) {
      // Normalize rootDir to use platform-specific separators
      // rootDir might be stored with '/' separators even on Windows
      const normalizedServerRoot = server.rootDir ? normalize(server.rootDir) : '.';
      const isAbsolute =
        normalizedServerRoot.startsWith('/') || /^[a-zA-Z]:/.test(normalizedServerRoot);
      const rootDir = normalize(
        isAbsolute ? normalizedServerRoot : join(process.cwd(), normalizedServerRoot)
      );

      const rel = relative(rootDir, absoluteFilePath);

      // File is inside rootDir if relative path doesn't escape with '..'
      // Works on both Unix and Windows (normalize handles path separators)
      if (!rel.startsWith('..')) {
        if (rootDir.length > longestRootLength) {
          longestRootLength = rootDir.length;
          bestMatch = server;
        }
      }
    }

    // Fallback to first match if no rootDir contains the file
    const server = bestMatch || matchingServers[0];

    if (server) {
      logger.debug(
        `Found server for ${extension}: ${server.command.join(' ')} (rootDir: ${server.rootDir || '.'})\n`
      );
    }

    return server || null;
  }

  /**
   * Manually restart LSP servers for specific extensions or all servers
   * @param extensions Array of file extensions, or null to restart all
   * @returns Object with success status and details about restarted servers
   */
  async restartServers(
    extensions?: string[],
    workspaceRoot?: string,
    reason = 'manual restart request'
  ): Promise<{
    success: boolean;
    restarted: string[];
    failed: string[];
    message: string;
    workspaceRecoveries: Array<{ workspace_root: string } & WorkspaceRecovery>;
    workspaceInitializations: Array<{
      workspace_root: string;
      lsp_session: string;
      child_pid: number | null;
      started_at: string;
      state: 'warming';
    }>;
  }> {
    const restarted: string[] = [];
    const failed: string[] = [];
    const workspaceRecoveries: Array<{ workspace_root: string } & WorkspaceRecovery> = [];
    const workspaceInitializations: Array<{
      workspace_root: string;
      lsp_session: string;
      child_pid: number | null;
      started_at: string;
      state: 'warming';
    }> = [];

    const canonicalRoot = workspaceRoot ? resolve(workspaceRoot) : undefined;
    logger.debug(
      `[restartServers] Request to restart servers for extensions: ${extensions ? extensions.join(', ') : 'all'}, workspace: ${canonicalRoot ?? 'all'}\n`
    );

    // Collect servers to restart
    const serversToRestart: Array<{ key: string; state: ServerState }> = [];

    for (const [key, serverState] of this.serverManager.getRunningServers().entries()) {
      const extensionMatches =
        !extensions || extensions.some((ext) => serverState.config.extensions.includes(ext));
      const rootMatches =
        !canonicalRoot || resolve(serverState.config.rootDir ?? process.cwd()) === canonicalRoot;
      if (extensionMatches && rootMatches) {
        serversToRestart.push({ key, state: serverState });
      }
    }

    const warmingServers = serversToRestart.filter(
      ({ state }) =>
        state.initialized === false &&
        projectWorkspaceLifecycle({
          running: true,
          initialized: false,
          initializationError: state.initializationError,
          childExited: state.process.exitCode != null || state.process.signalCode != null,
        }) === 'warming'
    );
    if (canonicalRoot && warmingServers.length > 0) {
      for (const { state } of warmingServers) {
        workspaceInitializations.push({
          workspace_root: resolve(state.config.rootDir ?? process.cwd()),
          lsp_session: state.sessionId,
          child_pid: state.process.pid ?? null,
          started_at: new Date(state.startTime).toISOString(),
          state: 'warming',
        });
      }
      return {
        success: true,
        restarted,
        failed,
        message: `Attached to ${workspaceInitializations.length} initializing LSP workspace(s)`,
        workspaceRecoveries,
        workspaceInitializations,
      };
    }

    const configuredToStart = this.config.servers.filter((server) => {
      const extensionMatches =
        !extensions || extensions.some((extension) => server.extensions.includes(extension));
      const rootMatches =
        !canonicalRoot || resolve(server.rootDir ?? process.cwd()) === canonicalRoot;
      return extensionMatches && rootMatches;
    });

    if (serversToRestart.length === 0 && canonicalRoot && configuredToStart.length > 0) {
      for (const config of configuredToStart) {
        const serverDesc = `${config.command.join(' ')} (${config.extensions.join(', ')})`;
        try {
          const nextState = await this.serverManager.getServer(config);
          await awaitServerInitialization(nextState);
          const workspace = resolve(config.rootDir ?? process.cwd());
          const previousRecovery = this.workspaceRecoveries.get(workspace);
          const recovery: WorkspaceRecovery = {
            count: (previousRecovery?.count ?? 0) + 1,
            at: new Date().toISOString(),
            reason,
            previous_session: null,
            current_session: nextState.sessionId,
            previous_child_pid: null,
            current_child_pid: nextState.process.pid ?? null,
            previous_exit: 'not-running',
            termination_elapsed_ms: 0,
          };
          this.workspaceRecoveries.set(workspace, recovery);
          workspaceRecoveries.push({ workspace_root: workspace, ...recovery });
          restarted.push(serverDesc);
        } catch (error) {
          failed.push(`${serverDesc}: ${error}`);
        }
      }
      const success = failed.length === 0;
      return {
        success,
        restarted,
        failed,
        message: success
          ? `Successfully started ${restarted.length} configured LSP server(s)`
          : `Failed to start ${failed.length} configured LSP server(s)`,
        workspaceRecoveries,
        workspaceInitializations,
      };
    }

    if (serversToRestart.length === 0) {
      const filters = [
        extensions ? `extensions: ${extensions.join(', ')}` : undefined,
        canonicalRoot ? `workspace: ${canonicalRoot}` : undefined,
      ].filter(Boolean);
      const message = filters.length
        ? `No LSP servers found for ${filters.join('; ')}`
        : 'No LSP servers are currently running';
      return {
        success: false,
        restarted: [],
        failed: [],
        message,
        workspaceRecoveries,
        workspaceInitializations,
      };
    }

    // Restart each server by disposing and re-getting via serverManager
    for (const { state } of serversToRestart) {
      const serverDesc = `${state.config.command.join(' ')} (${state.config.extensions.join(', ')})`;

      try {
        // Clear existing timer
        if (state.restartTimer) {
          clearTimeout(state.restartTimer);
          state.restartTimer = undefined;
        }

        // Terminate old server
        const termination = await terminateLspProcess(state.process);

        // Remove from running servers and start new one
        this.serverManager.getRunningServers().delete(JSON.stringify(state.config));
        const nextState = await this.serverManager.getServer(state.config);
        await awaitServerInitialization(nextState);

        const workspace = resolve(state.config.rootDir ?? process.cwd());
        const previousRecovery = this.workspaceRecoveries.get(workspace);
        const recovery: WorkspaceRecovery = {
          count: (previousRecovery?.count ?? 0) + 1,
          at: new Date().toISOString(),
          reason,
          previous_session: state.sessionId,
          current_session: nextState.sessionId,
          previous_child_pid: state.process.pid ?? null,
          current_child_pid: nextState.process.pid ?? null,
          previous_exit: termination.previousExit,
          termination_elapsed_ms: termination.elapsedMs,
        };
        this.workspaceRecoveries.set(workspace, recovery);
        workspaceRecoveries.push({ workspace_root: workspace, ...recovery });
        logger.warn(
          `${JSON.stringify({ event: 'lsp_workspace_recovered', workspace_root: workspace, ...recovery })}\n`
        );

        restarted.push(serverDesc);
        logger.debug(`[restartServers] Successfully restarted: ${serverDesc}\n`);
      } catch (error) {
        failed.push(`${serverDesc}: ${error}`);
        logger.error(`[restartServers] Failed to restart: ${serverDesc}: ${error}\n`);
      }
    }

    const success = failed.length === 0;
    let message: string;

    if (success) {
      message = `Successfully restarted ${restarted.length} LSP server(s)`;
    } else if (restarted.length > 0) {
      message = `Restarted ${restarted.length} server(s), but ${failed.length} failed`;
    } else {
      message = `Failed to restart all ${failed.length} server(s)`;
    }

    return {
      success,
      restarted,
      failed,
      message,
      workspaceRecoveries,
      workspaceInitializations,
    };
  }

  /**
   * Synchronize file content with LSP server after external modifications
   * This should be called after any disk writes to keep the LSP server in sync
   */
  async syncFileContent(filePath: string): Promise<void> {
    try {
      await this.withServer(filePath, async (serverState) => {
        // If file is not already open in the LSP server, open it first
        if (!serverState.documentManager.isOpen(filePath)) {
          logger.debug(`[syncFileContent] File not open, opening it first: ${filePath}\n`);
          await serverState.documentManager.ensureOpen(filePath);
        }

        logger.debug(`[syncFileContent] Syncing file: ${filePath}\n`);
        const fileContent = readFileSync(filePath, 'utf-8');
        serverState.documentManager.sendChange(filePath, fileContent);
        logger.debug(`[syncFileContent] File synced: ${filePath}\n`);
      });
    } catch (error) {
      logger.error(`[syncFileContent] Failed to sync file ${filePath}: ${error}\n`);
      // Don't throw - syncing is best effort
    }
  }

  private async getServer(filePath: string): Promise<ServerState> {
    logger.debug(`[getServer] Getting server for file: ${filePath}\n`);

    const serverConfig = this.getServerForFile(filePath);
    if (!serverConfig) {
      throw new Error(`No LSP server configured for file: ${filePath}`);
    }

    logger.debug(`[getServer] Found server config: ${serverConfig.command.join(' ')}\n`);

    return this.serverManager.getServer(serverConfig);
  }

  private async withServer<T>(
    filePath: string,
    operation: (serverState: ServerState) => Promise<T>
  ): Promise<T> {
    const serverConfig = this.getServerForFile(filePath);
    if (!serverConfig) throw new Error(`No LSP server configured for file: ${filePath}`);
    const workspaceRoot = resolve(serverConfig.rootDir ?? process.cwd());
    const release = await this.serverManager.acquireWorkspaceLease(workspaceRoot);
    try {
      return await operation(await this.getServer(filePath));
    } finally {
      release();
    }
  }

  async codeAction(
    filePath: string,
    range: { start: Position; end: Position },
    diagnostics: Diagnostic[] = []
  ): Promise<unknown[]> {
    return this.withServer(filePath, (serverState) =>
      opsCodeAction(serverState, filePath, range, diagnostics)
    );
  }

  async executeCommand(filePath: string, command: string, args: unknown[] = []): Promise<unknown> {
    return this.withServer(filePath, (serverState) =>
      opsExecuteCommand(serverState, filePath, command, args)
    );
  }

  async findDefinition(filePath: string, position: Position): Promise<Location[]> {
    return this.withServer(filePath, (serverState) =>
      opsFindDefinition(serverState, filePath, position)
    );
  }

  async findReferences(
    filePath: string,
    position: Position,
    includeDeclaration = true
  ): Promise<Location[]> {
    return this.withServer(filePath, (serverState) =>
      opsFindReferences(serverState, filePath, position, includeDeclaration)
    );
  }

  async documentSymbols(filePath: string): Promise<DocumentSymbol[] | SymbolInformation[]> {
    return this.withServer(filePath, (serverState) => opsGetDocumentSymbols(serverState, filePath));
  }

  async renameSymbol(
    filePath: string,
    position: Position,
    newName: string
  ): Promise<{
    changes?: Record<string, Array<{ range: { start: Position; end: Position }; newText: string }>>;
  }> {
    return this.withServer(filePath, (serverState) =>
      opsRenameSymbol(serverState, filePath, position, newName)
    );
  }

  symbolKindToString(kind: SymbolKind): string {
    return symbolKindToString(kind);
  }

  getValidSymbolKinds(): string[] {
    return getValidSymbolKinds();
  }

  async findSymbolsByName(
    filePath: string,
    symbolName: string,
    symbolKind?: string
  ): Promise<{ matches: SymbolMatch[]; warning?: string }> {
    return this.withServer(filePath, (serverState) =>
      opsFindSymbolsByName(serverState, filePath, symbolName, symbolKind)
    );
  }

  async getDiagnostics(filePath: string): Promise<Diagnostic[]> {
    return this.withServer(filePath, (serverState) => opsGetDiagnostics(serverState, filePath));
  }

  async hover(
    filePath: string,
    position: Position
  ): Promise<{
    contents: string | { kind: string; value: string };
    range?: { start: Position; end: Position };
  } | null> {
    return this.withServer(filePath, (serverState) => opsHover(serverState, filePath, position));
  }

  async workspaceSymbol(query: string): Promise<SymbolInformation[]> {
    const servers = Array.from(this.serverManager.getRunningServers().values());
    if (servers.length === 0) {
      logger.debug('[workspaceSymbol] No LSP servers running\n');
      return [];
    }

    const serverState = servers[0];
    if (!serverState) return [];

    return opsWorkspaceSymbol(serverState, query);
  }

  async workspaceSymbolForFile(filePath: string, query: string): Promise<SymbolInformation[]> {
    return this.withServer(filePath, (serverState) => opsWorkspaceSymbol(serverState, query));
  }

  async synchronizeSemanticFiles(
    anchorFile: string,
    filePaths: string[]
  ): Promise<SemanticSyncProof> {
    return this.withServer(anchorFile, async (anchorServer) => {
      // LSP lifecycle ordering is strict: initialize -> initialized -> didOpen.
      // Source synchronization is part of semantic proof, but it must not race
      // the server's potentially expensive project initialization.
      await awaitServerInitialization(anchorServer);
      const rootDir = resolve(anchorServer.config.rootDir ?? process.cwd());
      const files: Record<string, SemanticFileProof> = {};

      for (const filePath of [...new Set(filePaths)].sort()) {
        await this.withServer(filePath, async (server) => {
          await awaitServerInitialization(server);
          if (server.sessionId !== anchorServer.sessionId) {
            throw new Error(
              `semantic-session-mismatch: ${filePath} uses ${server.sessionId}, expected ${anchorServer.sessionId}`
            );
          }
          const proof = await server.documentManager.synchronize(filePath);
          files[filePath] = {
            file: relative(rootDir, filePath).replaceAll('\\', '/'),
            filePath,
            sourceSha256: proof.sourceSha256,
            version: proof.version,
          };
        });
      }

      const currentAnchor = await this.getServer(anchorFile);
      if (currentAnchor.sessionId !== anchorServer.sessionId) {
        throw new Error(
          `semantic-session-drift: ${anchorServer.sessionId} became ${currentAnchor.sessionId}`
        );
      }
      return { lspSession: anchorServer.sessionId, files };
    });
  }

  async verifySemanticFiles(anchorFile: string, proof: SemanticSyncProof): Promise<void> {
    await this.withServer(anchorFile, async (anchorServer) => {
      if (anchorServer.sessionId !== proof.lspSession) {
        throw new Error(
          `semantic-session-drift: ${proof.lspSession} became ${anchorServer.sessionId}`
        );
      }

      for (const fileProof of Object.values(proof.files)) {
        await this.withServer(fileProof.filePath, async (server) => {
          if (server.sessionId !== proof.lspSession) {
            throw new Error(
              `semantic-session-drift: ${fileProof.file} uses ${server.sessionId}, expected ${proof.lspSession}`
            );
          }
          const actual = server.documentManager.currentSourceSha256(fileProof.filePath);
          if (actual !== fileProof.sourceSha256) {
            throw new Error(
              `semantic-source-drift: ${fileProof.file} changed from ${fileProof.sourceSha256} to ${actual}`
            );
          }
        });
      }
    });
  }

  async findImplementation(filePath: string, position: Position): Promise<Location[]> {
    return this.withServer(filePath, (serverState) =>
      opsFindImplementation(serverState, filePath, position)
    );
  }

  async prepareCallHierarchy(filePath: string, position: Position): Promise<CallHierarchyItem[]> {
    return this.withServer(filePath, (serverState) =>
      opsPrepareCallHierarchy(serverState, filePath, position)
    );
  }

  async incomingCalls(item: CallHierarchyItem): Promise<CallHierarchyIncomingCall[]> {
    const filePath = uriToPath(item.uri);
    return this.withServer(filePath, (serverState) => opsIncomingCalls(serverState, item));
  }

  async outgoingCalls(item: CallHierarchyItem): Promise<CallHierarchyOutgoingCall[]> {
    const filePath = uriToPath(item.uri);
    return this.withServer(filePath, (serverState) => opsOutgoingCalls(serverState, item));
  }

  async preloadServers(debug = true): Promise<void> {
    if (debug) {
      logger.info('Scanning configured server directories for supported file types\n');
    }

    const serversToStart = new Set<LSPServerConfig>();

    // Scan each server's rootDir for its configured extensions
    for (const serverConfig of this.config.servers) {
      const serverDir = serverConfig.rootDir || process.cwd();

      if (debug) {
        logger.info(
          `Scanning ${serverDir} for extensions: ${serverConfig.extensions.join(', ')}\n`
        );
      }

      try {
        const ig = await loadGitignore(serverDir);
        const foundExtensions = await scanDirectoryForExtensions(serverDir, 3, ig, false);

        // Check if any of this server's extensions are found in its rootDir
        const hasMatchingExtensions = serverConfig.extensions.some((ext) =>
          foundExtensions.has(ext)
        );

        if (hasMatchingExtensions) {
          serversToStart.add(serverConfig);
          if (debug) {
            const matchingExts = serverConfig.extensions.filter((ext) => foundExtensions.has(ext));
            logger.info(`Found matching extensions in ${serverDir}: ${matchingExts.join(', ')}\n`);
          }
        }
      } catch (error) {
        if (debug) {
          logger.error(`Failed to scan ${serverDir}: ${error}\n`);
        }
      }
    }

    if (debug) {
      logger.info(`Starting ${serversToStart.size} LSP servers...\n`);
    }

    const startPromises = Array.from(serversToStart).map(async (serverConfig) => {
      try {
        if (debug) {
          logger.info(`Preloading LSP server: ${serverConfig.command.join(' ')}\n`);
        }
        await this.serverManager.getServer(serverConfig);
        if (debug) {
          logger.info(
            `Successfully preloaded LSP server for extensions: ${serverConfig.extensions.join(', ')}\n`
          );
        }
      } catch (error) {
        logger.error(
          `Failed to preload LSP server for ${serverConfig.extensions.join(', ')}: ${error}\n`
        );
      }
    });

    await Promise.all(startPromises);
    if (debug) {
      logger.info('LSP server preloading completed\n');
    }
  }

  dispose(): void {
    this.serverManager.dispose();
  }
}
