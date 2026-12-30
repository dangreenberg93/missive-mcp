# Missive MCP Server

An MCP (Model Context Protocol) server that interfaces with the [Missive API](https://missiveapp.com/docs/developers/rest-api/endpoints), enabling Claude to manage email conversations, contacts, and team collaboration.

## Prerequisites

- Node.js 18+
- Missive account with **Productive plan** (required for API access)
- Missive API token

## Installation

```bash
npm install
npm run build
```

## Modes

The server runs in two modes: **stdio** for local single-user use, and **remote** for hosted multi-user deployments.

### Stdio Mode (Local)

Set the `MISSIVE_API_TOKEN` environment variable:

```bash
export MISSIVE_API_TOKEN="your_api_token_here"
npm start
```

To get your API token: open Missive, go to Settings > API, click "Create a new token".

Add to your Claude Desktop configuration (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "missive": {
      "command": "/path/to/node",
      "args": ["/path/to/missive-mcp/dist/index.js"],
      "env": {
        "MISSIVE_API_TOKEN": "your_api_token_here"
      }
    }
  }
}
```

**Important:** Use the full path to `node` (run `which node` to find it). Claude Desktop has a restricted PATH and may not find node otherwise.

### Remote Mode (Hosted)

Runs an HTTP server with OAuth. Each user provides their own Missive PAT through a browser-based authorization flow.

```bash
export ENCRYPTION_KEY="$(openssl rand -hex 32)"
export BASE_URL="https://missive-mcp.example.com"
npm run remote
```

| Variable | Required | Description |
|---|---|---|
| `ENCRYPTION_KEY` | Yes | 32-byte hex string for AES-256-GCM PAT encryption |
| `BASE_URL` | Yes | Public URL of the server |
| `PORT` | No | HTTP port (default 3000) |
| `MCP_INSTRUCTIONS_PROFILE` | No | `all`, `pbd`, `voyager`, or `base` (default `all`) |

Point MCP clients at `{BASE_URL}/mcp`. The server handles OAuth automatically:

1. Client discovers endpoints via `/.well-known/oauth-authorization-server`
2. Client registers dynamically via `/register`
3. User is redirected to a form to paste their Missive API token
4. Server validates the token, encrypts and stores it, issues OAuth tokens
5. Client uses bearer tokens to call `/mcp`

PATs are encrypted at rest with AES-256-GCM. Access tokens expire after 1 hour, refresh tokens after 30 days. Tokens are sealed values that any instance can check, so several instances can share one `DATA_DIR`. A token cannot be revoked on its own: revoke the user's API token in Missive instead.

## Tools

Every tool is marked read-only or write (`src/tool-catalog.ts`), so Claude lists them in two groups with separate Allow / Ask settings. Only `send_draft` can send an email. Unknown arguments are rejected.

### Read-only

| Tool | Description |
|------|-------------|
| `list_conversations` | List conversations with filters (inbox, assigned, closed, team, label, email, domain) |
| `get_conversation` | Get a single conversation by ID |
| `get_conversation_timeline` | Messages, notes and comments in order, plus any unsent drafts |
| `get_message` | Full message content |
| `get_team_inbox_stats` | Unassigned queue, workload and exceptions for a team |
| `list_message_attachments`, `download_attachment` | Attachment details and file content |
| `list_drafts` | Unsent drafts in a conversation, with their text |
| `list_tasks` | Tasks by assignee, team, state, due date or conversation |
| `list_responses` | Saved responses (templates) |
| `list_contacts`, `get_contact` | Contacts |
| `list_organizations`, `list_teams`, `list_users`, `list_contact_books`, `list_shared_labels` | IDs for the other tools |

### Write

| Tool | Description |
|------|-------------|
| `reply_to_conversation` | Draft a reply inside a conversation (not sent) |
| `create_draft` | Draft a new email in a new conversation (not sent) |
| `create_post` | Add an internal note |
| `create_task` | Create a task |
| `create_contact` | Create a contact |
| `update_conversation` * | Close, reopen, assign, label, move or rename, without leaving a note |
| `update_task` * | Change or complete a task |
| `update_contact` * | Change a contact |
| `update_draft` * | Edit an unsent draft |
| `delete_draft` * | Delete an unsent draft |
| `send_draft` * | **Send** an existing draft, now or at a set time |

\* Changes or removes something that exists, or cannot be undone (`destructiveHint`). Set `send_draft` to Ask in Claude, so that a person approves every email.

The draft tools read the draft back and compare it with what was sent, because Missive answers "created" even when it drops part of the body. `verified: false` comes with a list of problems.

Missive has no call to edit a draft or to send one that exists. `update_draft` and `send_draft` create it again from what is stored and then delete the original, so the draft ID changes. `send_draft` needs the exact recipients and subject, and sends nothing if they do not match the draft. Missive's outgoing rules run as usual.

## Examples

### Read inbox
```
Use list_conversations with inbox=true to see recent conversations.
```

### Reply to an email
```
1. Use list_conversations to find the conversation
2. Use get_conversation_timeline to see the full thread
3. Use reply_to_conversation to draft the reply
4. Send it from Missive, or with send_draft
```

### Put a table in an email
```
reply_to_conversation
  body:   "Hi Sam -\n\nHere is the plan:\n\n{{table1}}\n\nDoes Tuesday work?"
  tables: [{ "columns": ["Item", "Quantity", "Ship date"],
             "rows": [["Caps", "1,200 cases", "Aug 3"], ["Jars", "800 cases", "Aug 5"]],
             "highlight_rows": [2] }]
```
Markdown and plain HTML tables in the body get the same style.

### Search for emails from a domain
```
Use list_conversations with domain="example.com"
```

### Assign a conversation
```
1. Use list_users to find the user ID
2. Use update_conversation with add_assignees=[user_id]
```

## Org-specific instructions

The server loads MCP instructions from:

- `instructions.md` — shared Missive + safety rules
- `instructions-pbd.md` — Pale Blue Dot voice and workflow
- `instructions-voyager.md` — Voyager voice and workflow

Set `MCP_INSTRUCTIONS_PROFILE=all` (default), `pbd`, `voyager`, or `base`.

## Rate Limits

Missive allows 5 concurrent requests, 300 per minute and 900 per 15 minutes per user. The client runs at most 4 at a time and retries a 429 after the wait Missive asks for (up to 10 seconds).

## Tests

`npm test` builds and runs everything against a fake Missive API.

## Security

- API tokens are validated on startup (stdio) or on authorization (remote)
- Tokens are never logged or included in error messages
- In remote mode, PATs are encrypted at rest with AES-256-GCM
- Email body content is never logged
- Input validation on all tool parameters

## License

MIT
