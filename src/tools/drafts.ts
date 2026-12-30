/**
 * Draft tools: list, create, reply, and delete drafts.
 * Send is intentionally disabled — drafts only.
 *
 * Every draft is read back after it is created: Missive answers 201 even when it dropped the
 * body, so a success response on its own proves nothing.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { ClientResolver } from '../types/tools.js';
import type {
  ConversationResponse,
  Draft,
  DraftsResponse,
  EmailAddress,
  Message,
  UsersResponse,
} from '../types/missive.js';
import type { MissiveClient } from '../client.js';
import { authoredPart, bodyWasStored, hasContent, htmlToText, toDraftHtml } from '../draft-body.js';
import { tableShape, type EmailTable } from '../email-table.js';
import { conversationIdOf, fetchMessageById, hydrateMessageBodies } from '../message-fetch.js';
import { errorResult, jsonResult } from './result.js';

// --- Input schemas ---

/**
 * Builds a new schema on every call. One Zod object shared by several fields is emitted as a
 * `$ref`, which many MCP clients cannot resolve.
 */
function emailAddressSchema() {
  return z.object({
    address: z.string().email().describe('Email address, e.g. ops@example.com'),
    name: z.string().optional().describe('Display name'),
  });
}

/** Accepts "a@b.com", "Name <a@b.com>", {address, name} and {email, name}. */
function coerceFromField(value: unknown): unknown {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('{')) {
      try {
        return coerceFromField(JSON.parse(text));
      } catch {
        return text;
      }
    }
    const named = text.match(/^"?([^"<]*?)"?\s*<([^<>]+@[^<>]+)>$/);
    return named ? { address: named[2].trim(), name: named[1].trim() || undefined } : { address: text };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const { address, email, name } = value as Record<string, unknown>;
    return { address: address ?? email, name: name || undefined };
  }
  return value;
}

function fromFieldSchema() {
  return z
    .preprocess(
      coerceFromField,
      z.union([emailAddressSchema(), z.string().email()]).optional()
    )
    .describe(
      'Sender: an address, or {address, name}. Must be a Missive account or alias you can send from. Your default account if omitted.'
    );
}

function attachmentsSchema() {
  return z
    .array(
      z.object({
        base64_data: z.string().describe('Base64 encoded file data'),
        filename: z.string().describe('Filename with extension'),
      })
    )
    .max(25)
    .optional()
    .describe('File attachments (max 25, total payload max 10MB)');
}

function bodySchema() {
  return z
    .string()
    .describe(
      'Your message only, as HTML or plain text (line breaks are kept). Do not include quoted history. ' +
        'Never pass an empty body. For a table, use the tables field, not HTML or Markdown.'
    );
}

function tablesSchema() {
  return z
    .array(
      z
        .object({
          columns: z
            .array(
              z.union([
                z.string(),
                z.object({ header: z.string(), align: z.enum(['left', 'right', 'center']).optional() }).strict(),
              ])
            )
            .min(1)
            .max(12)
            .describe('Column headers, in order. Only the columns the reader needs. Left-aligned unless set.'),
          rows: z
            .array(z.array(z.union([z.string(), z.number(), z.null()])))
            .min(1)
            .max(200)
            .describe(
              'One array per row, one cell per column, written exactly as it should appear ("1,200 cases", "Aug 3"). **bold** and links work.'
            ),
          highlight_rows: z
            .array(z.number().int().min(1))
            .optional()
            .describe('Rows to shade, counted from 1, such as what changed in a revision'),
          total_row: z.boolean().optional().describe('Show the last row in bold as a total'),
        })
        .strict()
    )
    .max(10)
    .optional()
    .describe(
      'Tables, styled for you. Put {{table1}} on its own line in the body where the first goes, {{table2}} for the second, and so on. Use one for any list of 2 or more items with quantities, dates or prices.'
    );
}

function signatureSchema() {
  return z
    .boolean()
    .default(false)
    .describe(
      "Append the from address's own Missive signature, as when composing in Missive. If true, do not type a signature block in the body."
    );
}

type FromField = EmailAddress | string | undefined;

function fromAddress(value: FromField): EmailAddress | undefined {
  return typeof value === 'string' ? { address: value } : value;
}

