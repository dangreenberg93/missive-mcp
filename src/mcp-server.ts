/**
 * Builds the MCP server with every tool registered. Shared by the stdio and HTTP entry points.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { loadMcpInstructions } from './instructions.js';
import { toolAnnotations } from './tool-catalog.js';
import type { ClientResolver } from './types/tools.js';
import { registerReferenceTools } from './tools/reference.js';
import { registerConversationTools } from './tools/conversations.js';
import { registerMessageTools } from './tools/messages.js';
import { registerDraftTools } from './tools/drafts.js';
import { registerAttachmentTools } from './tools/attachments.js';
import { registerContactTools } from './tools/contacts.js';
import { registerManagementTools } from './tools/management.js';
import { registerTaskTools } from './tools/tasks.js';

/**
 * Every tool gets its read/write annotations and a strict input schema. Without strict, an
 * argument the tool does not know is dropped silently: create_draft called with a `conversation`
 * id used to make a draft outside the thread and report success.
 */
function applyToolPolicy(server: McpServer): void {
  const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  const registerWithPolicy = (
    name: string,
    config: { title?: string; inputSchema?: z.ZodRawShape },
    handler: unknown
  ) =>
    registerTool(
      name,
      {
        ...config,
        inputSchema: z.object(config.inputSchema ?? {}).strict(),
        annotations: toolAnnotations(name, config.title),
      },
      handler
    );
  server.registerTool = registerWithPolicy as unknown as McpServer['registerTool'];
}

export function createMcpServer(resolveClient: ClientResolver): McpServer {
  const server = new McpServer(
    { name: 'missive-mcp', version: '1.1.0' },
    { instructions: loadMcpInstructions() }
  );
  applyToolPolicy(server);

  registerReferenceTools(server, resolveClient);
  registerConversationTools(server, resolveClient);
  registerMessageTools(server, resolveClient);
  registerDraftTools(server, resolveClient);
  registerAttachmentTools(server, resolveClient);
  registerContactTools(server, resolveClient);
  registerManagementTools(server, resolveClient);
  registerTaskTools(server, resolveClient);

  return server;
}
