/**
 * OAuthServerProvider implementation for the Missive MCP server.
 *
 * Since Missive has no OAuth provider, our server IS the authorization server.
 * Users paste their Missive PAT into a form, we validate it, encrypt+store it,
 * and issue OAuth tokens that map back to the stored PAT.
 */

import { randomBytes } from 'crypto';
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import * as storage from './storage.js';

// --- Clients Store ---

class ClientsStore implements OAuthRegisteredClientsStore {
  getClient(clientId: string): OAuthClientInformationFull | undefined {
    return storage.getClient(clientId);
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>
  ): OAuthClientInformationFull {
    const full: OAuthClientInformationFull = {
      ...client,
      client_id: randomBytes(16).toString('hex'),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    } as OAuthClientInformationFull;
    storage.registerClient(full);
    return full;
  }
}

// --- Provider ---

export class MissiveOAuthProvider implements OAuthServerProvider {
  private readonly _clientsStore = new ClientsStore();

  get clientsStore(): OAuthRegisteredClientsStore {
    return this._clientsStore;
  }

  /**
   * Redirect the browser to our PAT form page, passing OAuth params as query parameters.
   */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: params.redirectUri,
      code_challenge: params.codeChallenge,
    });
    if (params.state) query.set('state', params.state);

    res.redirect(`/authorize-form?${query.toString()}`);
  }

  /**
   * Return the stored code challenge for PKCE validation (done by the SDK's token handler).
   */
  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    return this.findCode(client, authorizationCode).codeChallenge;
  }

  /**
   * Exchange authorization code for tokens.
   */
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string
  ): Promise<OAuthTokens> {
    const code = this.findCode(client, authorizationCode);
    if (redirectUri !== undefined && redirectUri !== code.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request');
    }
    if (!storage.consumeCode(authorizationCode)) {
      throw new InvalidGrantError('Authorization code was already used');
    }
    return this.issue(client.client_id, code.userId, []);
  }

  /**
   * Exchange refresh token for new tokens. The old refresh token stays valid until it expires,
   * so parallel refreshes by one client (Claude does this) all succeed.
   */
  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string
  ): Promise<OAuthTokens> {
    const claims = storage.openToken('refresh', refreshToken);
    if (!claims || claims.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired refresh token');
    }
    if (!storage.getUserPat(claims.userId)) {
      throw new InvalidGrantError('Missive API token is no longer stored: sign in again');
    }
    return this.issue(claims.clientId, claims.userId, claims.scopes);
  }

  /**
   * Verify an access token and return AuthInfo with the Missive PAT in extra.
   *
   * Must throw InvalidTokenError for a bad token: the SDK answers 401 for that, which makes the
   * client refresh, and 500 for any other error, which leaves the client stuck.
   */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const claims = storage.openToken('access', token);
    if (!claims) throw new InvalidTokenError('Invalid or expired access token');

    const missiveToken = storage.getUserPat(claims.userId);
    if (!missiveToken) {
      throw new InvalidTokenError('Missive API token is no longer stored: sign in again');
    }

    return {
      token,
      clientId: claims.clientId,
      scopes: claims.scopes,
      expiresAt: Math.floor(claims.expiresAt / 1000),
      extra: {
        missiveToken,
        userId: claims.userId,
      },
    };
  }

  private findCode(client: OAuthClientInformationFull, authorizationCode: string): storage.StoredCode {
    const code = storage.getCode(authorizationCode);
    if (!code || code.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired authorization code');
    }
    return code;
  }

  private issue(clientId: string, userId: string, scopes: string[]): OAuthTokens {
    const { accessToken, refreshToken } = storage.issueTokens({ clientId, userId, scopes });
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: storage.ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
    };
  }
}