// --- Reply context ---

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function withAddress(fields: EmailAddress[] | undefined): EmailAddress[] {
  return (fields ?? []).filter((field) => field.address);
}

/** Recipients in order, without repeats and without any address in `exclude`. */
function uniqueRecipients(fields: EmailAddress[], exclude: string[]): EmailAddress[] {
  const result: EmailAddress[] = [];
  for (const { address, name } of fields) {
    if (exclude.some((other) => sameAddress(other, address))) continue;
    if (result.some((other) => sameAddress(other.address, address))) continue;
    result.push(name ? { address, name } : { address });
  }
  return result;
}

function replySubject(subject: string | null | undefined): string {
  const base = subject?.trim() || '(no subject)';
  return /^re:/i.test(base) ? base : `Re: ${base}`;
}

async function myEmail(client: MissiveClient): Promise<string[]> {
  const { users } = await client.get<UsersResponse>('/users', { limit: 200 });
  return users.filter((user) => user.me && user.email).map((user) => user.email);
}

async function getReplyContext(
  client: MissiveClient,
  requestedConversationId: string,
  options: { messageId?: string; replyAll: boolean; from?: EmailAddress }
) {
  const [{ messages }, { conversations }] = await Promise.all([
    client.get<{ messages: Message[] }>(`/conversations/${requestedConversationId}/messages`, {
      limit: 10, // The API maximum for everything listed inside a conversation.
    }),
    client.get<ConversationResponse>(`/conversations/${requestedConversationId}`),
  ]);

  // A merged conversation answers to its old id but returns the id of the surviving one.
  const conversationId = conversations?.[0]?.id ?? requestedConversationId;

  if (messages.length === 0) {
    throw new Error(
      `Conversation ${conversationId} has no messages to reply to. Use create_draft for a new email.`
    );
  }

  let reference: Message | undefined;
  if (options.messageId) {
    reference =
      messages.find((message) => message.id === options.messageId) ??
      (await fetchMessageById(client, options.messageId, conversationId));
    const owner = reference && conversationIdOf(reference);
    if (!reference || (owner && owner !== conversationId)) {
      throw new Error(`Message ${options.messageId} is not in conversation ${conversationId}`);
    }
  } else {
    reference = messages.find((message) => !message.author) ?? messages[0];
  }

  // `author` is set only on messages a Missive user sent. Replying to one of those means
  // following up with the people it was sent to.
  const replyTo = withAddress(reference.reply_to_fields);
  const sender = replyTo.length > 0 ? replyTo : withAddress(reference.from_field ? [reference.from_field] : []);
  const originalTo = withAddress(reference.to_fields);
  const primary = reference.author ? originalTo : sender;
  if (primary.length === 0) {
    throw new Error(
      `Could not determine email recipients from message ${reference.id}. Pass to_fields to set them.`
    );
  }

  let to = uniqueRecipients(primary, []);
  let cc: EmailAddress[] = [];
  if (options.replyAll) {
    const mine = [...(await myEmail(client)), ...(options.from ? [options.from.address] : [])];
    const others = uniqueRecipients([...primary, ...originalTo], mine);
    if (others.length > 0) to = others;
    cc = uniqueRecipients(withAddress(reference.cc_fields), [...mine, ...to.map((field) => field.address)]);
  }

  return {
    conversationId,
    subject: replySubject(reference.subject ?? conversations?.[0]?.latest_message_subject),
    to,
    cc,
    repliedToMessageId: reference.id,
    isLatestMessage: reference.id === messages[0].id,
  };
}

// --- Create and verify ---

