import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { logger } from '../logger.js';
import { pathToUri } from '../utils.js';
import { VERSION } from '../version.js';
import { adapterRegistry } from './adapters/registry.js';
import { DiagnosticsCache } from './diagnostics.js';
import { DocumentManager } from './document-manager.js';
import { JsonRpcTransport } from './json-rpc.js';
import type {
  Diagnostic,
  InitializeParams,
  LSPMessage,
  LSPServerConfig,
  ServerState,
} from './types.js';
import { WorkspaceLeaseScheduler } from './workspace-lease-scheduler.js';
import { projectWorkspaceLifecycle } from './workspace-lifecycle.js';
import {
  type WorkspacePoolWorkerFacts,
  planWorkspaceReap,
  workspaceEvictionEligibility,
} from './workspace-pool-policy.js';

export type ServerManagerOptions = {
  maxActiveWorkspaces?: number;
  maxResidentWorkspaces?: number;
  maxConcurrentInitializations?: number;
  maxQueuedLeases?: number;
  idleTtlMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  autoSweep?: boolean;
};

type ReapReason = 'nonresident' | 'idle-ttl' | 'resident-capacity';

export type WorkspaceReapReceipt = {
  workspace_root: string;
  child_pid: number | null;
  reason: ReapReason;
  signal: 'SIGTERM' | null;
};

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Bound one caller's wait without cancelling the shared workspace initialization.
 * The ServerManager owns the initialization lease; callers only decide how long
 * they are willing to wait for it during this request.
 */
export async function awaitServerInitialization(
  serverState: ServerState,
  timeoutMs = serverState.defaultTimeout ?? 30000
): Promise<void> {
  if (serverState.initialized) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      serverState.initializationPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`LSP workspace initialization still in progress (${timeoutMs}ms)`)),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Manages LSP server process lifecycles.
 *
 * Handles:
 * - Spawning server processes with stdio communication
 * - LSP initialization handshake
 * - Adapter auto-detection and integration
 * - Restart timers and manual restart
 * - Concurrency protection (prevents duplicate server starts)
 * - Process cleanup on dispose
 */
export class ServerManager {
  private readonly servers: Map<string, ServerState> = new Map();
  private readonly serversStarting: Map<string, Promise<ServerState>> = new Map();
  private readonly initializationFailures = new Map<
    string,
    { at: string; reason: string; child_pid: number | null }
  >();
  private readonly maxResidentWorkspaces: number;
  private readonly idleTtlMs: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private readonly workspaceLeases: WorkspaceLeaseScheduler;
  private readonly initializationLeases: WorkspaceLeaseScheduler;
  private readonly lastUsedAt = new Map<string, number>();
  private readonly sweepTimer?: ReturnType<typeof setInterval>;

  constructor(options: ServerManagerOptions = {}) {
    const maxActiveWorkspaces =
      options.maxActiveWorkspaces ?? positiveInteger(process.env.CCLSP_MAX_ACTIVE_WORKSPACES, 4);
    this.maxResidentWorkspaces =
      options.maxResidentWorkspaces ??
      positiveInteger(process.env.CCLSP_MAX_RESIDENT_WORKSPACES, 8);
    const maxConcurrentInitializations =
      options.maxConcurrentInitializations ??
      positiveInteger(process.env.CCLSP_MAX_INITIALIZATIONS, 1);
    this.idleTtlMs =
      options.idleTtlMs ?? positiveInteger(process.env.CCLSP_IDLE_TTL_MS, 10 * 60 * 1000);
    this.sweepIntervalMs = options.sweepIntervalMs ?? Math.min(60_000, this.idleTtlMs);
    this.now = options.now ?? Date.now;
    const maxQueuedLeases = options.maxQueuedLeases ?? 64;
    this.workspaceLeases = new WorkspaceLeaseScheduler(maxActiveWorkspaces, maxQueuedLeases);
    this.initializationLeases = new WorkspaceLeaseScheduler(
      maxConcurrentInitializations,
      maxQueuedLeases
    );
    if (options.autoSweep !== false) {
      this.sweepTimer = setInterval(() => this.sweepIdleWorkers(), this.sweepIntervalMs);
      this.sweepTimer.unref?.();
    }
  }

