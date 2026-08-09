#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startHttpServer } from './src/http-server.js';
import { logger } from './src/logger.js';
import { LSPClient } from './src/lsp-client.js';
import { createMcpServer } from './src/mcp-server.js';

// Handle subcommands
const args = process.argv.slice(2);
if (args.length > 0) {
  const subcommand = args[0];

  if (subcommand === 'setup') {
    const { main } = await import('./src/setup.js');
    await main();
    process.exit(0);
  } else if (subcommand !== 'serve-http') {
    console.error(`Unknown subcommand: ${subcommand}`);
    console.error('Available subcommands:');
    console.error('  setup    Configure cclsp for your project');
    console.error('  serve-http [--host 127.0.0.1] [--port 7890]');
    console.error('');
    console.error('Run without arguments to start the MCP server.');
    process.exit(1);
  }
}

async function main() {
  if (args[0] === 'serve-http') {
    const option = (name: string, fallback: string) => {
      const index = args.indexOf(name);
      return index >= 0 ? (args[index + 1] ?? fallback) : fallback;
    };
    const runtime = await startHttpServer({
      host: option('--host', '127.0.0.1'),
      port: Number.parseInt(option('--port', '7890'), 10),
      preload: args.includes('--preload'),
    });
    logger.info(`CCLSP Server running at ${runtime.mcpUrl}\n`);
    const stop = async () => {
      await runtime.close();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  const lspClient = new LSPClient();
  const server = createMcpServer(lspClient);
  process.on('SIGINT', () => {
    lspClient.dispose();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    lspClient.dispose();
    process.exit(0);
  });

  await server.connect(new StdioServerTransport());
  logger.info('CCLSP Server running on stdio\n');

  // Preload LSP servers for file types found in the project
  try {
    await lspClient.preloadServers();
  } catch (error) {
    logger.error(`Failed to preload LSP servers: ${error}\n`);
  }
}

main().catch((error) => {
  logger.error(`Server error: ${error}\n`);
  process.exit(1);
});
