import { afterEach, describe, expect, jest, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServerManager, awaitServerInitialization } from './server-manager.js';
import type { LSPMessage, ServerState } from './types.js';

const temporaryDirectories: string[] = [];

function fakeReadyServer(root: string, startTime: number, pid: number): ServerState {
  return {
    sessionId: `lsp-${pid}`,
    process: {
      pid,
      exitCode: null,
      signalCode: null,
      kill: jest.fn(() => true),
    },
    transport: {
      getStatus: () => ({ outstanding_count: 0, outstanding_requests: [] }),
    },
    initialized: true,
    initializationPromise: Promise.resolve(),
    startTime,
    config: { extensions: ['clj'], command: ['clojure-lsp'], rootDir: root },
    defaultTimeout: 10_000,
    initializationTimeout: 120_000,
  } as unknown as ServerState;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('LSP server initialization state', () => {
  // INTENT-TEST: CCLSP-LIFECYCLE-003
  test('workspace-initialization-is-serialized', async () => {
    const firstRoot = mkdtempSync(join(tmpdir(), 'cclsp-init-first-'));
    const secondRoot = mkdtempSync(join(tmpdir(), 'cclsp-init-second-'));
    temporaryDirectories.push(firstRoot, secondRoot);
    const manager = new ServerManager({
      maxConcurrentInitializations: 1,
      autoSweep: false,
    });
    const config = (rootDir: string) => ({
      extensions: ['clj'],
      command: [process.execPath, '-e', 'process.stdin.resume()'],
      rootDir,
      requestTimeout: 5,
      initializationTimeout: 35,
    });

    const first = await manager.getServer(config(firstRoot));
    let secondSpawned = false;
    const secondPromise = manager.getServer(config(secondRoot)).then((state) => {
      secondSpawned = true;
      return state;
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    expect(secondSpawned).toBe(false);
    expect(manager.getPoolStatus()).toMatchObject({
      initializing_workspace_count: 1,
      initializing_workspaces: [resolve(firstRoot)],
      initialization_queue_depth: 1,
    });

    await expect(first.initializationPromise).rejects.toThrow('LSP initialization failed');
    const second = await secondPromise;
    expect(secondSpawned).toBe(true);
    await expect(second.initializationPromise).rejects.toThrow('LSP initialization failed');
    manager.dispose();
  });

  test('uses a separate initialization timeout from interactive requests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cclsp-split-timeout-'));
    temporaryDirectories.push(root);
    const manager = new ServerManager();
    const state = await manager.getServer({
      extensions: ['clj'],
      command: [process.execPath, '-e', 'process.stdin.resume()'],
      rootDir: root,
      requestTimeout: 5,
      initializationTimeout: 35,
    });

    await expect(state.initializationPromise).rejects.toThrow(
      'LSP initialization failed: LSP request timeout: initialize (35ms)'
    );
    expect(state.defaultTimeout).toBe(5);
    manager.dispose();
  });

  test('never publishes a timed-out child as initialized and retains the exact failure', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cclsp-init-timeout-'));
    temporaryDirectories.push(root);
    const manager = new ServerManager();
    const state = await manager.getServer({
      extensions: ['clj'],
      command: [process.execPath, '-e', 'process.stdin.resume()'],
      rootDir: root,
      requestTimeout: 25,
    });

    await expect(state.initializationPromise).rejects.toThrow(
      'LSP initialization failed: LSP request timeout: initialize (25ms)'
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(state.initialized).toBe(false);
    expect(state.initializationError).toBe('LSP request timeout: initialize (25ms)');
    expect(manager.getRunningServers().size).toBe(0);
    expect(manager.getInitializationFailures().get(resolve(root))).toMatchObject({
      reason: 'LSP request timeout: initialize (25ms)',
      child_pid: expect.any(Number),
    });

    await manager.getServer({
      extensions: ['clj'],
      command: [process.execPath, '-e', 'process.stdin.resume()'],
      rootDir: root,
      requestTimeout: 25,
      initializationTimeout: 80,
    });
    expect(manager.getInitializationFailures().has(resolve(root))).toBe(false);
    manager.dispose();
  });

  test('a caller deadline preserves one shared initialization lease', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cclsp-init-lease-'));
    temporaryDirectories.push(root);
    const manager = new ServerManager();
    const config = {
      extensions: ['clj'],
      command: [process.execPath, '-e', 'process.stdin.resume()'],
      rootDir: root,
      requestTimeout: 5,
      initializationTimeout: 80,
    };

    const first = await manager.getServer(config);
    const second = await manager.getServer(config);

    expect(second).toBe(first);
    await expect(awaitServerInitialization(first)).rejects.toThrow(
      'LSP workspace initialization still in progress (5ms)'
    );
    expect(first.process.killed).toBe(false);
    expect(manager.getRunningServers().get(JSON.stringify(config))).toBe(first);

    await expect(first.initializationPromise).rejects.toThrow(
      'LSP initialization failed: LSP request timeout: initialize (80ms)'
    );
    manager.dispose();
  });
});

