/**
 * Sign-in to Missive's own MCP server, on behalf of one user.
 *
 * It has what the REST API lacks: keyword search, archive, snooze, rules, calendars and email
 * folders. It takes OAuth only, not the user's API token. The user approves it once, as the last
 * step of signing in to us (see server.ts), and we keep the approval alive with refresh tokens.
 */

import { createHash, randomBytes } from 'crypto';
import * as storage from '../auth/storage.js';

export const OFFICIAL_MCP_URL = process.env.MISSIVE_MCP_URL || 'https://mcp.missiveapp.com';
const AUTH_URL = process.env.MISSIVE_AUTH_URL || 'https://auth.missiveapp.com';

/** Set to "off" to run without Missive's MCP server: its tools and its approval step disappear. */
export const officialEnabled = process.env.OFFICIAL_MCP !== 'off';

// No drafts:deliver. Email is sent only by our own send_draft, which checks the recipients first.
const SCOPES =
  'conversations:read conversations:write contacts:read organizations:read drafts:write ' +
  'calendars:read calendars:write rules:read rules:write';

const TIMEOUT_MS = 15_000;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export class OfficialSignInError extends Error {
  constructor() {
    super(
      'This needs a fresh approval from Missive. Disconnect and connect the Missive connector again in Claude; there is no API token to paste this time. The other Missive tools keep working.'
    );
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

async function authPost(path: string, body: URLSearchParams | object): Promise<Response> {
  const isForm = body instanceof URLSearchParams;
  return fetch(`${AUTH_URL}${path}`, {
    method: 'POST',
    headers: { Accept: 'application/json', ...(isForm ? {} : { 'Content-Type': 'application/json' }) },
    body: isForm ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** Our own registration as an app at Missive, made on first use and shared by all users. */
async function officialClientId(callbackUrl: string): Promise<string> {
  const known = storage.getOfficialApp(callbackUrl);
  if (known) return known;
  const response = await authPost('/oauth/register', {
    client_name: 'Missive MCP',
    redirect_uris: [callbackUrl],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: SCOPES,
  });
  if (!response.ok) throw new Error(`Missive refused the app registration: HTTP ${response.status}`);
  const { client_id } = (await response.json()) as { client_id: string };
  storage.storeOfficialApp(callbackUrl, client_id);
  return client_id;
}

export async function startApproval(callbackUrl: string) {
  const officialClient = await officialClientId(callbackUrl);
  const verifier = randomBytes(48).toString('base64url');
  const url = (state: string) =>
    `${AUTH_URL}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: officialClient,
      redirect_uri: callbackUrl,
      scope: SCOPES,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource: OFFICIAL_MCP_URL,
    })}`;
  return { officialClient, verifier, url };
}

function save(userId: string, clientId: string, tokens: TokenResponse, previousRefresh?: string): string {
  storage.storeOfficialGrant(userId, {
    clientId,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? previousRefresh,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
  });
  return tokens.access_token;
}

export async function finishApproval(
  userId: string,
  { code, officialClient, verifier, callbackUrl }: { code: string; officialClient: string; verifier: string; callbackUrl: string }
): Promise<void> {
  const response = await authPost(
    '/oauth/token',
    new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: callbackUrl,
      client_id: officialClient,
      code_verifier: verifier,
      resource: OFFICIAL_MCP_URL,
    })
  );
  if (!response.ok) throw new Error(`Missive refused the sign-in code: HTTP ${response.status}`);
  save(userId, officialClient, (await response.json()) as TokenResponse);
}

const refreshing = new Map<string, Promise<string>>();

/** A valid access token. Parallel callers share one refresh: a refresh token may work only once. */
export async function officialToken(userId: string, rejected?: string): Promise<string> {
  const grant = storage.getOfficialGrant(userId);
  if (!grant) throw new OfficialSignInError();
  if (grant.accessToken !== rejected && grant.expiresAt - REFRESH_MARGIN_MS > Date.now()) return grant.accessToken;

  let refresh = refreshing.get(userId);
  if (!refresh) {
    refresh = refreshToken(userId, grant, rejected).finally(() => refreshing.delete(userId));
    refreshing.set(userId, refresh);
  }
  return refresh;
}

async function refreshToken(userId: string, grant: storage.OfficialGrant, rejected?: string): Promise<string> {
  if (!grant.refreshToken) {
    storage.removeOfficialGrant(userId);
    throw new OfficialSignInError();
  }
  const response = await authPost(
    '/oauth/token',
    new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: grant.refreshToken,
      client_id: grant.clientId,
      resource: OFFICIAL_MCP_URL,
    })
  );
  if (response.ok) return save(userId, grant.clientId, (await response.json()) as TokenResponse, grant.refreshToken);

  // During a deploy the other instance may have refreshed first. Its result, or a token that has
  // a few minutes left, still works.
  const latest = storage.getOfficialGrant(userId);
  if (latest && latest.accessToken !== rejected && latest.expiresAt > Date.now()) return latest.accessToken;
  if (response.status === 400 || response.status === 401) {
    storage.removeOfficialGrant(userId);
    throw new OfficialSignInError();
  }
  throw new Error(`Missive's sign-in service answered HTTP ${response.status}. Try again shortly.`);
}

/** Whether the user has an approval that still works. */
export async function hasOfficialApproval(userId: string): Promise<boolean> {
  try {
    await officialToken(userId);
    return true;
  } catch {
    return false;
  }
}
