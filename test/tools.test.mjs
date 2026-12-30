import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MissiveClient } from '../dist/client.js';
import { createMcpServer } from '../dist/mcp-server.js';
import { TOOL_KINDS } from '../dist/tool-catalog.js';
import { fakeMissive, ME } from './fake-missive.mjs';

const CONVERSATION = randomUUID();
const INBOUND = {
  id: randomUUID(),
  subject: 'Rates',
  delivered_at: 200,
  from_field: { address: 'vendor@example.com', name: 'Vendor' },
  to_fields: [{ address: ME }, { address: 'ops@example.com' }],
  cc_fields: [{ address: 'boss@example.com' }, { address: ME.toUpperCase() }],
  conversation: { id: CONVERSATION },
};
const OUTBOUND = {
  id: randomUUID(),
  subject: 'Re: Rates',
  delivered_at: 300,
  author: { id: 'u1' },
  from_field: { address: ME },
  to_fields: [{ address: 'vendor@example.com' }],
  conversation: { id: CONVERSATION },
};

async function connect(options = {}) {
  const missive = fakeMissive({ conversationId: CONVERSATION, messages: [INBOUND], ...options });
  globalThis.fetch = missive.fetch;
  const api = new MissiveClient('test-token-long-enough-to-pass');
  const server = createMcpServer(() => api);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // Error results are plain text.
    }
    return { isError: Boolean(result.isError), text, data };
  };
  return { missive, client, api, call };
}

const sentDraft = (missive) => missive.calls.find((c) => c.method === 'POST' && c.path === '/drafts')?.body.drafts;

test('every tool is classified, and labelled read-only or write to match', async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), Object.keys(TOOL_KINDS).sort());
  for (const tool of tools) {
    const looksReadOnly = /^(get|list|download)_/.test(tool.name);
    assert.equal(tool.annotations.readOnlyHint, looksReadOnly, tool.name);
    assert.ok(tool.title, tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(!JSON.stringify(tool.inputSchema).includes('$ref'), `${tool.name} uses $ref`);
  }
});

test('reply lands in the conversation, addressed and verified', async () => {
  const { missive, call } = await connect();
  const { data, isError } = await call('reply_to_conversation', {
    conversation_id: CONVERSATION,
    body: 'Hi,\n\nThat works.',
  });
  assert.equal(isError, false);
  assert.equal(data.verified, true);
  assert.equal(data.conversation_id, CONVERSATION);
  assert.equal(data.stored_text, 'Hi, That works.');
  const draft = sentDraft(missive);
  assert.equal(draft.conversation, CONVERSATION);
  assert.equal(draft.send, false);
  assert.equal(draft.subject, 'Re: Rates');
  assert.equal(draft.body, 'Hi,<br><br>That works.');
  assert.deepEqual(draft.to_fields, [{ address: 'vendor@example.com', name: 'Vendor' }]);
  assert.equal(draft.quote_previous_message, true);
});

test('reply_all keeps the other recipients and leaves me out', async () => {
  const { missive, call } = await connect();
  await call('reply_to_conversation', { conversation_id: CONVERSATION, body: 'Hi', reply_all: true });
  const draft = sentDraft(missive);
  assert.deepEqual(draft.to_fields.map((f) => f.address), ['vendor@example.com', 'ops@example.com']);
  assert.deepEqual(draft.cc_fields.map((f) => f.address), ['boss@example.com']);
});

test('reply answers the latest inbound message, or a chosen one', async () => {
  const { missive, call } = await connect({ messages: [OUTBOUND, INBOUND] });
  await call('reply_to_conversation', { conversation_id: CONVERSATION, body: 'Hi' });
  assert.equal(sentDraft(missive).to_fields[0].address, 'vendor@example.com');
  assert.equal(sentDraft(missive).quote_previous_message, true);

  const second = await connect({ messages: [OUTBOUND, INBOUND] });
  await second.call('reply_to_conversation', {
    conversation_id: CONVERSATION,
    body: 'Hi',
    reply_to_message_id: INBOUND.id,
  });
  // Missive would quote the outbound message here, not the one being answered.
  assert.equal(sentDraft(second.missive).quote_previous_message, false);
});

test('reply to a merged conversation follows it to the surviving one', async () => {
  const { missive, call } = await connect();
  missive.mergedInto = randomUUID();
  const { data } = await call('reply_to_conversation', { conversation_id: CONVERSATION, body: 'Hi' });
  assert.equal(data.verified, true);
  assert.equal(data.conversation_id, missive.mergedInto);
});