describe('bounded workspace retention', () => {
  // INTENT-TEST: CCLSP-OBSERVABILITY-001
  test('runtime-status-exposes-cwd-and-pool-state', async () => {
    let now = 700_000;
    const root = resolve(mkdtempSync(join(tmpdir(), 'cclsp-pool-status-')));
    temporaryDirectories.push(root);
    const manager = new ServerManager({
      maxActiveWorkspaces: 4,
      maxResidentWorkspaces: 8,
      idleTtlMs: 600_000,
      now: () => now,
      autoSweep: false,
    });
    const state = fakeReadyServer(root, 100, 401);
    manager.getRunningServers().set(JSON.stringify(state.config), state);
    const release = await manager.acquireWorkspaceLease(root);

    expect(manager.getPoolStatus()).toMatchObject({
      max_active_workspaces: 4,
      max_resident_workspaces: 8,
      idle_ttl_ms: 600_000,
      resident_count: 1,
      active_workspaces: [root],
    });
    expect(manager.getWorkspacePoolStatus(root)).toMatchObject({
      active_leases: 1,
      last_used_at: new Date(now).toISOString(),
      idle_ms: 0,
      eviction_eligible: false,
      eviction_protection: 'leased',
    });
    expect(manager.sweepIdleWorkers()).toEqual([]);

    release();
    now += 600_000;
    expect(manager.sweepIdleWorkers()).toEqual([
      {
        workspace_root: root,
        child_pid: 401,
        reason: 'idle-ttl',
        signal: 'SIGTERM',
      },
    ]);
    expect(state.process.kill).toHaveBeenCalledWith('SIGTERM');
    expect(manager.getRunningServers().size).toBe(0);
    manager.dispose();
  });

  test('resident capacity evicts the exact idle LRU CWD', () => {
    const olderRoot = resolve(mkdtempSync(join(tmpdir(), 'cclsp-pool-older-')));
    const newerRoot = resolve(mkdtempSync(join(tmpdir(), 'cclsp-pool-newer-')));
    temporaryDirectories.push(olderRoot, newerRoot);
    const manager = new ServerManager({
      maxResidentWorkspaces: 2,
      idleTtlMs: 10_000,
      now: () => 500,
      autoSweep: false,
    });
    const older = fakeReadyServer(olderRoot, 100, 501);
    const newer = fakeReadyServer(newerRoot, 200, 502);
    manager.getRunningServers().set(JSON.stringify(older.config), older);
    manager.getRunningServers().set(JSON.stringify(newer.config), newer);

    expect(manager.sweepIdleWorkers(1)).toEqual([
      {
        workspace_root: olderRoot,
        child_pid: 501,
        reason: 'resident-capacity',
        signal: 'SIGTERM',
      },
    ]);
    expect(manager.getRunningServers().has(JSON.stringify(newer.config))).toBe(true);
    manager.dispose();
  });
});

describe('server-initiated LSP requests', () => {
  test('answers the standard requests that otherwise wedge semantic operations', () => {
    const root = mkdtempSync(join(tmpdir(), 'cclsp-server-requests-'));
    temporaryDirectories.push(root);
    const replies: LSPMessage[] = [];
    const manager = new ServerManager();
    const state = {
      config: {
        extensions: ['clj'],
        command: ['clojure-lsp'],
        rootDir: root,
        initializationOptions: { linters: { unusedPublicVar: { level: 'off' } } },
      },
      transport: {
        sendMessage: (message: LSPMessage) => replies.push(message),
      },
    } as unknown as ServerState;
    const handleMessage = (
      manager as unknown as {
        handleMessage: (message: LSPMessage, state: ServerState) => void;
      }
    ).handleMessage.bind(manager);

    handleMessage(
      {
        jsonrpc: '2.0',
        id: 'configuration-1',
        method: 'workspace/configuration',
        params: { items: [{ section: 'clojure-lsp' }, { section: 'clojure' }] },
      },
      state
    );
    handleMessage({ jsonrpc: '2.0', id: 0, method: 'workspace/workspaceFolders' }, state);
    handleMessage({ jsonrpc: '2.0', id: 3, method: 'window/workDoneProgress/create' }, state);
    handleMessage({ jsonrpc: '2.0', id: 4, method: 'client/registerCapability' }, state);
    handleMessage({ jsonrpc: '2.0', id: 5, method: 'workspace/applyEdit' }, state);
    handleMessage({ jsonrpc: '2.0', id: 6, method: 'window/showMessageRequest' }, state);
    handleMessage({ jsonrpc: '2.0', id: 7, method: 'workspace/semanticTokens/refresh' }, state);
    handleMessage({ jsonrpc: '2.0', id: 8, method: 'workspace/unknownFutureRequest' }, state);

    expect(replies).toEqual([
      {
        jsonrpc: '2.0',
        id: 'configuration-1',
        result: [
          { linters: { unusedPublicVar: { level: 'off' } } },
          { linters: { unusedPublicVar: { level: 'off' } } },
        ],
      },
      {
        jsonrpc: '2.0',
        id: 0,
        result: [{ name: 'workspace', uri: pathToFileURL(root).href.replace(/\/$/, '') }],
      },
      { jsonrpc: '2.0', id: 3, result: null },
      { jsonrpc: '2.0', id: 4, result: null },
      {
        jsonrpc: '2.0',
        id: 5,
        result: {
          applied: false,
          failureReason: 'cclsp is a read-only LSP client; use its explicit edit tools',
        },
      },
      { jsonrpc: '2.0', id: 6, result: null },
      { jsonrpc: '2.0', id: 7, result: null },
      {
        jsonrpc: '2.0',
        id: 8,
        error: {
          code: -32601,
          message: 'Unsupported server request: workspace/unknownFutureRequest',
        },
      },
    ]);
  });
});
