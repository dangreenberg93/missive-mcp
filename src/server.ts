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
import { getClient, getUserPat, hashPat, seal, storeCode, storeUser, unseal } from './auth/storage.js';
import {
  finishApproval,
  hasOfficialApproval,
  officialEnabled,
  startApproval,
} from './official/connection.js';
import { forgetOfficialSession, officialToolsFor } from './official/tools.js';
import { AuthError, MissiveAPIError } from './errors.js';
import { MissiveClient, getClientForToken } from './client.js';
import type { ClientResolver } from './types/tools.js';
import type { UsersResponse } from './types/missive.js';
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

// --- Sign-in ---
//
// One pass through the browser: our form (an API token the first time, one click after that), then
// Missive's own approval page if it has not been given yet, then back to the client.

const CALLBACK_URL = new URL('/missive/callback', BASE_URL).toString();
const BROWSER_COOKIE = 'missive_mcp_user';
const FLOW_COOKIE = 'missive_mcp_flow';
const BROWSER_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const FLOW_TTL_MS = 15 * 60 * 1000;

interface ClientRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
}
interface Browser {
  userId: string;
  name: string;
}
interface Approval {
  request: ClientRequest;
  userId: string;
  nonce: string;
  officialClient: string;
  verifier: string;
}

// Lax: sent when Missive redirects back to us, but not when another site posts our form.
const cookieOptions = (maxAge: number) =>
  ({ httpOnly: true, sameSite: 'lax', secure: issuerUrl.protocol === 'https:', path: '/', maxAge }) as const;

function readCookie(req: express.Request, name: string): string | undefined {
  const found = req.headers.cookie?.split(/;\s*/).find((pair) => pair.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
}

/** Who signed in here before, if their stored API token still exists. */
function knownBrowser(req: express.Request): Browser | undefined {
  const browser = unseal<Browser>('browser', readCookie(req, BROWSER_COOKIE));
  return browser && getUserPat(browser.userId) ? browser : undefined;
}

function sendForm(res: express.Response, request: ClientRequest, options: { knownAs?: string; error?: string } = {}) {
  res
    .status(options.error ? 400 : 200)
    .set('Content-Security-Policy', "frame-ancestors 'none'")
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(renderAuthorizeForm({ ...request, ...options, clientHost: new URL(request.redirectUri).host }));
}

/** The request from the query or form, or undefined after answering 400. */
function clientRequest(source: Record<string, string>, res: express.Response): ClientRequest | undefined {
  const { client_id, redirect_uri, code_challenge, state } = source;
  if (!client_id || !redirect_uri || !code_challenge) {
    res.status(400).send('Missing required parameters');
  } else if (!isRegisteredRedirect(client_id, redirect_uri)) {
    res.status(400).send('Unknown client or redirect address');
  } else {
    return { clientId: client_id, redirectUri: redirect_uri, codeChallenge: code_challenge, state: state || undefined };
  }
  return undefined;
}

/** Back to the client with an authorization code. */
function finishSignIn(res: express.Response, request: ClientRequest, userId: string): void {
  const code = randomBytes(32).toString('base64url');
  storeCode(code, {
    clientId: request.clientId,
    userId,
    codeChallenge: request.codeChallenge,
    redirectUri: request.redirectUri,
  });
  const redirectUrl = new URL(request.redirectUri);
  redirectUrl.searchParams.set('code', code);
  if (request.state) redirectUrl.searchParams.set('state', request.state);
  res.redirect(redirectUrl.toString());
}

app.get('/authorize-form', (req, res) => {
  const request = clientRequest(req.query as Record<string, string>, res);
  if (request) sendForm(res, request, { knownAs: knownBrowser(req)?.name });
});

app.post('/authorize-submit', express.urlencoded({ extended: false }), async (req, res) => {
  const request = clientRequest(req.body, res);
  if (!request) return;
  if (req.body.switch) return sendForm(res, request);

  const known = req.body.known ? knownBrowser(req) : undefined;
  const pat: string | undefined = known ? getUserPat(known.userId) : req.body.pat;
  if (!pat) return sendForm(res, request, { error: 'Paste your Missive API token.' });

  let browser: Browser;
  try {
    const { users } = await new MissiveClient(pat).get<UsersResponse>('/users', { limit: 200 });
    const me = users.find((user) => user.me);
    browser = { userId: hashPat(pat), name: me?.email || me?.name || 'the same account' };
  } catch (error) {
    return sendForm(res, request, {
      error:
        error instanceof AuthError || !(error instanceof MissiveAPIError) || error.status < 500
          ? 'Missive did not accept this API token. Check it and paste it again.'
          : 'Missive did not answer. Try again in a moment.',
    });
  }
  storeUser(browser.userId, pat);
  res.cookie(BROWSER_COOKIE, seal('browser', browser, BROWSER_TTL_MS), cookieOptions(BROWSER_TTL_MS));

  if (officialEnabled && !(await hasOfficialApproval(browser.userId))) {
    try {
      const { officialClient, verifier, url } = await startApproval(CALLBACK_URL);
      const nonce = randomBytes(16).toString('hex');
      const approval: Approval = { request, userId: browser.userId, nonce, officialClient, verifier };
      res.cookie(FLOW_COOKIE, nonce, cookieOptions(FLOW_TTL_MS));
      res.redirect(url(seal('approval', approval, FLOW_TTL_MS)));
      return;
    } catch (error) {
      // Signing in must not depend on Missive's MCP server: go on with our own tools.
      console.error(`Missive MCP approval could not start: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }
  finishSignIn(res, request, browser.userId);
});

app.get('/missive/callback', async (req, res) => {
  const { state, code } = req.query as Record<string, string | undefined>;
  const approval = unseal<Approval>('approval', state);
  // The cookie proves that this browser started the flow. Without it, someone could send their own
  // approval link to a colleague and have that person's Missive connected to their account.
  if (!approval || readCookie(req, FLOW_COOKIE) !== approval.nonce) {
    res.status(400).send('This sign-in has expired. Go back to Claude and connect again.');
    return;
  }
  res.clearCookie(FLOW_COOKIE, { path: '/' });
  if (code) {
    try {
      await finishApproval(approval.userId, { ...approval, code, callbackUrl: CALLBACK_URL });
      forgetOfficialSession(approval.userId);
    } catch (error) {
      console.error(`Missive MCP approval failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }
  // Declined or failed: they still get every tool that needs only the API token.
  finishSignIn(res, approval.request, approval.userId);
});

// --- MCP endpoints (protected by bearer auth) ---

const bearerAuth = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(issuerUrl),
});

// Stateless: one transport per request
app.post('/mcp', bearerAuth, async (req, res) => {
  const userId = req.auth?.extra?.userId as string | undefined;
  const official = officialEnabled && userId ? officialToolsFor(userId) : undefined;
  const server = createMcpServer(resolveClient, official);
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
