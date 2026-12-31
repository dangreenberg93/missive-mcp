#!/usr/bin/env node

/**
 * Missive MCP Server — remote HTTP entry point
 *
 * Hosted server where each user signs in with Missive, and gives their Missive API token once,
 * through the standard MCP OAuth flow. Our server IS the OAuth authorization server.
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
import { renderSignInPage, renderTokenPage } from './auth/authorize-page.js';
import {
  getClient,
  getUserPat,
  seal,
  storeCode,
  storeOfficialGrant,
  storeUser,
  unseal,
  userIdOf,
} from './auth/storage.js';
import { finishApproval, officialEnabled, startApproval } from './official/connection.js';
import { forgetOfficialSession, officialToolsFor, personOfGrant, type MissivePerson } from './official/tools.js';
import { AuthError } from './errors.js';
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
// Our page, then Missive's own sign-in and approval, then back to the client. Missive tells us who
// the person is, which finds the API token they gave us before. Only the first time, or when that
// token has stopped working, a second page asks for it.
//
// If Missive's sign-in is declined or not working, the token alone is enough: they get our own
// tools without the ones from Missive's MCP server.

const CALLBACK_URL = new URL('/missive/callback', BASE_URL).toString();
const FLOW_COOKIE = 'missive_mcp_flow';
const FLOW_TTL_MS = 15 * 60 * 1000;

interface ClientRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
}
/** What travels through Missive's sign-in and back, sealed. */
interface Approval {
  request: ClientRequest;
  nonce: string;
  officialClient: string;
  verifier: string;
}
/** What the token page carries, sealed. */
interface TokenStep {
  request: ClientRequest;
  signedIn?: MissivePerson;
}

const form = express.urlencoded({ extended: false });

function readCookie(req: express.Request, name: string): string | undefined {
  const found = req.headers.cookie?.split(/;\s*/).find((pair) => pair.startsWith(`${name}=`));
  return found?.slice(name.length + 1);
}

function sendPage(res: express.Response, status: number, html: string): void {
  res
    .status(status)
    .set('Content-Security-Policy', "frame-ancestors 'none'")
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(html);
}

const clientHost = (request: ClientRequest) => new URL(request.redirectUri).host;

function askForToken(res: express.Response, step: TokenStep, error?: string, status = 400): void {
  sendPage(
    res,
    error ? status : 200,
    renderTokenPage({
      clientHost: clientHost(step.request),
      fields: { step: seal('token-step', step, FLOW_TTL_MS) },
      signedInAs: step.signedIn?.email,
      error,
    })
  );
}

/** The request from the query or form, or undefined after answering 400. */
function clientRequest(source: Record<string, string> | undefined, res: express.Response): ClientRequest | undefined {
  const { client_id, redirect_uri, code_challenge, state } = source ?? {};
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

/** Whose API token this is. Throws AuthError when Missive refuses the token. */
async function ownerOfToken(pat: string): Promise<MissivePerson> {
  const { users } = await new MissiveClient(pat).get<UsersResponse>('/users', { limit: 200 });
  const me = users.find((user) => user.me);
  if (!me) throw new Error('Missive did not say whose API token this is');
  return { id: me.id, email: me.email ?? me.name ?? 'your account' };
}

async function hasWorkingToken(userId: string): Promise<boolean> {
  const pat = getUserPat(userId);
  if (!pat) return false;
  try {
    await ownerOfToken(pat);
    return true;
  } catch (error) {
    return !(error instanceof AuthError); // Do not ask for a new token because Missive is slow.
  }
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : 'unknown error');

app.get('/authorize-form', (req, res) => {
  const { client_id, redirect_uri, code_challenge, state } = req.query as Record<string, string>;
  const request = clientRequest(req.query as Record<string, string>, res);
  if (!request) return;
  if (!officialEnabled) return askForToken(res, { request });
  const fields = { client_id, redirect_uri, code_challenge, state };
  sendPage(res, 200, renderSignInPage({ clientHost: clientHost(request), fields }));
});

const WITHOUT_MISSIVE =
  'You can still connect with an API token. Searching email text, archiving, rules and calendars will be off until you connect again and sign in with Missive.';

app.post('/missive/start', form, async (req, res) => {
  const request = clientRequest(req.body, res);
  if (!request) return;
  try {
    const { officialClient, verifier, url } = await startApproval(CALLBACK_URL);
    const nonce = randomBytes(16).toString('hex');
    const approval: Approval = { request, nonce, officialClient, verifier };
    res.cookie(FLOW_COOKIE, nonce, {
      httpOnly: true,
      sameSite: 'lax',
      secure: issuerUrl.protocol === 'https:',
      path: '/',
      maxAge: FLOW_TTL_MS,
    });
    res.redirect(url(seal('approval', approval, FLOW_TTL_MS)));
  } catch (error) {
    console.error(`Missive sign-in could not start: ${reasonOf(error)}`);
    askForToken(res, { request }, `Missive's sign-in is not answering. ${WITHOUT_MISSIVE}`, 200);
  }
});

app.get('/missive/callback', async (req, res) => {
  const { state, code } = req.query as Record<string, string | undefined>;
  const approval = unseal<Approval>('approval', state);
  // The cookie proves that this browser started the flow. Without it, someone could send their own
  // sign-in link to a colleague and receive access to that person's Missive.
  if (!approval || readCookie(req, FLOW_COOKIE) !== approval.nonce) {
    res.status(400).send('This sign-in has expired. Go back to Claude and connect again.');
    return;
  }
  res.clearCookie(FLOW_COOKIE, { path: '/' });
  const { request } = approval;
  if (!code) return askForToken(res, { request }, `Access was not approved in Missive. ${WITHOUT_MISSIVE}`, 200);

  try {
    const grant = await finishApproval({ ...approval, code, callbackUrl: CALLBACK_URL });
    const signedIn = await personOfGrant(grant.accessToken);
    const userId = userIdOf(signedIn.id);
    storeOfficialGrant(userId, grant);
    forgetOfficialSession(userId);
    if (await hasWorkingToken(userId)) finishSignIn(res, request, userId);
    else askForToken(res, { request, signedIn });
  } catch (error) {
    console.error(`Missive sign-in failed: ${reasonOf(error)}`);
    askForToken(res, { request }, `Missive's sign-in did not work. ${WITHOUT_MISSIVE}`, 200);
  }
});

app.post('/authorize-submit', form, async (req, res) => {
  const step = unseal<TokenStep>('token-step', req.body?.step);
  if (!step) {
    res.status(400).send('This sign-in has expired. Go back to Claude and connect again.');
    return;
  }
  const pat = String(req.body.pat ?? '').trim();
  if (!pat) return askForToken(res, step, 'Paste your Missive API token.');

  let owner: MissivePerson;
  try {
    owner = await ownerOfToken(pat);
  } catch (error) {
    const refused = error instanceof AuthError;
    if (!refused) console.error(`API token check failed: ${reasonOf(error)}`);
    return askForToken(
      res,
      step,
      refused
        ? 'Missive did not accept this API token. Check it and paste it again.'
        : 'Missive did not answer. Try again in a moment.'
    );
  }
  if (step.signedIn && step.signedIn.id !== owner.id) {
    return askForToken(
      res,
      step,
      `This token belongs to ${owner.email}, but you signed in as ${step.signedIn.email}. Paste a token from the account you signed in with.`
    );
  }
  const userId = userIdOf(owner.id);
  storeUser(userId, pat);
  finishSignIn(res, step.request, userId);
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