  /**
   * Get or start a server for the given config.
   * Handles concurrency: if a server is already starting, waits for that instead of starting a duplicate.
   */
  async getServer(serverConfig: LSPServerConfig): Promise<ServerState> {
    const key = JSON.stringify(serverConfig);
    const workspaceRoot = resolve(serverConfig.rootDir ?? process.cwd());

    // Check if server already exists
    if (this.servers.has(key)) {
      logger.debug('[DEBUG getServer] Using existing server instance\n');
      const server = this.servers.get(key);
      if (!server) {
        throw new Error('Server exists in map but is undefined');
      }
      this.touchWorkspace(workspaceRoot);
      return server;
    }

    // Check if server is currently starting
    if (this.serversStarting.has(key)) {
      logger.debug('[DEBUG getServer] Waiting for server startup in progress\n');
      const startPromise = this.serversStarting.get(key);
      if (!startPromise) {
        throw new Error('Server start promise exists in map but is undefined');
      }
      return await startPromise;
    }

    // Start new server with concurrency protection
    logger.debug('[DEBUG getServer] Starting new server instance\n');
    const startPromise = this.startServerWithInitializationLease(serverConfig);
    this.serversStarting.set(key, startPromise);

    try {
      const serverState = await startPromise;
      this.servers.set(key, serverState);
      this.touchWorkspace(workspaceRoot);
      this.serversStarting.delete(key);
      logger.debug('[DEBUG getServer] Server started and cached\n');
      return serverState;
    } catch (error) {
      this.serversStarting.delete(key);
      throw error;
    }
  }

  /**
   * Hold one root-level semantic lease for the complete operation. A fifth
   * distinct root waits; nested work in the same root shares the active slot.
   */
  async withServerLease<T>(
    serverConfig: LSPServerConfig,
    operation: (serverState: ServerState) => Promise<T>
  ): Promise<T> {
    const workspaceRoot = resolve(serverConfig.rootDir ?? process.cwd());
    const release = await this.acquireWorkspaceLease(workspaceRoot);
    try {
      return await operation(await this.getServer(serverConfig));
    } finally {
      release();
    }
  }

