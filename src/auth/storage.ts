/**
 * Storage for OAuth data, safe with several server instances sharing one DATA_DIR.
 *
 * - Access and refresh tokens are not stored. They are sealed (AES-256-GCM) values that carry
 *   their own user, client and expiry, so any instance can verify a token another one issued.
 * - Clients, users (encrypted PATs) and authorization codes are one file per record. Instances
 *   therefore never overwrite each other's data, and a record missing from memory is read from disk.
 * - clients.json, users.json and tokens.json are the old single-file format. They are only read,
 *   so sign-ins made before the change keep working.
 *
 * Tokens cannot be revoked one by one. To cut a user off, revoke their API token in Missive or
 * delete their record (users/<id>.json, and their entry in users.json if there is one) and restart.
 */

import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'crypto';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';

const DATA_DIR = process.env.DATA_DIR || './data';

const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export const ACCESS_TOKEN_TTL_SECONDS = ACCESS_TOKEN_TTL_MS / 1000;

// --- Encryption ---

function getEncryptionKey(): Buffer {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) throw new Error('ENCRYPTION_KEY environment variable is required');
  return Buffer.from(key, 'hex');
}

interface EncryptedValue {
  iv: string;
  encrypted: string;
  tag: string;
}

function encrypt(plaintext: string, purpose?: string): EncryptedValue {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  if (purpose) cipher.setAAD(Buffer.from(purpose));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64url'),
    encrypted: encrypted.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
  };
}

