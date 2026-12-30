/** One sign-in that also connects Missive's own MCP server, and the tools that come from it. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fakeOfficial } from './fake-official.mjs';
import { startServer } from './start-server.mjs';

const REDIRECT = 'https://client.example/callback';
const ENCRYPTION_KEY = randomBytes(32).toString('hex');
const DATA_DIR = mkdtempSync(join(tmpdir(), 'missive-mcp-'));
let official, server, clientId;

before(async () => {
  official = await fakeOfficial();
  server = await startServer({ ENCRYPTION_KEY, DATA_DIR, MISSIVE_MCP_URL: official.url, MISSIVE_AUTH_URL: official.url, QUIET: '1' });
  const response = await fetch(`${server.url}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
  });
  clientId = (await response.json()).client_id;
});
after(() => {
  server.stop();
  official.close();
});
beforeEach(() => Object.assign(official, { down: false, refreshable: true, calls: [] }));

/** A browser with cookies. */
function browser() {
  const jar = new Map();
  const go = async (url, init = {}) => {
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: { ...init.headers, Cookie: [...jar].map((pair) => pair.join('=')).join('; ') },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = cookie.match(/^([^=]+)=([^;]*)/);
      value ? jar.set(name, value) : jar.delete(name);
    }
    return response;
  };
  const verifier = randomBytes(32).toString('base64url');
  const request = {
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    state: 'client-state',
  };
  return {
    jar,
    go,
    form: () => go(`${server.url}/authorize-form?${new URLSearchParams(request)}`),
    submit: async (data) => {
      const response = await go(`${server.url}/authorize-submit`, { method: 'POST', body: new URLSearchParams({ ...request, ...data }) });
      return { status: response.status, to: response.headers.get('location'), html: await response.text() };
    },
    token: async (location) => {
      const url = new URL(location);
      assert.equal(url.origin + url.pathname, REDIRECT);
      assert.equal(url.searchParams.get('state'), 'client-state');
      const response = await fetch(`${server.url}/token`, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code: url.searchParams.get('code'), code_verifier: verifier, redirect_uri: REDIRECT }),
      });
      return (await response.json()).access_token;
    },
  };
}

const callback = (toMissive, params) => {
  const state = new URL(toMissive).searchParams.get('state');
  return `${server.url}/missive/callback?${new URLSearchParams({ state, ...params })}`;
};

