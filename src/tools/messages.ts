/**
 * Message tools: list and get messages with body truncation options
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { MissiveClient } from '../client.js';
import type { ClientResolver } from '../types/tools.js';
import type {
  DraftsResponse,
  MessageResponse,
  TimelineItem,
  Message,
  Post,
  Comment,
} from '../types/missive.js';
import { NotFoundError } from '../errors.js';
import {
  normalizeMessagesResponse,
  findMessageInConversation,
  hydrateMessageBodies,
} from '../message-fetch.js';
import { htmlToReadableText } from '../draft-body.js';
import { withoutRepeatedHistory } from '../quoted-history.js';
import { jsonResult } from './result.js';
import { summarizeAttachment } from '../attachment-utils.js';

/**
 * Process message body based on format options
 */
function processBody(
  body: string | undefined,
  format: 'full' | 'truncated' | 'preview',
  stripHtmlFlag: boolean,
  maxLength: number
): string {
  if (!body) return '';

  let processed = stripHtmlFlag ? htmlToReadableText(body) : body;

  if (format === 'preview') {
    return processed.substring(0, 500) + (processed.length > 500 ? '...' : '');
  }

  if (format === 'truncated' && processed.length > maxLength) {
    return (
      processed.substring(0, maxLength) +
      `\n\n[... truncated, ${processed.length - maxLength} more characters]`
    );
  }

  return processed;
}

function formatMessageResult(
  message: Message,
  body_format: 'full' | 'truncated' | 'preview',
  strip_html: boolean,
  max_body_length: number,
  source: 'message' | 'timeline' = 'message'
) {
  const rawBody = message.body || message.preview;
  const processedBody = processBody(
    rawBody,
    body_format,
    strip_html,
    max_body_length
  );

  return {
    id: message.id,
    subject: message.subject,
    body: processedBody,
    from_field: message.from_field,
    to_fields: message.to_fields,
    cc_fields: message.cc_fields,
    delivered_at: message.delivered_at,
    attachments: message.attachments?.map(summarizeAttachment),
    conversation: message.conversation,
    ...(source === 'timeline' && !message.body
      ? { note: 'Full body unavailable via GET /messages; returned preview from conversation timeline' }
      : {}),
  };
}

/** Keeps one result readable for the model. What does not fit goes to the next page, never cut. */
const MAX_TIMELINE_CHARS = 60_000;
/** Only for a single enormous email. */
const MAX_MESSAGE_CHARS = 50_000;

/** Newest first, back to `count` items. `more` is true if older ones were not fetched. */
async function fetchNewest<T extends { id: string }>(
  client: MissiveClient,
  path: string,
  key: 'messages' | 'posts' | 'comments',
  timeOf: (item: T) => number,
  count: number,
  olderThan?: number
): Promise<{ items: T[]; more: boolean }> {
  const items = new Map<string, T>();
  let until = olderThan;
  while (true) {
    const response = await client.get<Record<string, T[]>>(`${path}/${key}`, {
      limit: 10, // The API maximum inside a conversation.
      ...(until === undefined ? {} : { until: String(until) }),
    });
    const page = response[key] ?? [];
    const known = items.size;
    for (const item of page) {
      if (olderThan === undefined || timeOf(item) < olderThan) items.set(item.id, item);
    }
    if (page.length < 10) return { items: [...items.values()], more: false };
    const last = timeOf(page[page.length - 1]);
    // `until` includes the given moment, so a page can repeat what we have.
    if (items.size === known && last === until) return { items: [...items.values()], more: false };
    if (items.size >= count) return { items: [...items.values()], more: true };
    until = last;
  }
}