function decrypt(value: EncryptedValue, purpose?: string): string {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(value.iv, 'base64url'),
    { authTagLength: 16 }
  );
  if (purpose) decipher.setAAD(Buffer.from(purpose));
  decipher.setAuthTag(Buffer.from(value.tag, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(value.encrypted, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Our id for a Missive user, the same whether they came with an API token or Missive's sign-in.
 * (Users who connected before that have a 16-character id made from their token. It still works.)
 */
export function userIdOf(missiveUserId: string): string {
  return createHash('sha256').update(`missive-user:${missiveUserId}`).digest('hex').slice(0, 32);
}

// --- Files ---

function readJson<T>(...path: string[]): T | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(DATA_DIR, ...path), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(raw) as T;
}

function writeRecord(kind: string, id: string, data: unknown): void {
  mkdirSync(join(DATA_DIR, kind), { recursive: true });
  const target = join(DATA_DIR, kind, `${id}.json`);
  const tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, target);
}

/** Ids reach us from the network and become file names: accept only the hex ids we generate. */
const isRecordId = (id: string) => /^[a-f0-9]{16,64}$/.test(id);

/** One record: memory, then its own file, then the old combined file. Records never change. */
function readRecord<T>(kind: string, id: string, memory: Map<string, T>): T | undefined {
  if (!isRecordId(id)) return undefined;
  let record = memory.get(id);
  if (!record) {
    record = readJson<T>(kind, `${id}.json`) ?? readJson<Record<string, T>>(`${kind}.json`)?.[id];
    if (record) memory.set(id, record);
  }
  return record;
}

// --- Clients ---

const clients = new Map<string, OAuthClientInformationFull>();

export function getClient(clientId: string): OAuthClientInformationFull | undefined {
  return readRecord('clients', clientId, clients);
}

export function registerClient(client: OAuthClientInformationFull): void {
  writeRecord('clients', client.client_id, client);
  clients.set(client.client_id, client);
}

// --- Users (encrypted PATs) ---

interface StoredUser {
  userId: string;
  encryptedPat: EncryptedValue;
}

const users = new Map<string, StoredUser>();

export function storeUser(userId: string, pat: string): void {
  const user = { userId, encryptedPat: encrypt(pat) };
  writeRecord('users', userId, user);
  users.set(userId, user);
}

export function getUserPat(userId: string): string | undefined {
  const user = readRecord('users', userId, users);
  return user && decrypt(user.encryptedPat);
}

// --- Missive's own MCP server ---

/** Our app registration at Missive, one per callback address. */
export function getOfficialApp(callbackUrl: string): string | undefined {
  const app = readJson<{ callbackUrl: string; clientId: string }>('official-app.json');
  return app?.callbackUrl === callbackUrl ? app.clientId : undefined;
}

export function storeOfficialApp(callbackUrl: string, clientId: string): void {
  writeRecord('.', 'official-app', { callbackUrl, clientId });
}

export interface OfficialGrant {
  clientId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
}

/** Always read from disk: unlike the other records, this one changes. */
export function getOfficialGrant(userId: string): OfficialGrant | undefined {
  const stored = isRecordId(userId) ? readJson<EncryptedValue>('official', `${userId}.json`) : undefined;
  try {
    return stored && (JSON.parse(decrypt(stored, `official-${userId}`)) as OfficialGrant);
  } catch {
    return undefined;
  }
}

export function storeOfficialGrant(userId: string, grant: OfficialGrant): void {
  writeRecord('official', userId, encrypt(JSON.stringify(grant), `official-${userId}`));
}

export function removeOfficialGrant(userId: string): void {
  rmSync(join(DATA_DIR, 'official', `${userId}.json`), { force: true });
}

// --- Sealed values that travel through the browser ---

export function seal(purpose: string, data: object, ttlMs: number): string {
  const { iv, encrypted, tag } = encrypt(JSON.stringify({ data, expiresAt: Date.now() + ttlMs }), purpose);
  return `${iv}.${encrypted}.${tag}`;
}

export function unseal<T>(purpose: string, value: string | undefined): T | undefined {
  const [iv, encrypted, tag, ...rest] = (value ?? '').split('.');
  if (!iv || !encrypted || !tag || rest.length > 0) return undefined;
  try {
    const { data, expiresAt } = JSON.parse(decrypt({ iv, encrypted, tag }, purpose)) as { data: T; expiresAt: number };
    return Date.now() <= expiresAt ? data : undefined;
  } catch {
    return undefined;
  }
}

// --- Authorization codes ---

export interface StoredCode {
  clientId: string;
  userId: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: number;
}

const codeId = (code: string) => createHash('sha256').update(code).digest('hex');

export function storeCode(code: string, data: Omit<StoredCode, 'expiresAt'>): void {
  removeExpiredCodes();
  writeRecord('codes', codeId(code), { ...data, expiresAt: Date.now() + CODE_TTL_MS });
}

export function getCode(code: string): StoredCode | undefined {
  const stored = readJson<StoredCode>('codes', `${codeId(code)}.json`);
  return stored && Date.now() <= stored.expiresAt ? stored : undefined;
}

/** Use up a code. False when it was already used, possibly on another instance. */
export function consumeCode(code: string): boolean {
  try {
    unlinkSync(join(DATA_DIR, 'codes', `${codeId(code)}.json`));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function removeExpiredCodes(): void {
  const dir = join(DATA_DIR, 'codes');
  try {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (Date.now() - statSync(file).mtimeMs > CODE_TTL_MS) unlinkSync(file);
    }
  } catch {
    // Best effort: another instance may be cleaning up too, and expiry is checked on read.
  }
}

// --- Tokens ---

type TokenKind = 'access' | 'refresh';

export interface TokenClaims {
  clientId: string;
  userId: string;
  scopes: string[];
  expiresAt: number;
}

function sealToken(kind: TokenKind, claims: TokenClaims): string {
  const { iv, encrypted, tag } = encrypt(JSON.stringify(claims), `${kind}-token`);
  return `${iv}.${encrypted}.${tag}`;
}

export function issueTokens(data: Omit<TokenClaims, 'expiresAt'>): {
  accessToken: string;
  refreshToken: string;
} {
  const { clientId, userId, scopes } = data;
  const now = Date.now();
  return {
    accessToken: sealToken('access', { clientId, userId, scopes, expiresAt: now + ACCESS_TOKEN_TTL_MS }),
    refreshToken: sealToken('refresh', { clientId, userId, scopes, expiresAt: now + REFRESH_TOKEN_TTL_MS }),
  };
}

/** The claims of a valid, unexpired token; undefined for anything else. */
export function openToken(kind: TokenKind, token: string): TokenClaims | undefined {
  const parts = token.split('.');
  const claims =
    parts.length === 3 ? unsealToken(kind, parts[0], parts[1], parts[2]) : findLegacyToken(kind, token);
  return claims && Date.now() <= claims.expiresAt ? claims : undefined;
}

function unsealToken(kind: TokenKind, iv: string, encrypted: string, tag: string): TokenClaims | undefined {
  try {
    return JSON.parse(decrypt({ iv, encrypted, tag }, `${kind}-token`)) as TokenClaims;
  } catch {
    return undefined; // Forged, damaged, of the other kind, or sealed with another key.
  }
}

/** Tokens issued before tokens were sealed. Removable 30 days after that release. */
interface LegacyToken {
  accessToken: string;
  refreshToken: string;
  clientId: string;
  userId: string;
  scopes: string[];
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

function findLegacyToken(kind: TokenKind, token: string): TokenClaims | undefined {
  const stored = Object.values(readJson<Record<string, LegacyToken>>('tokens.json') ?? {}).find(
    (t) => (kind === 'access' ? t.accessToken : t.refreshToken) === token
  );
  return (
    stored && {
      clientId: stored.clientId,
      userId: stored.userId,
      scopes: stored.scopes,
      expiresAt: kind === 'access' ? stored.accessExpiresAt : stored.refreshExpiresAt,
    }
  );
}
