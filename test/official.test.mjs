/** One sign-in that also connects Missive's own MCP server, and the tools that come from it. */
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
beforeEach(() => Object.assign(official, { down: false, anonymous: false, refreshable: true, calls: [] }));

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
  const post = async (path, data) => {
    const response = await go(`${server.url}${path}`, { method: 'POST', body: new URLSearchParams(data) });
    return { status: response.status, to: response.headers.get('location'), html: await response.text() };
  };
  return {
    go,
    /** Clicks "Sign in with Missive" and returns the address of Missive's page. */
    start: async () => {
      const page = await (await go(`${server.url}/authorize-form?${new URLSearchParams(request)}`)).text();
      assert.match(page, /client\.example/);
      return post('/missive/start', request);
    },
    /** Approves (or not) at Missive as `person`, and comes back to us. */
    approve: async (toMissive, person, params = { code: 'good' }) => {
      official.person = person;
      const response = await go(callback(toMissive, params));
      return { status: response.status, to: response.headers.get('location'), html: await response.text() };
    },
    paste: (html, pat) => post('/authorize-submit', { step: html.match(/name="step" value="([^"]+)"/)[1], pat }),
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
const patOf = (person) => `test-token-${person}`;

/** A first sign-in: Missive, then the API token. */
async function connect(person = randomUUID()) {
  const user = browser();
  const { to } = await user.start();
  assert.ok(to.startsWith(`${official.url}/oauth/authorize?`));
  const page = await user.approve(to, person);
  assert.match(page.html, new RegExp(`signed in as <strong>${person}@example`));
  const done = await user.paste(page.html, patOf(person));
  return { person, token: await user.token(done.to) };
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

test('after the first time, signing in with Missive is enough on any computer', async () => {
  const { person } = await connect();
  const elsewhere = browser();
  const { to } = await elsewhere.approve((await elsewhere.start()).to, person);
  const available = await names(await elsewhere.token(to));
  assert.ok(available.includes('search_rules') && available.includes('send_draft'));
  assert.equal(official.registrations, 1);

  // Someone else is not recognised as them.
  const other = browser();
  assert.match((await other.approve((await other.start()).to, randomUUID())).html, /<input type="password"/);
});

test('a stored API token that Missive no longer accepts is asked for again', async () => {
  const { person } = await connect();
  const user = browser();
  const { to } = await user.start();
  writeFileSync(join(DATA_DIR, 'refuse-tokens'), '');
  const page = await user.approve(to, person);
  rmSync(join(DATA_DIR, 'refuse-tokens'));
  assert.match(page.html, /<input type="password"/);
  assert.equal((await user.paste(page.html, `${patOf(person)}-new`)).status, 302);
});

test('the API token must belong to the person who signed in', async () => {
  const user = browser();
  const page = await user.approve((await user.start()).to, randomUUID());
  const wrong = await user.paste(page.html, patOf(randomUUID()));
  assert.equal(wrong.status, 400);
  assert.match(wrong.html, /This token belongs to .* but you signed in as/);
  const refused = await user.paste(wrong.html, 'revoked-token-0123456789');
  assert.match(refused.html, /did not accept this API token/);
});

test("without Missive's sign-in, the API token alone gives our own tools", async () => {
  const onlyOurs = async (user, html) => {
    assert.match(html, /will be off/);
    const available = await names(await user.token((await user.paste(html, patOf(randomUUID()))).to));
    assert.ok(available.includes('send_draft') && !available.includes('search_rules'));
  };
  const declined = browser();
  await onlyOurs(declined, (await declined.approve((await declined.start()).to, randomUUID(), { error: 'access_denied' })).html);
  const badCode = browser();
  await onlyOurs(badCode, (await badCode.approve((await badCode.start()).to, randomUUID(), { code: 'bad' })).html);
  official.anonymous = true;
  const unknown = browser();
  await onlyOurs(unknown, (await unknown.approve((await unknown.start()).to, randomUUID())).html);

  official.anonymous = false;
  const { token } = await connect();
  official.down = true;
  assert.ok((await names(token)).includes('send_draft'));
  const failed = await call(token, 'manage_rules');
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /check before trying again/);
});

test("a sign-in link does not work in someone else's browser, or twice", async () => {
  const attacker = browser();
  const { to } = await attacker.start();
  assert.equal((await browser().approve(to, randomUUID())).status, 400);
  const halfway = browser();
  await halfway.start();
  assert.equal((await halfway.approve(to, randomUUID())).status, 400);
  assert.equal((await attacker.approve(to, randomUUID())).status, 200);
  assert.equal((await attacker.approve(to, randomUUID())).status, 400);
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

test('when the approval has ended, the rest keeps working', async () => {
  const { token } = await connect();
  official.access.clear();
  official.refreshable = false;
  assert.match((await call(token, 'search_rules')).content[0].text, /connect the Missive connector again/);
  assert.match((await call(token, 'list_organizations')).content[0].text, /Test Org/);
});

test('nothing secret is stored in the clear', async () => {
  const { person } = await connect();
  for (const dir of ['users', 'official']) {
    for (const file of readdirSync(join(DATA_DIR, dir))) {
      const text = readFileSync(join(DATA_DIR, dir, file), 'utf8');
      assert.ok(!text.includes(person) && !/"[ar]-[0-9a-f]{8}-/.test(text));
    }
  }
});