  async acquireWorkspaceLease(workspaceRoot: string): Promise<() => void> {
    const canonicalRoot = resolve(workspaceRoot);
    const releaseLease = await this.workspaceLeases.acquire(canonicalRoot);
    this.touchWorkspace(canonicalRoot);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.touchWorkspace(canonicalRoot);
      releaseLease();
      this.sweepIdleWorkers();
    };
  }

  getPoolStatus(): Record<string, unknown> {
    return {
      max_active_workspaces: this.workspaceLeases.status().maxActiveWorkspaces,
      max_resident_workspaces: this.maxResidentWorkspaces,
      max_concurrent_initializations: this.initializationLeases.status().maxActiveWorkspaces,
      idle_ttl_ms: this.idleTtlMs,
      resident_count: this.servers.size,
      active_workspace_count: this.workspaceLeases.status().activeWorkspaceCount,
      active_workspaces: this.workspaceLeases.status().activeWorkspaces,
      lease_queue_depth: this.workspaceLeases.status().queueDepth,
      queued_workspaces: this.workspaceLeases.status().queuedWorkspaces,
      initializing_workspace_count: this.initializationLeases.status().activeWorkspaceCount,
      initializing_workspaces: this.initializationLeases.status().activeWorkspaces,
      initialization_queue_depth: this.initializationLeases.status().queueDepth,
    };
  }

  getWorkspacePoolStatus(workspaceRoot: string): {
    active_leases: number;
    last_used_at: string | null;
    idle_ms: number | null;
    eviction_eligible: boolean;
    eviction_protection: string | null;
  } {
    const canonicalRoot = resolve(workspaceRoot);
    const state = [...this.servers.values()].find(
      (candidate) => resolve(candidate.config.rootDir ?? process.cwd()) === canonicalRoot
    );
    const lastUsed = this.lastUsedAt.get(canonicalRoot);
    if (!state) {
      return {
        active_leases: this.workspaceLeases.leaseCount(canonicalRoot),
        last_used_at: lastUsed === undefined ? null : new Date(lastUsed).toISOString(),
        idle_ms: lastUsed === undefined ? null : Math.max(0, this.now() - lastUsed),
        eviction_eligible: false,
        eviction_protection: 'not-resident',
      };
    }
    const facts = this.workerFacts(state);
    const eligibility = workspaceEvictionEligibility(facts, this.now(), this.idleTtlMs);
    return {
      active_leases: facts.activeLeases,
      last_used_at: new Date(facts.lastUsedAt).toISOString(),
      idle_ms: eligibility.idleMs,
      eviction_eligible: eligibility.eligible,
      eviction_protection: eligibility.reason ?? null,
    };
  }

  sweepIdleWorkers(incomingResidents = 0): WorkspaceReapReceipt[] {
    const plan = planWorkspaceReap({
      workers: [...this.servers.values()].map((state) => this.workerFacts(state)),
      now: this.now(),
      idleTtlMs: this.idleTtlMs,
      maxResidentWorkspaces: this.maxResidentWorkspaces,
      incomingResidents,
    });
    const receipts = [
      ...plan.nonresidentRemovals.map((workspaceRoot) => ({
        workspaceRoot,
        reason: 'nonresident' as const,
      })),
      ...plan.expired.map((workspaceRoot) => ({
        workspaceRoot,
        reason: 'idle-ttl' as const,
      })),
      ...plan.capacityEvictions.map((workspaceRoot) => ({
        workspaceRoot,
        reason: 'resident-capacity' as const,
      })),
    ].map(({ workspaceRoot, reason }) => this.reapWorkspace(workspaceRoot, reason));
    return receipts.filter((receipt): receipt is WorkspaceReapReceipt => receipt !== undefined);
  }

  private ensureResidentCapacity(incomingResidents: number): void {
    this.sweepIdleWorkers(incomingResidents);
    const shortfall = Math.max(
      0,
      this.servers.size + incomingResidents - this.maxResidentWorkspaces
    );
    if (shortfall > 0) {
      throw new Error(
        `lsp-resident-capacity-exhausted: ${shortfall} resident slot(s) unavailable because every worker is protected`
      );
    }
  }

  /**
   * Get all currently running servers.
   */
  getRunningServers(): Map<string, ServerState> {
    return this.servers;
  }

  getInitializationFailures(): Map<
    string,
    { at: string; reason: string; child_pid: number | null }
  > {
    return this.initializationFailures;
  }

  /** Stop only servers whose exact configuration is no longer present. */
  retainConfigurations(configurations: LSPServerConfig[]): string[] {
    const retained = new Set(configurations.map((configuration) => JSON.stringify(configuration)));
    const removed: string[] = [];

    for (const [key, serverState] of this.servers.entries()) {
      if (retained.has(key)) continue;
      this.servers.delete(key);
      const workspaceRoot = resolve(serverState.config.rootDir ?? process.cwd());
      this.lastUsedAt.delete(workspaceRoot);
      if (serverState.restartTimer) clearTimeout(serverState.restartTimer);
      serverState.process.kill();
      removed.push(serverState.config.rootDir ?? serverState.config.command.join(' '));
    }

    return removed;
  }

  /**
   * Terminate all running servers and clean up resources.
   */
  dispose(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const serverState of this.servers.values()) {
      if (serverState.restartTimer) {
        clearTimeout(serverState.restartTimer);
      }
      serverState.process.kill();
    }
    this.servers.clear();
    this.lastUsedAt.clear();
  }

  private touchWorkspace(workspaceRoot: string): void {
    this.lastUsedAt.set(resolve(workspaceRoot), this.now());
  }

  private workerFacts(serverState: ServerState): WorkspacePoolWorkerFacts {
    const workspaceRoot = resolve(serverState.config.rootDir ?? process.cwd());
    return {
      workspaceRoot,
      lifecycle: projectWorkspaceLifecycle({
        running: this.servers.has(JSON.stringify(serverState.config)),
        initialized: serverState.initialized,
        initializationError: serverState.initializationError,
        childExited: serverState.process.exitCode != null || serverState.process.signalCode != null,
      }),
      activeLeases: this.workspaceLeases.leaseCount(workspaceRoot),
      outstandingRequests: serverState.transport.getStatus().outstanding_count,
      lastUsedAt: this.lastUsedAt.get(workspaceRoot) ?? serverState.startTime,
    };
  }

  private reapWorkspace(
    workspaceRoot: string,
    reason: ReapReason
  ): WorkspaceReapReceipt | undefined {
    const canonicalRoot = resolve(workspaceRoot);
    const entry = [...this.servers.entries()].find(
      ([, state]) => resolve(state.config.rootDir ?? process.cwd()) === canonicalRoot
    );
    if (!entry) return undefined;
    const [key, state] = entry;
    const eligibility = workspaceEvictionEligibility(
      this.workerFacts(state),
      this.now(),
      this.idleTtlMs
    );
    if (reason !== 'nonresident' && !eligibility.eligible) return undefined;

    // INTENT: CCLSP-LIFECYCLE-001
    // Remove routing authority before TERM so no new request can attach.
    this.servers.delete(key);
    this.lastUsedAt.delete(canonicalRoot);
    if (state.restartTimer) clearTimeout(state.restartTimer);
    const alreadyExited = state.process.exitCode != null || state.process.signalCode != null;
    if (!alreadyExited) state.process.kill('SIGTERM');
    const receipt: WorkspaceReapReceipt = {
      workspace_root: canonicalRoot,
      child_pid: state.process.pid ?? null,
      reason,
      signal: alreadyExited ? null : 'SIGTERM',
    };
    logger.warn(
      `${JSON.stringify({ event: 'lsp_workspace_reaped', timestamp: new Date(this.now()).toISOString(), ...receipt })}\n`
    );
    return receipt;
  }

  /** INTENT: CCLSP-LIFECYCLE-003 */
  private async startServerWithInitializationLease(
    serverConfig: LSPServerConfig
  ): Promise<ServerState> {
    const workspaceRoot = resolve(serverConfig.rootDir ?? process.cwd());
    const release = await this.initializationLeases.acquire(workspaceRoot);
    try {
      this.ensureResidentCapacity(1);
      const state = await this.startServer(serverConfig);
      this.touchWorkspace(workspaceRoot);
      void state.initializationPromise.then(release, release);
      return state;
    } catch (error) {
      release();
      throw error;
    }
  }

  private isPylspServer(serverConfig: LSPServerConfig): boolean {
    return serverConfig.command.some((cmd) => cmd.includes('pylsp'));
  }

  private async startServer(serverConfig: LSPServerConfig): Promise<ServerState> {
    const [command, ...args] = serverConfig.command;
    if (!command) {
      throw new Error('No command specified in server config');
    }
    this.initializationFailures.delete(resolve(serverConfig.rootDir ?? process.cwd()));
    const childProcess = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: serverConfig.rootDir || process.cwd(),
    });

    let initializationResolve: (() => void) | undefined;
    let initializationReject: ((reason?: unknown) => void) | undefined;
    const initializationPromise = new Promise<void>((resolve, reject) => {
      initializationResolve = resolve;
      initializationReject = reject;
    });
    // Preloading starts servers before an operation awaits this promise. Mark
    // the rejection handled here while preserving rejection for later awaits.
    void initializationPromise.catch(() => undefined);

    // Auto-detect adapter for this server
    const adapter = adapterRegistry.getAdapter(serverConfig);
    if (adapter) {
      logger.info(
        `Using adapter "${adapter.name}" for server: ${serverConfig.command.join(' ')}\n`
      );
    }

    const sessionId = `lsp-${randomUUID()}`;

    // Create transport with message handler for non-response messages
    const transport = new JsonRpcTransport(
      childProcess,
      (message: LSPMessage) => {
        this.handleMessage(message, serverState);
      },
      {
        sessionId,
        workspaceRoot: resolve(serverConfig.rootDir ?? process.cwd()),
        childPid: childProcess.pid,
      }
    );

    const documentManager = new DocumentManager(transport);
    const diagnosticsCache = new DiagnosticsCache();

    const defaultTimeout = serverConfig.requestTimeout ?? 30000;
    const initializationTimeout = serverConfig.initializationTimeout ?? defaultTimeout;

    const serverState: ServerState = {
      sessionId,
      process: childProcess,
      transport,
      documentManager,
      initialized: false,
      initializationError: undefined,
      initializationPromise,
      startTime: Date.now(),
      config: serverConfig,
      restartTimer: undefined,
      diagnosticsCache,
      adapter,
      defaultTimeout,
      initializationTimeout,
    };

    // Store the resolve function to call when initialized notification is received
    serverState.initializationResolve = initializationResolve;

    childProcess.stderr?.on('data', (data: Buffer) => {
      // Forward LSP server stderr directly to MCP stderr
      process.stderr.write(data);
    });

    // Handle server process exit (intentional restarts already remove from servers map)
    childProcess.on('exit', (code, signal) => {
      const key = JSON.stringify(serverConfig);
      const desc = serverConfig.command.join(' ');
      const wasIntentional = !this.servers.has(key);

      if (!wasIntentional) {
        logger.warn(`LSP server exited unexpectedly: ${desc} (code: ${code}, signal: ${signal})\n`);
      } else {
        logger.debug(`LSP server exited: ${desc} (code: ${code}, signal: ${signal})\n`);
      }

      // Reject any pending requests so callers get errors instead of hanging
      transport.rejectAllPending(`LSP server process exited (code: ${code}, signal: ${signal})`);

      // Clean up state so next request triggers a fresh server start
      // (no-op for intentional restarts since restartServer already deleted the key)
      if (serverState.restartTimer) {
        clearTimeout(serverState.restartTimer);
        serverState.restartTimer = undefined;
      }
      if (this.servers.get(key) === serverState) {
        this.servers.delete(key);
        this.lastUsedAt.delete(resolve(serverConfig.rootDir ?? process.cwd()));
      }
    });

    childProcess.on('error', (error) => {
      const key = JSON.stringify(serverConfig);
      const desc = serverConfig.command.join(' ');
      logger.error(`LSP server process error: ${desc}: ${error}\n`);

      // Reject pending requests and clean up so next request starts fresh
      transport.rejectAllPending(`LSP server process error: ${error.message}`);
      if (this.servers.get(key) === serverState) {
        this.servers.delete(key);
        this.lastUsedAt.delete(resolve(serverConfig.rootDir ?? process.cwd()));
      }
    });

    // Initialize the server
    const initializeParams: InitializeParams = {
      processId: childProcess.pid || null,
      clientInfo: { name: 'cclsp', version: VERSION },
      capabilities: {
        textDocument: {
          synchronization: {
            didOpen: true,
            didChange: true,
            didClose: true,
          },
          definition: { linkSupport: false },
          references: {
            includeDeclaration: true,
            dynamicRegistration: false,
          },
          rename: { prepareSupport: false },
          documentSymbol: {
            symbolKind: {
              valueSet: [
                1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
                24, 25, 26,
              ],
            },
            hierarchicalDocumentSymbolSupport: true,
          },
          completion: {
            completionItem: {
              snippetSupport: true,
            },
          },
          hover: {},
          signatureHelp: {},
          diagnostic: {
            dynamicRegistration: false,
            relatedDocumentSupport: false,
          },
        },
        workspace: {
          workspaceEdit: {
            documentChanges: true,
          },
          workspaceFolders: true,
        },
      },
      rootUri: pathToUri(serverConfig.rootDir || process.cwd()),
      workspaceFolders: [
        {
          uri: pathToUri(serverConfig.rootDir || process.cwd()),
          name: 'workspace',
        },
      ],
    };

    // Handle initializationOptions with backwards compatibility for pylsp
    if (serverConfig.initializationOptions !== undefined) {
      initializeParams.initializationOptions = serverConfig.initializationOptions;
    } else if (this.isPylspServer(serverConfig)) {
      // Backwards compatibility: provide default pylsp settings when none are specified
      initializeParams.initializationOptions = {
        settings: {
          pylsp: {
            plugins: {
              jedi_completion: { enabled: true },
              jedi_definition: { enabled: true },
              jedi_hover: { enabled: true },
              jedi_references: { enabled: true },
              jedi_signature_help: { enabled: true },
              jedi_symbols: { enabled: true },
              pylint: { enabled: false },
              pycodestyle: { enabled: false },
              pyflakes: { enabled: false },
              yapf: { enabled: false },
              rope_completion: { enabled: false },
            },
          },
        },
      };
    }

    // Allow adapter to customize initialization parameters
    const finalParams = adapter?.customizeInitializeParams
      ? adapter.customizeInitializeParams(initializeParams)
      : initializeParams;

    // Fire initialize request in the background — don't block server startup.
    // Individual operations await serverState.initializationPromise before making requests.
    transport
      .sendRequest('initialize', finalParams, initializationTimeout)
      .then(() => {
        this.initializationFailures.delete(resolve(serverConfig.rootDir ?? process.cwd()));
        transport.sendNotification('initialized', {});
        logger.debug(
          `[DEBUG startServer] Initialize response received for ${serverConfig.command.join(' ')}, sent initialized notification\n`
        );
        // Resolve initializationPromise after a short delay to allow the server
        // to process the initialized notification
        setTimeout(() => {
          serverState.initialized = true;
          serverState.initializationError = undefined;
          initializationReject = undefined;
          if (serverState.initializationResolve) {
            serverState.initializationResolve();
            serverState.initializationResolve = undefined;
          }
        }, 500);
      })
      .catch((error) => {
        const reason = error instanceof Error ? error.message : String(error);
        logger.error(
          `[DEBUG startServer] Initialize failed for ${serverConfig.command.join(' ')}: ${error}\n`
        );
        serverState.initialized = false;
        serverState.initializationError = reason;
        this.initializationFailures.set(resolve(serverConfig.rootDir ?? process.cwd()), {
          at: new Date().toISOString(),
          reason,
          child_pid: childProcess.pid ?? null,
        });
        initializationReject?.(new Error(`LSP initialization failed: ${reason}`));
        initializationReject = undefined;
        serverState.initializationResolve = undefined;
        const key = JSON.stringify(serverConfig);
        this.servers.delete(key);
        childProcess.kill();
      });

    // Set up auto-restart timer if configured
    this.setupRestartTimer(serverState);

    return serverState;
  }

  private handleMessage(message: LSPMessage, serverState?: ServerState) {
    // Handle notifications and requests from server
    // (Response correlation is handled by JsonRpcTransport)
    if (message.method && serverState) {
      const { adapter } = serverState;

      if (message.id !== undefined && this.handleStandardServerRequest(message, serverState)) {
        return;
      }

      // Try adapter-specific handlers first for custom requests
      if (message.id !== undefined && adapter?.handleRequest) {
        adapter
          .handleRequest(message.method, message.params, serverState)
          .then((result) => {
            // Send response back to server via transport
            serverState.transport.sendMessage({
              jsonrpc: '2.0',
              id: message.id,
              result,
            });
          })
          .catch((error) => {
            this.rejectUnsupportedServerRequest(message, serverState, error);
          });
        return;
      }

      // JSON-RPC requests always require a response. Silent omission wedges
      // servers that wait for their client before completing initialization.
      if (message.id !== undefined) {
        this.rejectUnsupportedServerRequest(message, serverState);
        return;
      }

      // Try adapter-specific notification handlers
      if (!message.id && adapter?.handleNotification) {
        const handled = adapter.handleNotification(message.method, message.params, serverState);
        if (handled) {
          return;
        }
      }

      // Standard LSP message handling
      if (message.method === 'initialized') {
        logger.debug('[DEBUG handleMessage] Received initialized notification from server\n');
        serverState.initialized = true;
        // Resolve the initialization promise
        const resolve = serverState.initializationResolve;
        if (resolve) {
          resolve();
          serverState.initializationResolve = undefined;
        }
      } else if (message.method === 'textDocument/publishDiagnostics') {
        // Handle diagnostic notifications from the server
        const params = message.params as {
          uri: string;
          diagnostics: Diagnostic[];
          version?: number;
        };
        if (params?.uri) {
          logger.debug(
            `[DEBUG handleMessage] Received publishDiagnostics for ${params.uri} with ${params.diagnostics?.length || 0} diagnostics${params.version !== undefined ? ` (version: ${params.version})` : ''}\n`
          );
          serverState.diagnosticsCache.update(params.uri, params.diagnostics || [], params.version);
        }
      }
    }
  }

  /**
   * Answer requests that an LSP server is allowed to send to its client.
   * Leaving one of these requests unanswered can wedge later semantic work
   * while both processes still appear healthy.
   */
  private handleStandardServerRequest(message: LSPMessage, serverState: ServerState): boolean {
    if (message.id === undefined || !message.method) return false;

    let result: unknown;
    switch (message.method) {
      case 'window/workDoneProgress/create':
      case 'window/showMessageRequest':
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'workspace/semanticTokens/refresh':
      case 'workspace/codeLens/refresh':
      case 'workspace/inlayHint/refresh':
      case 'workspace/diagnostic/refresh':
        result = null;
        break;
      case 'workspace/workspaceFolders': {
        const root = resolve(serverState.config.rootDir ?? process.cwd());
        result = [{ name: 'workspace', uri: pathToUri(root) }];
        break;
      }
      case 'workspace/configuration': {
        const items = (message.params as { items?: unknown[] } | undefined)?.items ?? [];
        const configuration = serverState.config.initializationOptions ?? {};
        result = items.map(() => configuration);
        break;
      }
      case 'workspace/applyEdit':
        result = {
          applied: false,
          failureReason: 'cclsp is a read-only LSP client; use its explicit edit tools',
        };
        break;
      default:
        return false;
    }

    serverState.transport.sendMessage({
      jsonrpc: '2.0',
      id: message.id,
      result,
    });
    logger.debug(`[DEBUG handleMessage] Answered server request ${message.method}\n`);
    return true;
  }

  private rejectUnsupportedServerRequest(
    message: LSPMessage,
    serverState: ServerState,
    cause?: unknown
  ): void {
    serverState.transport.sendMessage({
      jsonrpc: '2.0',
      id: message.id,
      error: {
        code: -32601,
        message: `Unsupported server request: ${message.method ?? '<missing method>'}`,
      },
    });
    logger.warn(
      `${JSON.stringify({
        event: 'lsp_server_request_unsupported',
        timestamp: new Date().toISOString(),
        lsp_session: serverState.sessionId,
        workspace_root: resolve(serverState.config.rootDir ?? process.cwd()),
        child_pid: serverState.process?.pid ?? null,
        request_id: message.id,
        method: message.method ?? null,
        cause: cause instanceof Error ? cause.message : cause ? String(cause) : null,
      })}\n`
    );
  }

  private setupRestartTimer(serverState: ServerState): void {
    if (serverState.config.restartInterval && serverState.config.restartInterval > 0) {
      // Minimum interval is 0.1 minutes (6 seconds) for testing, practical minimum is 1 minute
      const minInterval = 0.1;
      const actualInterval = Math.max(serverState.config.restartInterval, minInterval);
      const intervalMs = actualInterval * 60 * 1000; // Convert minutes to milliseconds

      logger.debug(
        `[DEBUG setupRestartTimer] Setting up restart timer for ${actualInterval} minutes\n`
      );

      serverState.restartTimer = setTimeout(() => {
        this.restartServer(serverState);
      }, intervalMs);
    }
  }

  private async restartServer(serverState: ServerState): Promise<void> {
    const key = JSON.stringify(serverState.config);
    logger.info(
      `[DEBUG restartServer] Restarting LSP server for ${serverState.config.command.join(' ')}\n`
    );

    // Clear existing timer
    if (serverState.restartTimer) {
      clearTimeout(serverState.restartTimer);
      serverState.restartTimer = undefined;
    }

    // Terminate old server
    serverState.process.kill();

    // Remove from servers map
    this.servers.delete(key);

    try {
      // Start new server
      const newServerState = await this.startServerWithInitializationLease(serverState.config);
      this.servers.set(key, newServerState);

      logger.info(
        `[DEBUG restartServer] Successfully restarted LSP server for ${serverState.config.command.join(' ')}\n`
      );
    } catch (error) {
      logger.error(`[DEBUG restartServer] Failed to restart LSP server: ${error}\n`);
    }
  }
}