export function registerMessageTools(server: McpServer, getClient: ClientResolver): void {
  // get_message
  server.registerTool(
    'get_message',
    {
      title: 'Get Message',
      description: `Gets a single message by ID with full body content. Supports body processing options to manage size.

Body format options:
- full: Returns the complete text (default)
- truncated: Truncates body to max_body_length
- preview: Returns first 500 characters only

Use strip_html=true (default) to convert HTML to plain text.

For outbound messages sent via the API, GET /messages/{id} may return 404. Pass conversation_id to fall back to the conversation timeline entry (preview only for outbound).`,
      inputSchema: {
        message_id: z.string().uuid().describe('The message ID to retrieve'),
        conversation_id: z
          .string()
          .uuid()
          .optional()
          .describe(
            'Conversation ID (required fallback for outbound messages that 404 on GET /messages/{id})'
          ),
        body_format: z
          .enum(['full', 'truncated', 'preview'])
          .default('full')
          .describe('How to process the message body'),
        strip_html: z
          .boolean()
          .default(true)
          .describe('Convert HTML body to plain text'),
        max_body_length: z
          .number()
          .min(100)
          .max(50000)
          .default(5000)
          .describe('Maximum body length for truncated format'),
      },
    },
    async ({ message_id, conversation_id, body_format, strip_html, max_body_length }, extra) => {
      const client = getClient(extra);
      let message: Message | undefined;

      try {
        const data = await client.get<MessageResponse | { messages: Message | Message[] }>(
          `/messages/${message_id}`
        );
        message = normalizeMessagesResponse(data)[0];
      } catch (error) {
        if (error instanceof NotFoundError && conversation_id) {
          message = await findMessageInConversation(client, conversation_id, message_id);
        } else {
          throw error;
        }
      }

      if (!message) {
        return {
          content: [
            {
              type: 'text' as const,
              text: conversation_id
                ? `Message not found: ${message_id} (also checked conversation ${conversation_id})`
                : `Message not found: ${message_id}. Pass conversation_id for outbound message fallback.`,
            },
          ],
          isError: true,
        };
      }

      const source = message.body ? 'message' : 'timeline';
      const result = formatMessageResult(
        message,
        body_format,
        strip_html,
        max_body_length,
        source
      );

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  // get_conversation_timeline
  server.registerTool(
    'get_conversation_timeline',
    {
      title: 'Get Conversation Timeline',
      description: `Returns all messages, posts, and comments in a conversation as a unified chronological timeline.

This matches how Missive displays conversations - emails, internal notes, state changes, and team comments interleaved by time.

Each item has a "type" field ("message", "post", or "comment") to identify what it is.

Unsent drafts are not part of the timeline. They are returned separately as pending_drafts.

Emails are returned in full, with tables as Markdown. History that a reply quotes is left out when it is already in this conversation.

If "has_older" is true, there is more before this page: pass older_than with the oldest_timestamp from this response. Do so before relying on the whole thread.

Use get_message with message_id and conversation_id if you need a single message outside the timeline.`,
      inputSchema: {
        conversation_id: z
          .string()
          .uuid()
          .describe('The conversation ID'),
        page_size: z
          .number()
          .min(10)
          .max(100)
          .default(30)
          .describe('Maximum total items to return'),
        older_than: z
          .number()
          .optional()
          .describe('Fetch items older than this timestamp (for pagination)'),
        body_format: z
          .enum(['full', 'truncated', 'preview'])
          .default('full')
          .describe('full = the whole text of each message. truncated = cut to max_body_length. preview = about the first 140 characters, enough to see what a thread is about.'),
        strip_html: z
          .boolean()
          .default(true)
          .describe('Convert HTML body to plain text'),
        max_body_length: z
          .number()
          .min(100)
          .max(10000)
          .default(4000)
          .describe('Maximum body length for truncated format'),
      },
    },
    async ({ conversation_id, page_size, older_than, body_format, strip_html, max_body_length }, extra) => {
      const client = getClient(extra);
      const path = `/conversations/${conversation_id}`;
      const [messages, posts, comments, { drafts }] = await Promise.all([
        fetchNewest<Message>(client, path, 'messages', (m) => m.delivered_at || 0, page_size, older_than),
        fetchNewest<Post>(client, path, 'posts', (p) => p.created_at, page_size, older_than),
        fetchNewest<Comment>(client, path, 'comments', (c) => c.created_at, page_size, older_than),
        client.get<DraftsResponse>(`${path}/drafts`, { limit: 10 }),
      ]);

      let timeline: TimelineItem[] = [
        ...messages.items.map(
          (m): TimelineItem => ({
            type: 'message',
            timestamp: m.delivered_at || 0,
            data: {
              id: m.id,
              subject: m.subject,
              body: m.body || m.preview,
              from_field: m.from_field,
              to_fields: m.to_fields,
              cc_fields: m.cc_fields,
              delivered_at: m.delivered_at,
              attachments: m.attachments?.map(summarizeAttachment),
            },
          })
        ),
        ...posts.items.map(
          (p): TimelineItem => ({
            type: 'post',
            timestamp: p.created_at,
            data: {
              id: p.id,
              text: p.text,
              author: p.author,
              created_at: p.created_at,
              notification: p.notification,
              attachments: p.attachments?.map(({ id, filename, size, content_type }) => ({ id, filename, size, content_type })),
            },
          })
        ),
        ...comments.items.map(
          (c): TimelineItem => ({
            type: 'comment',
            timestamp: c.created_at,
            data: {
              id: c.id,
              body: c.body,
              author: c.author,
              created_at: c.created_at,
              mentions: c.mentions,
              task: c.task,
              attachments: c.attachments?.map(({ id, filename, size, content_type }) => ({ id, filename, size, content_type })),
            },
          })
        ),
      ].sort((a, b) => a.timestamp - b.timestamp);

      // Before the oldest item of a kind that has more, the timeline would have gaps.
      const complete = Math.max(
        0,
        ...(messages.more ? [Math.min(...messages.items.map((m) => m.delivered_at || 0))] : []),
        ...(posts.more ? [Math.min(...posts.items.map((p) => p.created_at))] : []),
        ...(comments.more ? [Math.min(...comments.items.map((c) => c.created_at))] : [])
      );
      const fetched = timeline.length;
      // Items may share the time of the last one fetched, so that moment is left to the next page too.
      const covered = timeline.filter((item) => item.timestamp > complete);
      timeline = covered.length > 0 ? covered : timeline.filter((item) => item.timestamp >= complete);

      /** Starts the page at `start`, or earlier if items there share a timestamp: paging is by time. */
      const cutAt = (start: number) => {
        while (start > 0 && timeline[start - 1].timestamp === timeline[start].timestamp) start--;
        timeline = timeline.slice(start);
      };
      if (timeline.length > page_size) cutAt(timeline.length - page_size);

      const shown = timeline.flatMap((item) => (item.type === 'message' ? [item.data] : []));
      if (body_format !== 'preview' && shown.length > 0) {
        const bodies = await hydrateMessageBodies(client, shown.map((m) => m.id));
        for (const message of shown) message.body = bodies.get(message.id) || message.body;
      }
      const texts = shown.map((m) => (strip_html ? htmlToReadableText(m.body ?? '') : (m.body ?? '')));
      shown.forEach((message, i) => {
        const text = strip_html && body_format !== 'preview' ? withoutRepeatedHistory(texts[i], texts.slice(0, i)) : texts[i];
        message.body = processBody(text, body_format, false, max_body_length);
        if (message.body.length > MAX_MESSAGE_CHARS) {
          message.body =
            message.body.slice(0, MAX_MESSAGE_CHARS) +
            `\n\n[... ${message.body.length - MAX_MESSAGE_CHARS} more characters: use get_message with body_format full]`;
        }
      });

      let size = 0;
      let start = timeline.length - 1;
      for (; start >= 0; start--) {
        size += JSON.stringify(timeline[start]).length;
        if (size > MAX_TIMELINE_CHARS) break;
      }
      if (start >= 0) cutAt(Math.min(start + 1, timeline.length - 1));

      const hasOlder = messages.more || posts.more || comments.more || timeline.length < fetched;
      return jsonResult({
        timeline,
        pending_drafts: drafts.map((d) => ({
          id: d.id,
          subject: d.subject,
          preview: d.preview,
          from_field: d.from_field,
          to_fields: d.to_fields,
          author: d.author,
          updated_at: d.updated_at,
        })),
        count: timeline.length,
        has_older: hasOlder,
        oldest_timestamp: timeline[0]?.timestamp ?? null,
        next_step: hasOlder ? 'Older items exist. Call again with older_than set to oldest_timestamp.' : undefined,
      });
    }
  );
}
