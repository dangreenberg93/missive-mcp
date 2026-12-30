#!/usr/bin/env node

/**
 * Missive MCP Server — remote HTTP entry point
 *
 * Hosted server where each user provides their own Missive PAT through
 * the standard MCP OAuth flow. Our server IS the OAuth authorization server.
 */

import { randomBytes } from 'crypto';
import express from 'express';
import cors from 'cors';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { redirectUriMatches } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { MissiveOAuthProvider } from './auth/provider.js';
import { renderAuthorizeForm } from './auth/authorize-page.js';
import { getClient, hashPat, storeUser, storeCode } from './auth/storage.js';
import { MissiveClient, getClientForToken } from './client.js';
import type { ClientResolver } from './types/tools.js';
import type { OrganizationsResponse } from './types/missive.js';
import { createMcpServer } from './mcp-server.js';

// --- Config ---

const PORT = parseInt(process.env.PORT || '3000', 10);
const BASE_URL = process.env.BASE_URL;

if (!BASE_URL) {
  console.error('BASE_URL environment variable is required (e.g., https://missive-mcp.example.com)');
  process.exit(1);
}

if (!process.env.ENCRYPTION_KEY) {
  console.error('ENCRYPTION_KEY environment variable is required (32-byte hex string)');
  process.exit(1);
}

const issuerUrl = new URL(BASE_URL);

// --- OAuth Provider ---

const provider = new MissiveOAuthProvider();

// --- Client Resolver ---

const resolveClient: ClientResolver = (extra) => {
  const token = extra.authInfo?.extra?.missiveToken as string | undefined;
  if (!token) throw new Error('No Missive token in auth context');
  return getClientForToken(token);
};

// --- Express App ---

const app = express();

// Cloud Run puts one proxy in front of us. Without this, the auth router's rate limits count
// every user as the same IP address and lock everyone out together.
app.set('trust proxy', 1);

// CORS
app.use(cors());

// Auth router — handles /.well-known/*, /authorize, /token, /register
app.use(mcpAuthRouter({ provider, issuerUrl }));

/** The form can be opened directly, so it must not trust a redirect_uri from its URL. */
function isRegisteredRedirect(clientId: string, redirectUri: string): boolean {
  const registered = getClient(clientId)?.redirect_uris ?? [];
  return registered.some((uri) => redirectUriMatches(redirectUri, uri));
}

// --- Authorize form page ---

app.get('/authorize-form', (req, res) => {
  const { client_id, redirect_uri, code_challenge, state } = req.query as Record<string, string>;

  if (!client_id || !redirect_uri || !code_challenge) {
    res.status(400).send('Missing required parameters');
    return;
  }
  if (!isRegisteredRedirect(client_id, redirect_uri)) {
    res.status(400).send('Unknown client or redirect address');
    return;
  }

  res.type('html').send(renderAuthorizeForm({
    clientId: client_id,
    redirectUri: redirect_uri,
    codeChallenge: code_challenge,
    state: state || undefined,
  }));
});

// --- Authorize submit handler ---

app.post('/authorize-submit', express.urlencoded({ extended: false }), async (req, res) => {
  const { pat, client_id, redirect_uri, code_challenge, state } = req.body;

  if (!pat || !client_id || !redirect_uri || !code_challenge) {
    res.status(400).type('html').send(renderAuthorizeForm({
      clientId: client_id || '',
      redirectUri: redirect_uri || '',
      codeChallenge: code_challenge || '',
      state,
      error: 'Missing required fields',
    }));
    return;
  }

  if (!isRegisteredRedirect(client_id, redirect_uri)) {
    res.status(400).send('Unknown client or redirect address');
    return;
  }

  // Validate PAT by calling Missive API
  try {
    const client = new MissiveClient(pat);
    await client.get<OrganizationsResponse>('/organizations');
  } catch {
    res.status(400).type('html').send(renderAuthorizeForm({
      clientId: client_id,
      redirectUri: redirect_uri,
      codeChallenge: code_challenge,
      state,
      error: 'Invalid API token. Please check your token and try again.',
    }));
    return;
  }

  // Store user
  const userId = hashPat(pat);
  storeUser(userId, pat);

  // Generate authorization code
  const code = randomBytes(32).toString('base64url');
  storeCode(code, {
    clientId: client_id,
    userId,
    codeChallenge: code_challenge,
    redirectUri: redirect_uri,
  });

  // Redirect back to client with code
  const redirectUrl = new URL(redirect_uri);
  redirectUrl.searchParams.set('code', code);
  if (state) redirectUrl.searchParams.set('state', state);

  res.redirect(redirectUrl.toString());
});

// --- MCP endpoints (protected by bearer auth) ---

const bearerAuth = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(issuerUrl),
});

// Stateless: one transport per request
app.post('/mcp', bearerAuth, async (req, res) => {
  const server = createMcpServer(resolveClient);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  // Attach auth info to the request for the transport
  (req as unknown as { auth?: AuthInfo }).auth = req.auth;

  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
  await transport.close();
  await server.close();
});

// Stateless: there is no session to stream events for, and none to end.
app.all('/mcp', bearerAuth, (_req, res) => {
  res.set('Allow', 'POST').status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed' },
    id: null,
  });
});

// --- Start ---

const server = app.listen(PORT, () => {
  console.log(`Missive MCP server listening on port ${PORT}`);
  console.log(`Base URL: ${BASE_URL}`);
  console.log(`OAuth metadata: ${BASE_URL}/.well-known/oauth-authorization-server`);
});

function shutdown() {
  console.log('Shutting down...');
  server.close(() => process.exit(0));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
