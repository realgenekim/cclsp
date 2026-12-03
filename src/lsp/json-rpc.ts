import type { ChildProcess } from 'node:child_process';
import { logger } from '../logger.js';
import type { LSPMessage } from './types.js';

/**
 * Callback for incoming messages that are NOT response correlations.
 * These are server-initiated notifications and requests.
 */
export type MessageHandler = (message: LSPMessage) => void;

export type JsonRpcContext = {
  sessionId?: string;
  workspaceRoot?: string;
  childPid?: number;
};

/**
 * JSON-RPC 2.0 transport over stdio with Content-Length framing.
 *
 * Handles:
 * - Content-Length message framing (send and receive)
 * - JSON-RPC 2.0 encoding/decoding
 * - Request/response correlation via ID tracking
 * - Timeout management for pending requests
 *
 * Does NOT handle LSP semantics (initialization, adapters, diagnostics).
 */
export class JsonRpcTransport {
  private nextId = 1;
  private pendingRequests: Map<
    number,
    {
      method: string;
      startedAt: number;
      resolve: (value: unknown) => void;
      reject: (reason?: unknown) => void;
    }
  > = new Map();
  private buffer = '';

  constructor(
    private readonly process: ChildProcess,
    private readonly onMessage: MessageHandler,
    private readonly context: JsonRpcContext = {}
  ) {
    this.setupStdoutHandler();
  }

  private event(event: string, details: Record<string, unknown>): Record<string, unknown> {
    return {
      event,
      timestamp: new Date().toISOString(),
      lsp_session: this.context.sessionId ?? null,
      workspace_root: this.context.workspaceRoot ?? null,
      child_pid: this.context.childPid ?? null,
      ...details,
    };
  }

  private outstanding(): Array<{ id: number; method: string; elapsed_ms: number }> {
    const now = Date.now();
    return [...this.pendingRequests.entries()].map(([id, request]) => ({
      id,
      method: request.method,
      elapsed_ms: now - request.startedAt,
    }));
  }

  getStatus(): {
    outstanding_count: number;
    outstanding_requests: Array<{ id: number; method: string; elapsed_ms: number }>;
  } {
    const outstandingRequests = this.outstanding();
    return {
      outstanding_count: outstandingRequests.length,
      outstanding_requests: outstandingRequests,
    };
  }

  recordDocumentSync(
    filePath: string,
    action: 'open' | 'change' | 'current',
    sourceSha256: string,
    version: number
  ): void {
    const message = this.event('lsp_document_sync', {
      file: filePath,
      action,
      source_sha256: sourceSha256,
      version,
    });
    const line = `${JSON.stringify(message)}\n`;
    if (action === 'current') logger.debug(line);
    else logger.info(line);
  }

  /**
   * Set up the stdout data handler for Content-Length framing.
   * Parses incoming data into complete JSON-RPC messages.
   */
  private setupStdoutHandler(): void {
    this.process.stdout?.on('data', (data: Buffer) => {
      this.buffer += data.toString();

      while (this.buffer.includes('\r\n\r\n')) {
        const headerEndIndex = this.buffer.indexOf('\r\n\r\n');
        const headerPart = this.buffer.substring(0, headerEndIndex);
        const contentLengthMatch = headerPart.match(/Content-Length: (\d+)/);

        if (contentLengthMatch?.[1]) {
          const contentLength = Number.parseInt(contentLengthMatch[1]);
          const messageStart = headerEndIndex + 4;

          if (this.buffer.length >= messageStart + contentLength) {
            const messageContent = this.buffer.substring(
              messageStart,
              messageStart + contentLength
            );
            this.buffer = this.buffer.substring(messageStart + contentLength);

            try {
              const message: LSPMessage = JSON.parse(messageContent);
              this.handleIncoming(message);
            } catch (error) {
              logger.error(`Failed to parse LSP message: ${error}\n`);
            }
          } else {
            break;
          }
        } else {
          this.buffer = this.buffer.substring(headerEndIndex + 4);
        }
      }
    });
  }

