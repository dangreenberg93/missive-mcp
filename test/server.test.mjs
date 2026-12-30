/** Two server processes sharing one data directory, as on Cloud Run with several instances. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

const KEY = randomBytes(32).toString('hex');
const DATA_DIR = mkdtempSync(join(tmpdir(), 'missive-mcp-'));
const REDIRECT = 'https://client.example/callback';
const PAT = 'fake-missive-token-for-tests';
const children = [];
let one, two;

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

async function start() {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', './test/stub-missive.mjs', 'dist/server.js'], {
    env: { ...process.env, PORT: String(port), BASE_URL: `http://localhost:${port}`, ENCRYPTION_KEY: KEY, DATA_DIR },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error('server exited')));
  });
  return `http://localhost:${port}`;
}

const form = (url, data) =>
  fetch(url, { method: 'POST', body: new URLSearchParams(data), redirect: 'manual' });

const mcp = (base, token) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_organizations', arguments: {} } }),
  });

const refresh = (base, client_id, refresh_token) =>
  form(`${base}/token`, { grant_type: 'refresh_token', client_id, refresh_token });

async function register(base) {
  const response = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(response.status, 201);
  return (await response.json()).client_id;
}

before(async () => {
  const userId = 'a'.repeat(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), iv);
  const encrypted = Buffer.concat([cipher.update(PAT), cipher.final()]).toString('base64url');
  const old = { clientId: 'b'.repeat(32), userId, scopes: [], accessToken: 'old-access', refreshToken: 'old-refresh' };
  const later = Date.now() + 60_000;
  const write = (name, data) => writeFileSync(join(DATA_DIR, name), JSON.stringify(data));
  write('users.json', {
    [userId]: { userId, encryptedPat: { iv: iv.toString('base64url'), encrypted, tag: cipher.getAuthTag().toString('base64url') } },
  });
  write('clients.json', {
    [old.clientId]: { client_id: old.clientId, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
  });
  write('tokens.json', { 'old-access': { ...old, accessExpiresAt: later, refreshExpiresAt: later } });
  [one, two] = await Promise.all([start(), start()]);
});
after(() => children.forEach((child) => child.kill()));

test('sign-in, calls and refresh work whichever instance answers', async () => {
  const client_id = await register(one);
  const verifier = randomBytes(32).toString('base64url');
  const code_challenge = createHash('sha256').update(verifier).digest('base64url');

  const submitted = await form(`${two}/authorize-submit`, { pat: PAT, client_id, redirect_uri: REDIRECT, code_challenge });
  assert.equal(submitted.status, 302);
  const code = new URL(submitted.headers.get('location')).searchParams.get('code');

  const exchange = { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: REDIRECT };
  const issued = await form(`${one}/token`, exchange);
  assert.equal(issued.status, 200);
  const tokens = await issued.json();
  assert.equal((await form(`${two}/token`, exchange)).status, 400, 'a code works once');

  for (const base of [one, two, one]) {
    const response = await mcp(base, tokens.access_token);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Test Org/);
  }
  const refreshed = await Promise.all([one, two, one, two].map((base) => refresh(base, client_id, tokens.refresh_token)));
  assert.deepEqual(refreshed.map((r) => r.status), [200, 200, 200, 200]);

  assert.equal((await mcp(one, tokens.refresh_token)).status, 401, 'a refresh token is not an access token');
  assert.equal((await refresh(two, await register(two), tokens.refresh_token)).status, 400, 'bound to its client');
});

test('a bad token gets 401 with a hint, so the client signs in again instead of failing', async () => {
  for (const token of ['nonsense', 'a.b.c']) {
    const response = await mcp(one, token);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /invalid_token.*oauth-protected-resource/);
  }
  const response = await refresh(one, 'b'.repeat(32), 'nonsense');
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'invalid_grant');
});

test('sign-ins made before the change keep working', async () => {
  assert.equal((await mcp(one, 'old-access')).status, 200);
  const response = await refresh(two, 'b'.repeat(32), 'old-refresh');
  assert.equal(response.status, 200);
  assert.equal((await mcp(one, (await response.json()).access_token)).status, 200);
});

test('the sign-in form refuses a redirect address the client did not register', async () => {
  const client_id = await register(one);
  const evil = { client_id, redirect_uri: 'https://evil.example/', code_challenge: 'x' };
  assert.equal((await fetch(`${one}/authorize-form?${new URLSearchParams(evil)}`)).status, 400);
  assert.equal((await form(`${one}/authorize-submit`, { ...evil, pat: PAT })).status, 400);
  assert.equal((await form(`${one}/authorize-submit`, { ...evil, pat: PAT, client_id: '../users' })).status, 400);
});