async function rpc(token, method, params = {}) {
  const response = await fetch(`${server.url}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal(response.status, 200);
  return JSON.parse((await response.text()).match(/^data: (.*)$/m)[1]).result;
}
const names = async (token) => (await rpc(token, 'tools/list')).tools.map((t) => t.name);
const call = (token, name, args = {}) => rpc(token, 'tools/call', { name, arguments: args });
const newPat = () => `test-token-${randomBytes(12).toString('hex')}`;

async function connect(pat = newPat(), user = browser()) {
  const { to } = await user.submit({ pat });
  assert.ok(to.startsWith(`${official.url}/oauth/authorize?`));
  const back = await user.go(callback(to, { code: 'good' }));
  return { user, pat, token: await user.token(back.headers.get('location')) };
}

test('one sign-in gives both sets of tools, and theirs are limited and labelled', async () => {
  const { token } = await connect();
  const { tools } = await rpc(token, 'tools/list');
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  for (const name of ['reply_to_conversation', 'search_conversations', 'manage_rules', 'archive_conversation']) assert.ok(byName[name], name);
  for (const name of ['deliver_draft', 'compose_draft', 'brand_new_tool']) assert.equal(byName[name], undefined, name);
  assert.equal(byName.search_conversations.annotations.readOnlyHint, true);
  assert.equal(byName.manage_rules.annotations.destructiveHint, true);
  assert.match(byName.search_conversations.inputSchema.properties.query.description, /get_conversation_timeline/);

  assert.equal((await call(token, 'search_conversations', { query: 'x' })).content[0].text, 'official search_conversations');
  assert.match((await call(token, 'list_organizations')).content[0].text, /Test Org/);
  // Theirs has a tool with the same name as ours: ours answers.
  assert.match((await call(token, 'update_conversation', {})).content[0].text, /conversation_id/);
  for (const name of ['deliver_draft', 'brand_new_tool']) assert.equal((await call(token, name)).isError, true);
  assert.deepEqual(official.calls.map((c) => c.name), ['search_conversations']);
});

test('narrowed tools cannot be used for anything else', async () => {
  const { token } = await connect();
  await call(token, 'archive_conversation', { conversation_id: 'c', archive: true });
  assert.deepEqual(official.calls, [{ name: 'update_conversation', arguments: { conversation_id: 'c', archive: true } }]);
  const ids = { conversation_id: 'c', draft_id: 'd', add_attachment_ids: ['f'] };
  assert.equal((await call(token, 'attach_uploads_to_draft', { ...ids, body: 'new' })).isError, true);
  assert.equal((await call(token, 'attach_uploads_to_draft', { ...ids, mode: 'new_conversation' })).isError, true);
  assert.equal((await call(token, 'archive_conversation', { archive: true })).isError, true);
  assert.equal(official.calls.length, 1);
  await call(token, 'attach_uploads_to_draft', ids);
  assert.deepEqual(official.calls[1], { name: 'compose_draft', arguments: { ...ids, mode: 'update' } });
});

test('connecting again takes one click: no token and no approval', async () => {
  const { user } = await connect();
  const page = await (await user.form()).text();
  assert.match(page, /Continue as me@example\.com/);
  assert.doesNotMatch(page, /<input type="password"/);
  const { to } = await user.submit({ known: '1' });
  assert.ok((await names(await user.token(to))).includes('search_rules'));
  assert.match((await user.submit({ switch: '1' })).html, /<input type="password"/);
  assert.equal(official.registrations, 1);

  // Another browser knows nobody.
  assert.match(await (await browser().form()).text(), /<input type="password"/);
  assert.equal((await browser().submit({ known: '1' })).status, 400);
});

test('declining the approval, or Missive being down, still signs in with our own tools', async () => {
  const user = browser();
  const { to } = await user.submit({ pat: newPat() });
  const back = await user.go(callback(to, { error: 'access_denied' }));
  const declined = await names(await user.token(back.headers.get('location')));
  assert.ok(declined.includes('send_draft') && !declined.includes('search_rules'));

  const { token } = await connect();
  official.down = true;
  assert.ok((await names(token)).includes('send_draft'));
  const failed = await call(token, 'manage_rules');
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /check before trying again/);
});

test("an approval link does not work in someone else's browser, or twice", async () => {
  const attacker = browser();
  const { to } = await attacker.submit({ pat: newPat() });
  const link = callback(to, { code: 'good' });
  assert.equal((await browser().go(link)).status, 400);
  const victim = await connect();
  assert.equal((await victim.user.go(link)).status, 400);
  assert.equal((await attacker.go(link)).status, 302);
  assert.equal((await attacker.go(link)).status, 400);
  assert.equal((await attacker.go(`${server.url}/missive/callback?state=x.y.z&code=good`)).status, 400);
});

test('an expired token is renewed once, however many calls wait for it', async () => {
  const { token } = await connect();
  await call(token, 'search_rules');
  official.access.clear();
  official.refreshes = 0;
  const results = await Promise.all(Array.from({ length: 5 }, () => call(token, 'search_rules')));
  assert.deepEqual(results.map((r) => r.content[0].text), Array(5).fill('official search_rules'));
  assert.equal(official.refreshes, 1);
});

test('when the approval has ended, the rest keeps working and reconnecting asks for it again', async () => {
  const { token, user } = await connect();
  official.access.clear();
  official.refreshable = false;
  assert.match((await call(token, 'search_rules')).content[0].text, /connect the Missive connector again/);
  assert.match((await call(token, 'list_organizations')).content[0].text, /Test Org/);
  assert.ok((await user.submit({ known: '1' })).to.startsWith(official.url));
});

test('a refused API token is explained, and nothing secret is stored in the clear', async () => {
  const refused = await browser().submit({ pat: 'revoked-token-0123456789' });
  assert.equal(refused.status, 400);
  assert.match(refused.html, /did not accept/);
  const { pat } = await connect();
  for (const dir of ['users', 'official']) {
    for (const file of readdirSync(join(DATA_DIR, dir))) {
      const text = readFileSync(join(DATA_DIR, dir, file), 'utf8');
      assert.ok(!text.includes(pat) && !/"[ar]-[0-9a-f]{8}-/.test(text));
    }
  }
});
