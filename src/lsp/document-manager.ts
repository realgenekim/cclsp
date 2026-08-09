import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { logger } from '../logger.js';
import { pathToUri } from '../utils.js';
import type { JsonRpcTransport } from './json-rpc.js';

/**
 * Manages document lifecycle for a single LSP server.
 *
 * Handles:
 * - Opening files (textDocument/didOpen) with version tracking
 * - Syncing file changes (textDocument/didChange) with version increment
 * - Language ID mapping from file extensions
 * - Tracking which files are open and their current versions
 */
export class DocumentManager {
  private readonly openFiles = new Set<string>();
  private readonly fileVersions = new Map<string, number>();
  private readonly fileHashes = new Map<string, string>();

  constructor(private readonly transport: JsonRpcTransport) {}

  /**
   * Ensure a file is open in the LSP server. If already open, returns false.
   * If not open, reads the file, sends textDocument/didOpen, and returns true.
   */
  async ensureOpen(filePath: string): Promise<boolean> {
    const wasOpen = this.openFiles.has(filePath);
    await this.synchronize(filePath);
    return !wasOpen;
  }

  /**
   * Synchronize the current file bytes to the server and return their proof.
   * JSON-RPC ordering guarantees that a following request observes this
   * didOpen/didChange notification first.
   */
  async synchronize(filePath: string): Promise<{ sourceSha256: string; version: number }> {
    const bytes = readFileSync(filePath);
    const fileContent = bytes.toString('utf-8');
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex');

    if (this.openFiles.has(filePath)) {
      if (this.fileHashes.get(filePath) !== sourceSha256) {
        this.sendChange(filePath, fileContent);
        this.fileHashes.set(filePath, sourceSha256);
        this.transport.recordDocumentSync(
          filePath,
          'change',
          sourceSha256,
          this.getVersion(filePath)
        );
      } else {
        logger.debug(`[DEBUG synchronize] File already current: ${filePath}\n`);
        this.transport.recordDocumentSync(
          filePath,
          'current',
          sourceSha256,
          this.getVersion(filePath)
        );
      }
      return { sourceSha256, version: this.getVersion(filePath) };
    }

    logger.debug(`[DEBUG ensureOpen] Opening file: ${filePath}\n`);

    try {
      const uri = pathToUri(filePath);
      const languageId = getLanguageId(filePath);

      logger.debug(
        `[DEBUG ensureOpen] File content length: ${fileContent.length}, languageId: ${languageId}\n`
      );

      this.transport.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId,
          version: 1,
          text: fileContent,
        },
      });

      this.openFiles.add(filePath);
      this.fileVersions.set(filePath, 1);
      this.fileHashes.set(filePath, sourceSha256);
      this.transport.recordDocumentSync(filePath, 'open', sourceSha256, 1);
      logger.debug(`[DEBUG ensureOpen] File opened successfully: ${filePath}\n`);
      return { sourceSha256, version: 1 };
    } catch (error) {
      logger.debug(`[DEBUG ensureOpen] Failed to open file ${filePath}: ${error}\n`);
      throw error;
    }
  }

  /** Hash the current disk bytes without changing the server snapshot. */
  currentSourceSha256(filePath: string): string {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  }

  /**
   * Send a textDocument/didChange notification with version increment.
   * The file must already be open (call ensureOpen first).
   */
  sendChange(filePath: string, text: string): void {
    const uri = pathToUri(filePath);
    const version = (this.fileVersions.get(filePath) || 1) + 1;
    this.fileVersions.set(filePath, version);

    this.transport.sendNotification('textDocument/didChange', {
      textDocument: {
        uri,
        version,
      },
      contentChanges: [{ text }],
    });
  }

  /**
   * Check if a file is currently open in the LSP server.
   */
  isOpen(filePath: string): boolean {
    return this.openFiles.has(filePath);
  }

  /**
   * Get the current version number for a file.
   */
  getVersion(filePath: string): number {
    return this.fileVersions.get(filePath) || 0;
  }
}

/**
 * Map file extension to LSP language identifier.
 */
export function getLanguageId(filePath: string): string {
  const extension = filePath.split('.').pop()?.toLowerCase();
  const languageMap: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescriptreact',
    js: 'javascript',
    jsx: 'javascriptreact',
    py: 'python',
    go: 'go',
    rs: 'rust',
    c: 'c',
    cpp: 'cpp',
    h: 'c',
    hpp: 'cpp',
    java: 'java',
    jar: 'java',
    class: 'java',
    cs: 'csharp',
    php: 'php',
    rb: 'ruby',
    swift: 'swift',
    kt: 'kotlin',
    scala: 'scala',
    dart: 'dart',
    lua: 'lua',
    sh: 'shellscript',
    bash: 'shellscript',
    json: 'json',
    yaml: 'yaml',
    yml: 'yaml',
    xml: 'xml',
    html: 'html',
    css: 'css',
    scss: 'scss',
    vue: 'vue',
    svelte: 'svelte',
    tf: 'terraform',
    sql: 'sql',
    graphql: 'graphql',
    gql: 'graphql',
    md: 'markdown',
    tex: 'latex',
    elm: 'elm',
    hs: 'haskell',
    ml: 'ocaml',
    clj: 'clojure',
    fs: 'fsharp',
    r: 'r',
    toml: 'toml',
    zig: 'zig',
  };

  return languageMap[extension || ''] || 'plaintext';
}
