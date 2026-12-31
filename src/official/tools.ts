/**
 * Tools passed through to Missive's own MCP server.
 *
 * Descriptions and input schemas come from Missive at run time, so they stay current. Only the
 * tools listed here pass: a new one from Missive must be added by hand, and anything that sends
 * email never is. A user without an approval simply does not see these tools.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { kindAnnotations, type ToolKind } from '../tool-catalog.js';
import { errorResult } from '../tools/result.js';
import { OFFICIAL_MCP_URL, OfficialSignInError, officialToken } from './connection.js';

const PASSED_THROUGH: Record<string, ToolKind> = {
  search_conversations: 'read',
  get_search_results: 'read',
  search_mailboxes: 'read',
  change_labels: 'destructive',
  search_responses: 'read',
  list_accounts: 'read',
  list_calendars: 'read',
  get_calendar_events: 'read',
  manage_calendar_events: 'destructive',
  search_rules: 'read',
  get_rule_options: 'read',
  manage_rules: 'destructive',
  list_ai_integrations: 'read',
  create_attachment_upload: 'write',
};

/** Tools of ours that call one of theirs with a narrower set of arguments. */
const NARROWED: Record<string, { kind: ToolKind; target: string; fixed?: Record<string, unknown>; tool: Omit<Tool, 'name'> }> = {
  archive_conversation: {
    kind: 'destructive',
    target: 'update_conversation',
    tool: {
      title: 'Archive or Snooze',
      description:
        "Archives, snoozes or unarchives a conversation in the user's own Inbox only. Teammates keep it as it is. To close it for everyone, use update_conversation.",
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: { type: 'string', format: 'uuid', description: 'Conversation ID' },
          archive: { type: 'boolean', const: true, description: 'Take it out of the Inbox' },
          unarchive: { type: 'boolean', const: true, description: 'Put it back in the Inbox, ending any snooze' },
          snooze_until: {
            type: 'string',
            description: "Archive it until this time, in ISO 8601 in the user's timezone, e.g. 2027-03-15T09:00:00",
          },
          unsnooze_on_reply: { type: 'boolean', description: 'With snooze_until: come back early on a reply' },
        },
        required: ['conversation_id'],
        additionalProperties: false,
      },
    },
  },
  attach_uploads_to_draft: {
    kind: 'destructive',
    target: 'compose_draft',
    fixed: { mode: 'update' },
    tool: {
      title: 'Attach Uploads to Draft',
      description:
        'Attaches files uploaded with create_attachment_upload (up to 25 MB each) to an email draft. The text and table are left alone. Do this last: a draft with more than 7 MB of files cannot be changed with update_draft or sent with send_draft, and has to be sent from Missive.',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: { type: 'string', format: 'uuid', description: 'Conversation of the draft' },
          draft_id: { type: 'string', format: 'uuid', description: 'The draft' },
          add_attachment_ids: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            description: 'attachment_id of each uploaded file',
          },
        },
        required: ['conversation_id', 'draft_id', 'add_attachment_ids'],
        additionalProperties: false,
      },
    },
  },
};

export const OFFICIAL_TOOL_NAMES = [...Object.keys(PASSED_THROUGH), ...Object.keys(NARROWED)];

/** Missive's descriptions name tools that are called something else here. */
function inOurNames(value: unknown): unknown {
  if (typeof value === 'string') {
    return value
      .replace(/\bget_conversations\b/g, 'get_conversation_timeline')
      .replace(/\bcompose_draft\b/g, 'attach_uploads_to_draft')
      .replace(/\bsearch_shared_labels\b/g, 'list_shared_labels')
      .replace(/\bsearch_teams\b/g, 'list_teams')
      .replace(/\bsearch_users\b/g, 'list_users');
  }
  if (Array.isArray(value)) return value.map(inOurNames);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inOurNames(item)]));
  }
  return value;
}

const TOOLS_TTL_MS = 60 * 60 * 1000;
const CALL_TIMEOUT_MS = 60_000;

interface Session {
  token: string;
  client: Promise<Client>;
}
const sessions = new Map<string, Session>();
const toolLists = new Map<string, { tools: Tool[]; until: number }>();

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'missive-mcp', version: '1.1.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(OFFICIAL_MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
    { timeout: 15_000 }
  );
  return client;
}

const isAuthFailure = (error: unknown) =>
  error instanceof UnauthorizedError || (error instanceof StreamableHTTPError && error.code === 401);