interface DraftInput {
  to_fields: EmailAddress[];
  cc_fields?: EmailAddress[];
  bcc_fields?: EmailAddress[];
  subject: string;
  body: string;
  tables?: EmailTable[];
  conversation?: string;
  from_field?: EmailAddress;
  attachments?: { base64_data: string; filename: string }[];
  quote_previous_message?: boolean;
  add_default_signature?: boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What is wrong with the stored draft, if anything. */
function findProblems(sent: DraftInput, stored: Message): string[] {
  const problems: string[] = [];
  if (!bodyWasStored(sent.body, stored.body ?? '')) {
    problems.push('Missive did not store the whole body. Compare stored_text with what you sent.');
  }
  const wanted = tableShape(sent.body);
  const got = tableShape(authoredPart(stored.body ?? ''));
  if (wanted.tables !== got.tables || wanted.rows !== got.rows || wanted.cells !== got.cells) {
    problems.push(
      `Missive changed a table: sent ${wanted.rows} rows and ${wanted.cells} cells, stored ${got.rows} and ${got.cells}.`
    );
  }
  const conversationId = conversationIdOf(stored);
  if (sent.conversation && conversationId !== sent.conversation) {
    problems.push(
      `The draft is in conversation ${conversationId}, not in the requested conversation ${sent.conversation}.`
    );
  }
  return problems;
}

async function createAndVerifyDraft(client: MissiveClient, input: DraftInput) {
  const { tables, ...rest } = input;
  const draft: DraftInput = { ...rest, body: toDraftHtml(input.body, tables) };
  if (!hasContent(draft.body)) {
    return errorResult('The body is empty. No draft was created.');
  }

  const created = await client.post<{ drafts: Draft | Draft[] }>('/drafts', {
    drafts: { ...draft, send: false },
  });
  const { id, conversation } = [created.drafts].flat()[0];

  // From here on the draft exists. Never throw: the caller would retry and create a second one.
  let stored: Message | undefined;
  let problems: string[] = [];
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt > 1) await sleep(1000);
      stored = await fetchMessageById(client, id);
      problems = stored ? findProblems(draft, stored) : ['The draft could not be read back.'];
      if (problems.length === 0) break;
    }
  } catch (error) {
    problems = [
      `The draft was created but could not be checked: ${error instanceof Error ? error.message : 'unknown error'}`,
    ];
  }

  const verified = problems.length === 0;
  const conversationId = (stored && conversationIdOf(stored)) ?? conversation;
  return {
    ...jsonResult({
      status: verified ? 'draft_created' : 'draft_created_with_problems',
      verified,
      problems: verified ? undefined : problems,
      draft_id: id,
      conversation_id: conversationId,
      link: `https://mail.missiveapp.com/#inbox/conversations/${conversationId}`,
      app_link: `missive://mail.missiveapp.com/#inbox/conversations/${conversationId}`,
      from_field: stored?.from_field ?? draft.from_field,
      to_fields: draft.to_fields,
      cc_fields: draft.cc_fields,
      bcc_fields: draft.bcc_fields,
      subject: draft.subject,
      stored_tables: (stored && tableShape(authoredPart(stored.body ?? '')).tables) || undefined,
      stored_text: stored && htmlToText(authoredPart(stored.body ?? '')),
      next_step: verified
        ? 'Not sent. A person reviews and sends it from Missive.'
        : 'The draft exists. Do not create another before removing this one with delete_draft.',
    }),
    isError: !verified,
  };
}

// --- Tools ---

