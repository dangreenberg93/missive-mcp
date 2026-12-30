/**
 * Conversation search. The Missive API has no keyword search, so this reads conversations page by
 * page, newest first, and filters them here. It always reports how far back it got.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { ClientResolver } from '../types/tools.js';
import type { Conversation, ConversationsResponse, EmailAddress } from '../types/missive.js';
import { errorResult, jsonResult } from './result.js';

const PAGE = 50;
const TIME_BUDGET_MS = 20_000;

type Found = Conversation & { authors?: EmailAddress[]; assignee_names?: string; web_url?: string };

function searchableText(conversation: Found): string {
  return [
    conversation.subject,
    conversation.latest_message_subject,
    conversation.assignee_names,
    [conversation.shared_label_names].flat().join(' '),
    ...(conversation.authors ?? []).map(({ name, address }) => `${name ?? ''} ${address ?? ''}`),
  ]
    .join(' ')
    .toLowerCase();
}

const isoTime = (seconds: number) => new Date(seconds * 1000).toISOString();

export function registerFindTools(server: McpServer, getClient: ClientResolver): void {
  server.registerTool(
    'find_conversations',
    {
      title: 'Find Conversations',
      description: `Finds conversations by words in the subject, people, or shared label names, newest first. It does NOT search the text of emails: search_conversations does, if you have it. This one is exact and complete within one contact, domain, team or label.

Always narrow it when you can: with email or domain, team or shared_label. Without that it covers only the newest conversations, about a day in a busy organization.

Check "complete". If it is false, older conversations were not looked at: say so, and pass next_until as until to go on. Never report that something does not exist after an incomplete search.`,
      inputSchema: {
        query: z.string().min(1).describe('Words that must all appear, such as a PO number or a name'),
        email: z.string().email().optional().describe('Only conversations with this contact address'),
        domain: z.string().optional().describe('Only conversations with this contact domain, e.g. example.com'),
        team: z.string().uuid().optional().describe('Only this team (ID from list_teams), open and closed'),
        shared_label: z.string().uuid().optional().describe('Only this shared label (ID from list_shared_labels)'),
        since: z.string().date().optional().describe('Do not look at anything last active before this date, YYYY-MM-DD'),
        until: z.string().regex(/^\d+(\.\d+)?$/).optional().describe('Continue an earlier search: its next_until'),
        limit: z.number().int().min(1).max(50).default(20).describe('Stop after this many matches'),
      },
    },
    async ({ query, email, domain, team, shared_label, since, until, limit }, extra) => {
      if (email && domain) return errorResult('Pass either email or domain, not both.');
      if (team && shared_label) return errorResult('Pass either team or shared_label, not both.');

      const client = getClient(extra);
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const oldest = since ? Date.parse(since) / 1000 : 0;
      const deadline = Date.now() + TIME_BUDGET_MS;
      const matches: Found[] = [];
      const seen = new Set<string>();
      let cursor = until;
      let complete = false;

      while (!complete && matches.length < limit && Date.now() < deadline) {
        const { conversations } = await client.get<ConversationsResponse>('/conversations', {
          all: team || shared_label ? undefined : true,
          team_all: team,
          shared_label,
          email,
          domain,
          limit: PAGE,
          until: cursor,
        });
        const before = seen.size;
        for (const conversation of conversations as Found[]) {
          if (conversation.last_activity_at < oldest) {
            complete = true;
            break;
          }
          // The cursor is inclusive, so pages overlap.
          if (seen.has(conversation.id)) continue;
          // Stopping mid-page: the next search starts again at this conversation.
          if (matches.length >= limit) break;
          seen.add(conversation.id);
          cursor = String(conversation.last_activity_at);
          const text = searchableText(conversation);
          if (words.every((word) => text.includes(word))) matches.push(conversation);
        }
        if (conversations.length < PAGE || (seen.size === before && matches.length < limit)) complete = true;
        if (matches.length >= limit) complete = false;
      }

      return jsonResult({
        matches: matches.map((conversation) => ({
          id: conversation.id,
          subject: conversation.subject || conversation.latest_message_subject,
          last_activity: isoTime(conversation.last_activity_at),
          people: (conversation.authors ?? []).map(({ name, address }) => (name ? `${name} <${address}>` : address)),
          team: conversation.team?.name,
          assignees: conversation.assignee_names || undefined,
          labels: conversation.shared_label_names || undefined,
          messages: conversation.messages_count,
          link: conversation.web_url,
        })),
        complete,
        conversations_searched: seen.size,
        searched_back_to: cursor && isoTime(Number(cursor)),
        next_until: complete ? undefined : cursor,
      });
    }
  );
}