/** Runs `use` with a connected client. A refused token was not acted on, so it is safe to retry once. */
async function withClient<T>(userId: string, use: (client: Client) => Promise<T>): Promise<T> {
  let rejected: string | undefined;
  for (;;) {
    const token = await officialToken(userId, rejected);
    let session = sessions.get(userId);
    if (session?.token !== token) {
      session = { token, client: connect(token) };
      sessions.set(userId, session);
    }
    try {
      return await use(await session.client);
    } catch (error) {
      if (sessions.get(userId) === session) sessions.delete(userId);
      if (!isAuthFailure(error)) throw error;
      if (rejected) throw new OfficialSignInError();
      rejected = token;
    }
  }
}

export interface OfficialTools {
  list(): Promise<Tool[]>;
  has(name: string): boolean;
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

export function officialToolsFor(userId: string): OfficialTools {
  return {
    /** Never throws: without Missive's server, our own tools must still be listed. */
    async list() {
      const cached = toolLists.get(userId);
      if (cached && cached.until > Date.now()) return cached.tools;
      try {
        const { tools: theirs } = await withClient(userId, (client) => client.listTools(undefined, { timeout: 15_000 }));
        const byName = new Map(theirs.map((tool) => [tool.name, tool]));
        const tools: Tool[] = [];
        for (const [name, kind] of Object.entries(PASSED_THROUGH)) {
          const tool = byName.get(name);
          if (!tool) continue;
          const title = tool.title ?? tool.annotations?.title ?? titleOf(name);
          tools.push({
            name,
            title,
            description: inOurNames(tool.description ?? '') as string,
            inputSchema: inOurNames(tool.inputSchema) as Tool['inputSchema'],
            annotations: kindAnnotations(kind, title),
          });
        }
        for (const [name, { kind, target, tool }] of Object.entries(NARROWED)) {
          if (byName.has(target)) tools.push({ name, ...tool, annotations: kindAnnotations(kind, tool.title) });
        }
        toolLists.set(userId, { tools, until: Date.now() + TOOLS_TTL_MS });
        return tools;
      } catch (error) {
        if (error instanceof OfficialSignInError) {
          toolLists.delete(userId);
          return [];
        }
        console.error(`Missive MCP tool list failed: ${error instanceof Error ? error.message : 'unknown error'}`);
        return cached?.tools ?? [];
      }
    },

    has: (name) => OFFICIAL_TOOL_NAMES.includes(name),

    async call(name, args) {
      const narrowed = NARROWED[name];
      if (narrowed) {
        const allowed = Object.keys(narrowed.tool.inputSchema.properties ?? {});
        const unknown = Object.keys(args).find((key) => !allowed.includes(key));
        if (unknown) return errorResult(`${name} has no argument ${unknown}.`);
        const missing = narrowed.tool.inputSchema.required?.find((key) => args[key] === undefined);
        if (missing) return errorResult(`${name} needs ${missing}.`);
      }
      const read = (narrowed?.kind ?? PASSED_THROUGH[name]) === 'read';
      try {
        const result = (await withClient(userId, (client) =>
          client.callTool(
            { name: narrowed?.target ?? name, arguments: { ...args, ...narrowed?.fixed } },
            undefined,
            { timeout: CALL_TIMEOUT_MS }
          )
        )) as CallToolResult;
        // Its answer says which tool to use next. Other answers can hold email text: leave them alone.
        if (name === 'create_attachment_upload') {
          for (const part of result.content) if (part.type === 'text') part.text = inOurNames(part.text) as string;
        }
        return result;
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unknown error';
        const unsure = !read && !(error instanceof OfficialSignInError);
        return errorResult(unsure ? `${reason} The change may still have been applied: check before trying again.` : reason);
      }
    },
  };
}

export interface MissivePerson {
  id: string;
  email: string;
}

/** Who approved this access. Their id is the same one the REST API uses. */
export async function personOfGrant(accessToken: string): Promise<MissivePerson> {
  const client = await connect(accessToken);
  const result = (await client.callTool({ name: 'search_users', arguments: { current_user: true } }, undefined, {
    timeout: 15_000,
  })) as CallToolResult;
  const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
  // <users><user id="…" name="…" email="…" current_user="true" … /></users>
  const users = text.match(/<user\s[^>]*>/g) ?? [];
  const id = users[0]?.match(/\sid="([0-9a-f-]{36})"/)?.[1];
  if (result.isError || users.length !== 1 || !id || !/\scurrent_user="true"/.test(users[0])) {
    throw new Error('Missive did not say who signed in');
  }
  return { id, email: users[0].match(/\semail="([^"]*)"/)?.[1] ?? 'your account' };
}

function titleOf(name: string): string {
  return name.split('_').map((word) => word[0].toUpperCase() + word.slice(1)).join(' ');
}

/** After a new approval: forget what was learned with the old one. */
export function forgetOfficialSession(userId: string): void {
  sessions.delete(userId);
  toolLists.delete(userId);
}
