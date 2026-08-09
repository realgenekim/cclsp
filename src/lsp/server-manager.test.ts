import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ServerManager } from './server-manager.js';
import type { LSPMessage, ServerState } from './types.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('LSP server initialization state', () => {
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
    ]);
  });
});
