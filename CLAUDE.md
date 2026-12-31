# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MCP (Model Context Protocol) server for the Missive email API. Supports two modes:
- **stdio** (`npm start`) — single-user local mode, reads `MISSIVE_API_TOKEN` from env
- **remote** (`npm run remote`) — hosted HTTP server with OAuth, each user provides their own Missive PAT

Single-user project — never worry about backwards compatibility.

## Commands

```bash
npm run build    # Compile TypeScript to dist/
npm run dev      # Watch mode for development
npm start        # Run stdio server (requires MISSIVE_API_TOKEN env var)
npm test         # Build and run the tests
npm run remote   # Run HTTP server (requires ENCRYPTION_KEY, BASE_URL env vars)
```

Run `npm test` before pushing. `test/fake-missive.mjs` imitates the real API: when Missive behaves in a way it does not, add that there first.

Deploy with `scripts/deploy-cloud-run.sh` from a clean, pushed checkout, so that the live service always matches git.

## Architecture

### Entry Points

- `src/index.ts` — stdio mode: validates token, connects via stdio transport
- `src/server.ts` — remote mode: Express server with OAuth, StreamableHTTPServerTransport

- `src/mcp-server.ts` — builds the server for both modes; adds annotations and strict input schemas to every tool
- `src/draft-store.ts` — saves, checks, rebuilds and sends drafts. Never delete the original before the new one is checked, and never retry a send whose outcome is unclear
- `src/email-table.ts` — the one house style for tables in emails (`tables` field, Markdown and plain HTML tables all go through it)
- `src/official/connection.ts` — each user's approval for Missive's own MCP server (OAuth only: it refuses API tokens), kept alive with refresh tokens
- `src/official/tools.ts` — which of its tools pass through. Their schemas come from Missive at run time. Never add one that sends or writes email
- `src/tool-catalog.ts` — read / write / destructive for every tool. A new tool must be added here

### API Client

`src/client.ts` — `MissiveClient` class with typed error handling (AuthError, RateLimitError, NotFoundError). Token redaction in error messages. Two access patterns:
- `getClient()` — singleton for stdio mode (reads env)
- `getClientForToken(token)` — per-token factory with WeakRef cache for remote mode

### Tools (`src/tools/`)

Each tool file exports `registerXxxTools(server: McpServer, getClient: ClientResolver)`. The `ClientResolver` type (`src/types/tools.ts`) resolves a `MissiveClient` from the request's `authInfo.extra.missiveToken`. Tool callbacks receive `(params, extra)` where `extra` contains `authInfo`.

- `reference.ts` — organizations, teams, users, contact books, labels (with per-user TTL caching)
- `conversations.ts` — list/get conversations, team inbox stats
- `search.ts` — `search_conversations`, which pages through the list and filters it here
- `messages.ts` — `get_message` and `get_conversation_timeline` (unified view of messages/posts/comments, plus pending drafts)
- `drafts.ts` — reply/create/list/update/delete drafts, and `send_draft`, the only tool that sends
- `attachments.ts` — list and download attachments
- `contacts.ts` — CRUD for contacts
- `management.ts` — `create_post` (internal note) and `update_conversation` (silent state changes)
- `tasks.ts` — list/create/update tasks

### Missive API behavior to remember

- Lists inside a conversation (messages, posts, comments, drafts) reject a `limit` above 10 or below 2. `/conversations` takes 2 to 50.
- A draft joins a thread only through `conversation` (or `references`). Subject and recipients are never matched.
- `GET /conversations/:id/messages` leaves out drafts; `GET /messages/:id` returns a draft with its body.
- Draft HTML is sanitized silently: unknown tags like `<PO number>` vanish and an unclosed tag drops the rest. `src/draft-body.ts` escapes these, and every draft is read back.
- `quote_previous_message` quotes only the latest message.
- There is no call to edit or send an existing draft (`PATCH` and `PUT` answer 404). Stored HTML posted again comes back unchanged.
- A scheduled email is not in the drafts list, and has a real `email_message_id`; a draft has `<>`.
- There is no keyword search, archive, snooze, calendar, or rule editing in the API. Missive's own MCP server has them: see `src/official/`.
- `notification` is required on posts.

### Auth (`src/auth/`)

- `provider.ts` — `OAuthServerProvider` implementation. Our server IS the OAuth authorization server. Throw the SDK's OAuth errors: a plain `Error` becomes a 500, and the client never refreshes
- `storage.ts` — sealed (stateless) tokens; one file per OAuth client, code and encrypted PAT, so several instances can run
- `authorize-page.ts` — HTML form where users paste their Missive PAT

### Other

- `src/types/missive.ts` — Missive API response types including `TimelineItem` discriminated union
- `src/cache.ts` — per-conversation cache for timeline data with smart stop-on-hit fetching (keyed by `userId:conversationId` in remote mode)
- `src/errors.ts` — typed error classes for API responses

## Tool Registration Pattern

```typescript
export function registerXxxTools(server: McpServer, getClient: ClientResolver): void {
  server.registerTool(
    'tool_name',
    {
      title: 'Human Title',
      description: 'Description with usage notes',
      inputSchema: { param: z.string().describe('...') },
    },
    async (params, extra) => {
      const client = getClient(extra);
      const data = await client.get('/path');
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }
  );
}
```

## Environment Variables

| Variable | Mode | Description |
|---|---|---|
| `MISSIVE_API_TOKEN` | stdio | Missive API token |
| `ENCRYPTION_KEY` | remote | 32-byte hex string for AES-256-GCM PAT encryption |
| `BASE_URL` | remote | Public URL (e.g., `https://missive-mcp.example.com`) |
| `PORT` | remote | HTTP port (default 3000) |
| `DATA_DIR` | remote | Directory for JSON storage files (default `./data`) |

## API Reference

API docs: https://missiveapp.com/docs/developers/rest-api

### Sign-in rules

- People sign in with Missive, once, inside our own sign-in. The API token is asked only the first time, or when Missive stops accepting it. Missive has no way to create one from code.
- A stored user is found by their Missive user id (`userIdOf`), which is the same in the REST API and in Missive's MCP server. An API token must belong to the person who signed in.
- Signing in and our own tools must work when Missive's MCP server is down, declined or changed.
- `/missive/callback` must check the flow cookie. Without it, a person could be tricked into approving their Missive for someone else's account.