test('a body Missive dropped is reported, not passed off as success', async () => {
  const { call, missive } = await connect({ sanitize: () => '' });
  const { isError, data } = await call('reply_to_conversation', {
    conversation_id: CONVERSATION,
    body: 'My actual reply',
    add_default_signature: true,
  });
  assert.equal(isError, true);
  assert.equal(data.verified, false);
  assert.ok(data.draft_id);
  assert.equal(missive.drafts.size, 1);
});

test('an empty body creates no draft', async () => {
  const { missive, call } = await connect();
  const { isError } = await call('reply_to_conversation', { conversation_id: CONVERSATION, body: '<div><br></div>' });
  assert.equal(isError, true);
  assert.equal(missive.drafts.size, 0);
});

test('create_draft refuses a conversation id instead of ignoring it', async () => {
  const { missive, call } = await connect();
  const { isError, text } = await call('create_draft', {
    to_fields: [{ address: 'a@example.com' }],
    subject: 'Re: Rates',
    body: 'Hi',
    conversation: CONVERSATION,
  });
  assert.equal(isError, true);
  assert.match(text, /conversation/);
  assert.equal(missive.drafts.size, 0);
});

test('from_field accepts a plain address, a named one, and an object', async () => {
  for (const [input, expected] of [
    ['ops@example.com', { address: 'ops@example.com' }],
    ['Ops Team <ops@example.com>', { address: 'ops@example.com', name: 'Ops Team' }],
    [{ address: 'ops@example.com', name: 'Ops' }, { address: 'ops@example.com', name: 'Ops' }],
  ]) {
    const { missive, call } = await connect();
    const { isError, text } = await call('create_draft', {
      to_fields: [{ address: 'a@example.com' }],
      subject: 'S',
      body: 'Hi',
      from_field: input,
    });
    assert.equal(isError, false, text);
    assert.deepEqual(sentDraft(missive).from_field, expected);
  }
});

test('the timeline shows unsent drafts, and list_drafts shows their text', async () => {
  const { call } = await connect();
  const created = await call('reply_to_conversation', { conversation_id: CONVERSATION, body: 'Find me' });
  const timeline = await call('get_conversation_timeline', { conversation_id: CONVERSATION });
  assert.deepEqual(timeline.data.pending_drafts.map((d) => d.id), [created.data.draft_id]);
  const { data } = await call('list_drafts', { conversation_id: CONVERSATION });
  assert.match(data.drafts[0].text, /^Find me/);
});

test('update_conversation is silent and finds the organization itself', async () => {
  const { missive, call } = await connect();
  const user = randomUUID();
  const { isError, text } = await call('update_conversation', {
    conversation_id: CONVERSATION,
    close: true,
    add_assignees: [user],
  });
  assert.equal(isError, false, text);
  const patch = missive.calls.find((c) => c.method === 'PATCH');
  assert.deepEqual(patch.body.conversations, [
    { id: CONVERSATION, organization: 'org-1', close: true, add_assignees: [user] },
  ]);
  assert.ok(!missive.calls.some((c) => c.path === '/posts'));
});

test('create_post sends the notification the API requires and keeps closed threads closed', async () => {
  const { missive, call } = await connect();
  await call('create_post', { conversation_id: CONVERSATION, markdown: 'Checked' });
  const { posts } = missive.calls.find((c) => c.path === '/posts').body;
  assert.deepEqual(posts.notification, { title: 'New note', body: 'Checked' });
  assert.equal(posts.reopen, false);
});

test('the client retries a 429 and stays under the concurrency limit', async () => {
  const { missive, api } = await connect();
  missive.rateLimitNext = 1;
  await api.post('/posts', { posts: {} });
  assert.equal(missive.calls.length, 2);
  await Promise.all(Array.from({ length: 20 }, () => api.get('/users')));
  assert.equal(missive.maxActive, 4);
});

test('a table reaches Missive whole, and one Missive altered is reported', async () => {
  const args = {
    conversation_id: CONVERSATION,
    body: 'Hi\n\n{{table1}}',
    tables: [{ columns: ['Item', 'Qty'], rows: [['Caps', 5], ['Jars', 6]] }],
  };
  const good = await connect();
  const { data } = await good.call('reply_to_conversation', args);
  assert.equal(data.verified, true);
  assert.equal(data.stored_tables, 1);
  assert.equal(sentDraft(good.missive).tables, undefined);

  const flattened = await connect({ sanitize: (html) => html.replace(/<\/?(table|tbody|tr|td|th)[^>]*>/g, ' ') });
  const bad = await flattened.call('reply_to_conversation', args);
  assert.equal(bad.isError, true);
  assert.match(bad.data.problems.join(), /changed a table/);
});
