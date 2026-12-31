/**
 * Read/write classification of every tool, the single source for MCP annotations.
 *
 * Claude uses `readOnlyHint` to sort tools into "Read-only" and "Write" groups in the connector
 * settings, each with its own Allow / Ask setting. Registration fails for a tool missing here.
 *
 * - read:        changes nothing
 * - write:       adds something, and overwrites nothing
 * - destructive: changes, overwrites or removes something that already exists, or cannot be undone
 */
export type ToolKind = 'read' | 'write' | 'destructive';

export const TOOL_KINDS: Record<string, ToolKind> = {
  // Reference data
  list_organizations: 'read',
  list_teams: 'read',
  list_users: 'read',
  list_contact_books: 'read',
  list_shared_labels: 'read',
  list_responses: 'read',

  // Conversations and messages
  list_conversations: 'read',
  find_conversations: 'read',
  get_conversation: 'read',
  get_conversation_timeline: 'read',
  get_message: 'read',
  get_team_inbox_stats: 'read',
  list_message_attachments: 'read',
  download_attachment: 'read',
  create_post: 'write',
  update_conversation: 'destructive',

  // Drafts
  list_drafts: 'read',
  reply_to_conversation: 'write',
  create_draft: 'write',
  update_draft: 'destructive',
  send_draft: 'destructive',
  delete_draft: 'destructive',

  // Tasks
  list_tasks: 'read',
  create_task: 'write',
  update_task: 'destructive',

  // Contacts
  list_contacts: 'read',
  get_contact: 'read',
  create_contact: 'write',
  update_contact: 'destructive',
};

export function toolAnnotations(name: string, title?: string) {
  const kind = TOOL_KINDS[name];
  if (!kind) throw new Error(`Tool ${name} is missing from src/tool-catalog.ts`);
  return kindAnnotations(kind, title);
}

export function kindAnnotations(kind: ToolKind, title?: string) {
  return {
    title,
    readOnlyHint: kind === 'read',
    destructiveHint: kind === 'destructive',
    idempotentHint: kind === 'read',
    openWorldHint: true,
  };
}