  /**
   * Handle an incoming message: correlate responses, delegate the rest.
   */
  private handleIncoming(message: LSPMessage): void {
    // Response correlation: match responses to pending requests
    if (typeof message.id === 'number' && this.pendingRequests.has(message.id)) {
      const request = this.pendingRequests.get(message.id);
      if (!request) return;
      const { resolve, reject } = request;
      this.pendingRequests.delete(message.id);

      if (message.error) {
        reject(new Error(message.error.message || 'LSP Error'));
      } else {
        resolve(message.result);
      }
    }

    // Delegate notifications and server-initiated requests to the handler
    if (message.method) {
      if (message.id !== undefined) {
        logger.info(
          `${JSON.stringify(
            this.event('lsp_server_request_received', {
              request_id: message.id,
              method: message.method,
            })
          )}\n`
        );
      }
      this.onMessage(message);
    }
  }

  /**
   * Send a raw LSP message with Content-Length framing.
   */
  sendMessage(message: LSPMessage): void {
    const content = JSON.stringify(message);
    const header = `Content-Length: ${Buffer.byteLength(content)}\r\n\r\n`;
    this.process.stdin?.write(header + content);
  }

  /**
   * Send a JSON-RPC request and wait for the correlated response.
   * Returns a promise that resolves with the result or rejects on error/timeout.
   */
  sendRequest(method: string, params: unknown, timeout = 30000): Promise<unknown> {
    const id = this.nextId++;
    const startedAt = Date.now();
    const message: LSPMessage = {
      jsonrpc: '2.0',
      id,
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingRequests.delete(id);
        this.sendNotification('$/cancelRequest', { id });
        logger.warn(
          `${JSON.stringify(
            this.event('lsp_request_timeout', {
              request_id: id,
              method,
              timeout_ms: timeout,
              elapsed_ms: Date.now() - startedAt,
              outstanding_requests: this.outstanding(),
            })
          )}\n`
        );
        reject(new Error(`LSP request timeout: ${method} (${timeout}ms)`));
      }, timeout);

      this.pendingRequests.set(id, {
        method,
        startedAt,
        resolve: (value: unknown) => {
          clearTimeout(timeoutId);
          const elapsed = Date.now() - startedAt;
          const line = `${JSON.stringify(
            this.event('lsp_request_complete', {
              request_id: id,
              method,
              elapsed_ms: elapsed,
              outstanding_count: this.pendingRequests.size,
            })
          )}\n`;
          if (elapsed >= 1000) logger.info(line);
          else logger.debug(line);
          resolve(value);
        },
        reject: (reason?: unknown) => {
          clearTimeout(timeoutId);
          logger.warn(
            `${JSON.stringify(
              this.event('lsp_request_failed', {
                request_id: id,
                method,
                elapsed_ms: Date.now() - startedAt,
                reason: reason instanceof Error ? reason.message : String(reason),
                outstanding_count: this.pendingRequests.size,
              })
            )}\n`
          );
          reject(reason);
        },
      });

      logger.debug(
        `${JSON.stringify(
          this.event('lsp_request_start', {
            request_id: id,
            method,
            timeout_ms: timeout,
            outstanding_count: this.pendingRequests.size,
          })
        )}\n`
      );

      this.sendMessage(message);
    });
  }

  /**
   * Reject all pending requests. Called when the server process exits unexpectedly.
   */
  rejectAllPending(reason: string): void {
    const pending = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const { reject } of pending) {
      reject(new Error(reason));
    }
  }

  /**
   * Send a JSON-RPC notification (no response expected).
   */
  sendNotification(method: string, params: unknown): void {
    const message: LSPMessage = {
      jsonrpc: '2.0',
      method,
      params,
    };
    this.sendMessage(message);
  }
}
