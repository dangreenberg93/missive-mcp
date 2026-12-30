/**
 * Builds the MCP server with every tool registered. Shared by the stdio and HTTP entry points.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult, ListToolsResult } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod';
import { loadMcpInstructions } from './instructions.js';
import { toolAnnotations } from './tool-catalog.js';
import type { OfficialTools } from './official/tools.js';
import type { ClientResolver } from './types/tools.js';
import { registerReferenceTools } from './tools/reference.js';
import { registerConversationTools } from './tools/conversations.js';
import { registerFindTools } from './tools/find.js';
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

type Handler = (request: unknown, extra: unknown) => Promise<unknown>;

/** Adds the tools of Missive's own server to ours. Ours win if a name is in both. */
function addOfficialTools(server: McpServer, official: OfficialTools): void {
  // McpServer describes tools with Zod and has no hook for ready-made JSON schemas, so wrap its handlers.
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, Handler> })._requestHandlers;
  const listOurs = handlers.get('tools/list');
  const callOurs = handlers.get('tools/call');
  if (!listOurs || !callOurs) throw new Error('The MCP SDK changed: tool handlers not found');

  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const [ours, theirs] = await Promise.all([listOurs(request, extra) as Promise<ListToolsResult>, official.list()]);
    return { ...ours, tools: [...ours.tools, ...theirs] };
  });
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args = {} } = request.params;
    return official.has(name) ? official.call(name, args) : (callOurs(request, extra) as Promise<CallToolResult>);
  });
}

export function createMcpServer(resolveClient: ClientResolver, official?: OfficialTools): McpServer {
  const server = new McpServer(
    { name: 'missive-mcp', version: '1.1.0' },
    { instructions: loadMcpInstructions() }
  );
  applyToolPolicy(server);

  registerReferenceTools(server, resolveClient);
  registerConversationTools(server, resolveClient);
  registerFindTools(server, resolveClient);
  registerMessageTools(server, resolveClient);
  registerDraftTools(server, resolveClient);
  registerAttachmentTools(server, resolveClient);
  registerContactTools(server, resolveClient);
  registerManagementTools(server, resolveClient);
  registerTaskTools(server, resolveClient);
  if (official) addOfficialTools(server, official);

  return server;
}
