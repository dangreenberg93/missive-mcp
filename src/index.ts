#!/usr/bin/env node

/**
 * Missive MCP Server — stdio entry point
 *
 * Reads MISSIVE_API_TOKEN from env for single-user local mode.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getClient } from './client.js';
import { createMcpServer } from './mcp-server.js';

async function main() {
  // Validate token on startup (fail fast)
  try {
    getClient();
  } catch (error) {
    console.error(
      'Failed to initialize Missive client:',
      error instanceof Error ? error.message : 'Unknown error'
    );
    process.exit(1);
  }

  const server = createMcpServer(() => getClient());

  // Connect via stdio
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error('Fatal error:', error instanceof Error ? error.message : error);
  process.exit(1);
});
