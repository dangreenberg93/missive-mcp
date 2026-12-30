/**
 * Task tools: list, create and update Missive tasks
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { ClientResolver } from '../types/tools.js';
import type { ConversationResponse, Task, TasksResponse } from '../types/missive.js';
import { errorResult, jsonResult } from './result.js';

const stateSchema = () => z.enum(['todo', 'in_progress', 'closed']);
const uuid = (description: string) => z.string().uuid().optional().describe(description);
const dateTime = (description: string) =>
  z.string().datetime({ offset: true }).optional().describe(`${description} (ISO 8601 with offset, e.g. 2027-01-15T17:00:00-05:00)`);

const toUnix = (iso: string | undefined) =>
  iso === undefined ? undefined : Math.floor(Date.parse(iso) / 1000);

export function registerTaskTools(server: McpServer, getClient: ClientResolver): void {
  server.registerTool(
    'list_tasks',
    {
      title: 'List Tasks',
      description:
        'Lists Missive tasks, most recent activity first. Filter by assignee, team, state, due date, or the conversation they belong to.',
      inputSchema: {
        conversation_id: uuid('Only tasks inside this conversation'),
        assignee: uuid('User ID (from list_users)'),
        team: uuid('Team ID'),
        organization: uuid('Organization ID'),
        state: stateSchema().optional(),
        type: z
          .enum(['task', 'conversation', 'all'])
          .default('task')
          .describe('task = real tasks; conversation = assigned or due conversations; all = both'),
        due_after: dateTime('Due at or after'),
        due_before: dateTime('Due at or before'),
        limit: z.number().int().min(2).max(50).default(25),
        until: z.number().optional().describe('next_until from the previous page'),
      },
    },
    async ({ conversation_id, due_after, due_before, ...filters }, extra) => {
      const { tasks } = await getClient(extra).get<TasksResponse>('/tasks', {
        ...filters,
        conversation: conversation_id,
        due_at_gteq: toUnix(due_after),
        due_at_lteq: toUnix(due_before),
      });
      const oldest = tasks[tasks.length - 1]?.last_activity_at;
      return jsonResult({
        tasks,
        // `until` is inclusive, so step past the last task.
        next_until: tasks.length >= filters.limit && oldest ? oldest - 1 : undefined,
      });
    }
  );

  server.registerTool(
    'create_task',
    {
      title: 'Create Task',
      description:
        'Creates a task. With conversation_id it is a subtask of that conversation; without one it needs a team or assignees, and the organization.',
      inputSchema: {
        title: z.string().min(1).max(1000),
        description: z.string().max(10000).optional().describe('Plain text details'),
        conversation_id: uuid('Conversation to add the task to'),
        assignees: z.array(z.string().uuid()).optional().describe('User IDs (from list_users)'),
        team: uuid('Team ID'),
        organization: uuid('Organization ID. Looked up from the conversation if omitted.'),
        due_at: dateTime('When it is due'),
      },
    },
    async ({ conversation_id, due_at, organization, ...task }, extra) => {
      const client = getClient(extra);
      const assigned = Boolean(task.team || task.assignees?.length);
      if (!conversation_id && !assigned) {
        return errorResult('A task outside a conversation needs a team or assignees.');
      }
      if (!organization && conversation_id && assigned) {
        const data = await client.get<ConversationResponse>(`/conversations/${conversation_id}`);
        organization = data.conversations?.[0]?.organization?.id;
      }
      if (!organization && assigned) {
        return errorResult('Pass organization (from list_organizations) to set a team or assignees.');
      }

      const { tasks } = await client.post<{ tasks: Task }>('/tasks', {
        tasks: {
          ...task,
          organization,
          due_at: toUnix(due_at),
          conversation: conversation_id,
          subtask: conversation_id ? true : undefined,
        },
      });
      return jsonResult({ task: tasks });
    }
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update Task',
      description:
        'Changes a task: title, description, state (closed = done), assignees, team or due date. Only the fields you pass change. assignees replaces the current list.',
      inputSchema: {
        task_id: z.string().uuid(),
        title: z.string().min(1).max(1000).optional(),
        description: z.string().max(10000).optional(),
        state: stateSchema().optional(),
        assignees: z.array(z.string().uuid()).optional().describe('The full new list of user IDs'),
        team: uuid('Team ID'),
        due_at: dateTime('New due date'),
      },
    },
    async ({ task_id, due_at, ...changes }, extra) => {
      const body = { ...changes, due_at: toUnix(due_at) };
      if (Object.values(body).every((value) => value === undefined)) {
        return errorResult('Nothing to change: pass at least one field besides task_id.');
      }
      const { tasks } = await getClient(extra).patch<{ tasks: Task }>(`/tasks/${task_id}`, { tasks: body });
      return jsonResult({ task: tasks });
    }
  );
}