export function registerDraftTools(server: McpServer, getClient: ClientResolver): void {
  server.registerTool(
    'list_drafts',
    {
      title: 'List Drafts',
      description:
        'Lists unsent drafts in a conversation, newest first, with their text. Use this, not search or the inbox, to check that a draft exists.',
      inputSchema: {
        conversation_id: z.string().uuid().describe('The conversation ID to get drafts from'),
        limit: z
          .number()
          .int()
          .min(2)
          .max(10)
          .default(10)
          .describe('Maximum drafts to return (the Missive API allows 10)'),
      },
    },
    async ({ conversation_id, limit }, extra) => {
      const client = getClient(extra);
      const { drafts } = await client.get<DraftsResponse>(`/conversations/${conversation_id}/drafts`, {
        limit,
      });
      const bodies = await hydrateMessageBodies(client, drafts.map((draft) => draft.id));

      return jsonResult({
        drafts: drafts.map((draft) => ({
          ...draft,
          text: htmlToText(authoredPart(bodies.get(draft.id) ?? draft.preview ?? '')),
        })),
        may_have_more: drafts.length >= limit,
      });
    }
  );

  server.registerTool(
    'reply_to_conversation',
    {
      title: 'Draft a Reply',
      description: `Creates a draft reply inside an existing conversation. Use this for every reply. The draft is NOT sent: a person reviews and sends it from Missive.

Sets the conversation, the "Re:" subject and the recipients from the latest inbound message (or, if there is none, the people our latest message went to). Pass reply_to_message_id to answer another message, or to_fields / subject to override.

The draft is read back from Missive and compared with what you sent. If "verified" is false, read "problems" before doing anything else.

To change a draft, delete it with delete_draft and create it again: Missive has no edit call.`,
      inputSchema: {
        conversation_id: z.string().uuid().describe('The conversation ID to reply in'),
        body: bodySchema(),
        tables: tablesSchema(),
        reply_to_message_id: z
          .string()
          .uuid()
          .optional()
          .describe('Answer this message instead of the latest inbound one'),
        reply_all: z
          .boolean()
          .default(false)
          .describe("Also include the message's other To and CC recipients, except yourself"),
        to_fields: z
          .array(emailAddressSchema())
          .min(1)
          .optional()
          .describe('Replace the automatic To recipients'),
        cc_fields: z
          .array(emailAddressSchema())
          .optional()
          .describe('CC recipients, added to those from reply_all'),
        bcc_fields: z.array(emailAddressSchema()).optional().describe('BCC recipients'),
        subject: z
          .string()
          .max(998)
          .optional()
          .describe('Override the subject. A changed subject can split the thread for recipients.'),
        from_field: fromFieldSchema(),
        attachments: attachmentsSchema(),
        quote_previous_message: z
          .boolean()
          .default(true)
          .describe(
            'Quote the latest message below the reply. Missive can quote only the latest message, so this is skipped when reply_to_message_id is an older one.'
          ),
        add_default_signature: signatureSchema(),
      },
    },
    async (params, extra) => {
      const client = getClient(extra);
      const from = fromAddress(params.from_field as FromField);
      const context = await getReplyContext(client, params.conversation_id, {
        messageId: params.reply_to_message_id,
        replyAll: params.reply_all,
        from,
      });

      const to = params.to_fields ?? context.to;
      const cc = uniqueRecipients(
        [...context.cc, ...(params.cc_fields ?? [])],
        to.map((field) => field.address)
      );

      return createAndVerifyDraft(client, {
        conversation: context.conversationId,
        subject: params.subject ?? context.subject,
        to_fields: to,
        cc_fields: cc.length > 0 ? cc : undefined,
        bcc_fields: params.bcc_fields,
        body: params.body,
        tables: params.tables,
        from_field: from,
        attachments: params.attachments,
        quote_previous_message:
          params.quote_previous_message && (!params.reply_to_message_id || context.isLatestMessage),
        add_default_signature: params.add_default_signature,
      });
    }
  );

  server.registerTool(
    'create_draft',
    {
      title: 'Draft a New Email',
      description: `Creates a draft of a NEW email, which always starts a new conversation. It can never land in an existing thread, whatever the subject or recipients: use reply_to_conversation for that.

The draft is NOT sent: a person reviews and sends it from Missive. It is read back from Missive and compared with what you sent. If "verified" is false, read "problems" before doing anything else.`,
      inputSchema: {
        to_fields: z.array(emailAddressSchema()).min(1).describe('Primary recipients (required)'),
        cc_fields: z.array(emailAddressSchema()).optional().describe('CC recipients'),
        bcc_fields: z.array(emailAddressSchema()).optional().describe('BCC recipients'),
        subject: z.string().max(998).describe('Email subject line'),
        body: bodySchema(),
        tables: tablesSchema(),
        from_field: fromFieldSchema(),
        attachments: attachmentsSchema(),
        add_default_signature: signatureSchema(),
      },
    },
    async (params, extra) =>
      createAndVerifyDraft(getClient(extra), {
        ...params,
        from_field: fromAddress(params.from_field as FromField),
      })
  );

  server.registerTool(
    'delete_draft',
    {
      title: 'Delete Draft',
      description: 'Deletes an unsent draft. This action cannot be undone.',
      inputSchema: {
        draft_id: z.string().uuid().describe('The draft ID to delete'),
      },
    },
    async ({ draft_id }, extra) => {
      await getClient(extra).delete(`/drafts/${draft_id}`);
      return jsonResult({ deleted: true, draft_id });
    }
  );
}
