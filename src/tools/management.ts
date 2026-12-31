/**
 * Conversation management tools: internal notes, and silent state changes
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { ClientResolver } from '../types/tools.js';
import type { Conversation, ConversationResponse, Post } from '../types/missive.js';
import { errorResult, jsonResult } from './result.js';

const ids = (description: string) => z.array(z.string().uuid()).min(1).optional().describe(description);

export function registerManagementTools(server: McpServer, getClient: ClientResolver): void {
  server.registerTool(
    'create_post',
    {
      title: 'Add Internal Note',
      description: `Adds an internal note to a conversation. Teammates see it at once; the email's recipients never do.

This only adds a note. To close, assign, label or move a conversation use update_conversation.`,
      inputSchema: {
        conversation_id: z.string().uuid().describe('Conversation ID'),
        markdown: z.string().min(1).max(8000).describe('The note, in Markdown'),
        notification_title: z
          .string()
          .max(200)
          .default('New note')
          .describe('Title of the notification teammates get'),
        reopen: z
          .boolean()
          .default(false)
          .describe('Reopen the conversation if it is closed. By default a note leaves it closed.'),
      },
    },
    async ({ conversation_id, markdown, notification_title, reopen }, extra) => {
      const { posts } = await getClient(extra).post<{ posts: Post }>('/posts', {
        posts: {
          conversation: conversation_id,
          markdown,
          // Required by the API, also when nobody is notified.
          notification: { title: notification_title, body: markdown.slice(0, 200) },
          reopen,
        },
      });
      return jsonResult({ post: posts });
    }
  );

  server.registerTool(
    'update_conversation',
    {
      title: 'Update Conversation',
      description: `Changes a conversation without leaving a note: close or reopen it, assign or unassign people, add or remove shared labels, move it to a team, rename or recolor it. Changes apply for everyone with access, and label changes can trigger Missive rules.

Get IDs from list_users, list_teams and list_shared_labels. The Missive API cannot archive or snooze.`,
      inputSchema: {
        conversation_id: z.string().uuid().describe('Conversation ID'),
        close: z.literal(true).optional().describe('Close for everyone'),
        reopen: z.literal(true).optional().describe('Reopen for everyone'),
        add_assignees: ids('User IDs to assign'),
        remove_assignees: ids('User IDs to unassign'),
        add_shared_labels: ids('Shared label IDs to add'),
        remove_shared_labels: ids('Shared label IDs to remove'),
        team: z.string().uuid().optional().describe('Team ID to move the conversation to'),
        force_team: z
          .literal(true)
          .optional()
          .describe('Needed to move a conversation that already belongs to another team'),
        add_to_team_inbox: z.literal(true).optional().describe("Move to the team's inbox (needs team)"),
        add_to_inbox: z.literal(true).optional().describe('Move to Inbox for everyone with access'),
        subject: z.string().min(1).optional().describe('New conversation subject, inside Missive only'),
        color: z.string().optional().describe('HEX color, or good / warning / danger'),
        organization: z
          .string()
          .uuid()
          .optional()
          .describe('Organization ID. Looked up from the conversation if omitted.'),
      },
    },
    async ({ conversation_id, organization, ...changes }, extra) => {
      if (Object.values(changes).every((value) => value === undefined)) {
        return errorResult('Nothing to change: pass at least one change besides conversation_id.');
      }
      if (changes.close && changes.reopen) {
        return errorResult('Pass either close or reopen, not both.');
      }
      if (changes.add_to_team_inbox && !changes.team) {
        return errorResult('add_to_team_inbox needs team.');
      }

      const client = getClient(extra);
      const needsOrganization =
        changes.add_assignees || changes.remove_assignees || changes.add_shared_labels;
      if (needsOrganization && !organization) {
        const data = await client.get<ConversationResponse>(`/conversations/${conversation_id}`);
        organization = data.conversations?.[0]?.organization?.id;
        if (!organization) {
          return errorResult(
            'This conversation has no organization yet. Pass organization (from list_organizations).'
          );
        }
      }

      const { conversations } = await client.patch<{ conversations: Conversation | Conversation[] }>(
        `/conversations/${conversation_id}`,
        { conversations: [{ id: conversation_id, organization, ...changes }] }
      );
      return jsonResult({ conversation: [conversations].flat()[0] });
    }
  );
}
