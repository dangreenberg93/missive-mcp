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
    const looksReadOnly = /^(get|list|download|find)_/.test(tool.name);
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

test('a draft always has a sender, so that the signature is added', async () => {
  const reply = { conversation_id: CONVERSATION, body: 'Hi', add_default_signature: true };
  const fresh = await connect();
  assert.equal((await fresh.call('reply_to_conversation', reply)).data.signature_added, true);
  assert.deepEqual(sentDraft(fresh.missive).from_field, { address: ME });

  // The address they last used in the thread wins.
  const shared = { ...OUTBOUND, from_field: { address: 'orders@example.com', name: 'Orders' } };
  const teammate = { ...OUTBOUND, id: randomUUID(), author: { id: 'u2' }, from_field: { address: 'x@example.com' } };
  const used = await connect({ messages: [teammate, shared, INBOUND] });
  await used.call('reply_to_conversation', reply);
  assert.deepEqual(sentDraft(used.missive).from_field, { address: 'orders@example.com', name: 'Orders' });

  // Own address that cannot send: leave the sender open rather than fail. Never do that to a chosen one.
  const cannot = await connect();
  cannot.missive.refuseFrom = ME;
  const email = { to_fields: [{ address: 'a@example.com' }], subject: 'S', body: 'Hi', add_default_signature: true };
  const open = await cannot.call('create_draft', email);
  assert.equal(open.isError, false);
  assert.equal(open.data.signature_added, false);
  assert.equal((await cannot.call('create_draft', { ...email, from_field: ME })).isError, true);
});

test('emails are read in full, with tables as Markdown', async () => {
  const body =
    '<style>p{}</style><table><tr><td><p>Hi&nbsp;Sam,</p><p>See below:</p>' +
    '<table><thead><tr><th>Item</th><th>Qty</th></tr></thead><tbody><tr><td>Caps</td><td>1,200</td></tr><tr><td>A|B</td><td></td></tr></tbody></table>' +
    `Thanks,<br>Vendor ${'x'.repeat(600)}</td></tr></table>`;
  const { call } = await connect({ messages: [{ ...INBOUND, body, preview: 'Hi Sam' }] });
  const { data } = await call('get_conversation_timeline', { conversation_id: CONVERSATION });
  const text = data.timeline[0].data.body;
  assert.match(text, /^Hi Sam,\nSee below:\n/);
  assert.ok(text.includes('| Item | Qty |\n| --- | --- |\n| Caps | 1,200 |\n| A\\|B |  |\n'), text);
  assert.match(text, /Thanks,\nVendor x{600}$/);
});

test('the signature is added unless the user wants none', async () => {
  const { missive, call } = await connect();
  const reply = await call('reply_to_conversation', { conversation_id: CONVERSATION, body: 'Hi' });
  assert.equal(reply.data.signature_added, true);
  assert.equal(reply.data.signature_text, 'Best, Me');
  assert.equal(reply.data.stored_text, 'Hi');
  const email = { to_fields: [{ address: 'a@example.com' }], subject: 'S', body: 'Hi' };
  assert.equal((await call('create_draft', email)).data.signature_added, true);
  await call('create_draft', { ...email, add_default_signature: false });
  assert.doesNotMatch([...missive.drafts.values()].at(-1).body, /missive_signature/);
});

test('a long email is not cut, and a long thread is split into pages without gaps', async () => {
  const long = await connect({ messages: [{ ...INBOUND, body: `${'word '.repeat(4000)}end` }] });
  const whole = (await long.call('get_conversation_timeline', { conversation_id: CONVERSATION })).data;
  assert.match(whole.timeline[0].data.body, /word end$/);
  assert.equal(whole.has_older, false);

  // 45 emails of 5,000 characters, two of them always in the same second.
  const messages = Array.from({ length: 45 }, (_, i) => ({
    ...INBOUND,
    id: randomUUID(),
    delivered_at: 1000 - Math.floor(i / 2),
    body: `${i} ${'x'.repeat(5000)}`,
  }));
  const { call } = await connect({ messages });
  const seen = [];
  let older_than;
  for (let page = 0; page < 20; page++) {
    const { data, text } = await call('get_conversation_timeline', { conversation_id: CONVERSATION, older_than });
    assert.ok(text.length < 90_000, String(text.length));
    seen.unshift(...data.timeline.map((item) => item.data.id));
    if (!data.has_older) break;
    older_than = data.oldest_timestamp;
  }
  assert.equal(seen.length, 45);
  assert.equal(new Set(seen).size, 45);
});

test('quoted history is left out only when it is in the conversation', async () => {
  const first = { ...INBOUND, body: '<div>Can you ship Tuesday?</div><div>We need 40 pallets of caps at the north dock.</div><div>Sam</div>' };
  const quote = (inside = '') =>
    `<div>On Mon, Dec 28, Sam &lt;s@example.com&gt; wrote:</div><div>Can you ship Tuesday?</div>${inside}<div>We need 40 pallets of caps at the north dock.</div><div>Sam</div>`;
  const read = async (body, messages = [first]) => {
    const { call } = await connect({ messages: [{ ...OUTBOUND, body }, ...messages] });
    return (await call('get_conversation_timeline', { conversation_id: CONVERSATION })).data.timeline.at(-1).data.body;
  };
  const plain = await read(`<div>Will do.</div>${quote()}`);
  assert.match(plain, /^Will do\.\n\n\[Quoted history left out/);
  assert.doesNotMatch(plain, /pallets/);
  // An answer typed inside the quote stays, with the line it answers.
  assert.match(await read(`<div>See below.</div>${quote('<div>Yes</div>')}`), /> Can you ship Tuesday\?\nYes$/);
  // The quoted email is not in this conversation, so it is shown.
  assert.match(await read(`<div>FYI</div>${quote()}`, []), /FYI[\s\S]*40 pallets/);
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

const FILE = { filename: 'po.txt', base64_data: Buffer.from('hello').toString('base64') };
async function withDraft(options) {
  const ctx = await connect(options);
  const { data } = await ctx.call('reply_to_conversation', {
    conversation_id: CONVERSATION,
    body: 'First version',
    cc_fields: [{ address: 'cc@example.com' }],
    attachments: [FILE],
    add_default_signature: true,
  });
  return { ...ctx, id: data.draft_id };
}
const RECIPIENTS = ['vendor@example.com', 'CC@example.com'];

test('update_draft changes only what was asked and replaces the old draft', async () => {
  const { missive, call, id } = await withDraft();
  const { data } = await call('update_draft', {
    draft_id: id,
    body: 'New\n\n{{table1}}',
    tables: [{ columns: ['A'], rows: [['1']] }],
    cc_fields: [],
  });
  assert.equal(data.verified, true);
  assert.equal(data.replaced_draft_id, id);
  assert.deepEqual([...missive.drafts.keys()], [data.draft_id]);
  const stored = missive.drafts.get(data.draft_id);
  assert.match(stored.body, /New.*<table.*missive_signature.*wrote:.*missive_quote/);
  assert.equal(stored.body.match(/missive_signature/g).length, 1);
  assert.doesNotMatch(stored.body, /First version/);
  assert.deepEqual([stored.subject, stored.cc_fields, stored.to_fields[0].address], ['Re: Rates', [], 'vendor@example.com']);
  assert.equal(stored.attachments[0].filename, 'po.txt');

  const subjectOnly = await call('update_draft', { draft_id: data.draft_id, subject: 'Other', remove_attachment_ids: [stored.attachments[0].id] });
  const after = missive.drafts.get(subjectOnly.data.draft_id);
  assert.deepEqual([after.subject, after.body, after.attachments], ['Other', stored.body, []]);
});

test('update_draft leaves the original alone when anything goes wrong', async () => {
  const { missive, call, id } = await withDraft();
  assert.equal((await call('update_draft', { draft_id: id })).isError, true);
  assert.equal((await call('update_draft', { draft_id: id, body: ' ' })).isError, true);

  // Someone edits it in Missive at the same moment.
  missive.beforeCreate = () => { missive.drafts.get(id).updated_at = 2; };
  const raced = await call('update_draft', { draft_id: id, body: 'Mine' });
  assert.match(raced.text, /Someone changed the draft/);
  assert.deepEqual([...missive.drafts.keys()], [id]);

  // Missive drops the new body.
  let first = true;
  const lossy = await withDraft({ sanitize: (html) => (first ? ((first = false), html) : '') });
  const lost = await lossy.call('update_draft', { draft_id: lossy.id, body: 'Some new words here' });
  assert.match(lost.text, /not saved correctly.*unchanged/);
  assert.deepEqual([...lossy.missive.drafts.keys()], [lossy.id]);
});

test('send_draft sends what is stored, once', async () => {
  const { missive, call, id } = await withDraft();
  const stored = missive.drafts.get(id);
  const { data } = await call('send_draft', { draft_id: id, recipients: RECIPIENTS, subject: 'Re: Rates' });
  assert.equal(data.status, 'sent');
  assert.equal(data.verified, true);
  assert.equal(missive.sent.length, 1);
  assert.equal(missive.sent[0].body, stored.body);
  assert.equal(missive.sent[0].conversation.id, CONVERSATION);
  assert.equal(missive.sent[0].attachments[0].filename, 'po.txt');
  assert.equal(missive.drafts.size, 0);
  const again = await call('send_draft', { draft_id: id, recipients: RECIPIENTS, subject: 'Re: Rates' });
  assert.equal(again.isError, true);
  const sentAgain = await call('send_draft', { draft_id: data.message_id, recipients: RECIPIENTS, subject: 'Re: Rates' });
  assert.match(sentAgain.text, /not an unsent draft/);
  assert.equal(missive.sent.length, 1);
});

test('send_draft sends nothing when the draft is not what the caller thinks', async () => {
  const { missive, call, id } = await withDraft();
  const wrong = await call('send_draft', { draft_id: id, recipients: ['vendor@example.com'], subject: 'Re: Rates' });
  assert.match(wrong.text, /Nothing was sent.*cc@example.com/);
  assert.match((await call('send_draft', { draft_id: id, recipients: RECIPIENTS, subject: 'Hi' })).text, /Nothing was sent/);
  assert.equal(missive.sent.length, 0);
  assert.equal(missive.drafts.size, 1);
});

test('a refused send can be tried again, an unclear one cannot', async () => {
  const { missive, call, id } = await withDraft();
  const args = { draft_id: id, recipients: RECIPIENTS, subject: 'Re: Rates' };
  missive.failSend = 400;
  assert.match((await call('send_draft', args)).text, /refused/);
  missive.failSend = 502;
  assert.match((await call('send_draft', args)).text, /unclear.*Do NOT try again/);
  missive.failSend = 0;
  assert.match((await call('send_draft', args)).text, /ended unclear/);
  assert.equal(missive.sent.length, 0);

  const stuck = await withDraft();
  stuck.missive.failDelete = true;
  const { data } = await stuck.call('send_draft', { ...args, draft_id: stuck.id });
  assert.equal(data.status, 'sent');
  assert.match(data.problems.join(), /old draft .* still there/);
  await stuck.call('send_draft', { ...args, draft_id: stuck.id });
  assert.equal(stuck.missive.sent.length, 1);
});

test('nothing but send_draft ever sends', async () => {
  const { missive, call } = await connect();
  await call('reply_to_conversation', { conversation_id: CONVERSATION, body: 'x' });
  await call('create_draft', { to_fields: [{ address: 'a@example.com' }], subject: 's', body: 'b' });
  assert.equal(missive.sent.length, 0);
  assert.equal((await call('create_draft', { to_fields: [{ address: 'a@example.com' }], subject: 's', body: 'b', send: true })).isError, true);
});

test('send_draft can schedule, and a scheduled email is not taken for a draft', async () => {
  const { missive, call, id } = await withDraft();
  const args = { draft_id: id, recipients: RECIPIENTS, subject: 'Re: Rates' };
  assert.match((await call('send_draft', { ...args, send_at: '2020-01-01T09:00:00Z' })).text, /in the past/);
  assert.match((await call('send_draft', { ...args, auto_followup: true })).text, /needs send_at/);
  assert.equal((await call('send_draft', { ...args, send_at: '2099-01-01T09:00:00' })).isError, true);
  const { data } = await call('send_draft', { ...args, send_at: '2099-01-01T09:00:00-05:00', auto_followup: true });
  assert.deepEqual([data.status, data.send_at], ['scheduled', '2099-01-01T14:00:00.000Z']);
  assert.equal(missive.sent.length, 0);
  assert.deepEqual([missive.scheduled[0].send, missive.scheduled[0].auto_followup], [false, true]);
  assert.match((await call('update_draft', { draft_id: data.message_id, subject: 'x' })).text, /scheduled to send/);
});

test('saved responses can be searched', async () => {
  const { call } = await connect();
  const { data } = await call('list_responses', { search: 'refund POLICY' });
  assert.deepEqual(data.map((r) => r.id), ['r1']);
});

test('search pages through conversations and says how far it got', async () => {
  const { missive, call } = await connect();
  missive.conversations = Array.from({ length: 120 }, (_, i) => ({
    id: `c${i}`,
    latest_message_subject: i % 40 === 0 ? `PO 77${i} Rates` : 'Other',
    authors: [{ name: 'Sam', address: 'sam@example.com' }],
    last_activity_at: 1_800_000_000 - i * 3600,
  }));
  const all = (await call('find_conversations', { query: 'rates PO sam' })).data;
  assert.deepEqual([all.matches.map((m) => m.id), all.complete, all.conversations_searched], [['c0', 'c40', 'c80'], true, 120]);

  // Stopping early leaves a cursor that carries on without skipping anything.
  const some = (await call('find_conversations', { query: 'po', limit: 2 })).data;
  assert.deepEqual([some.matches.map((m) => m.id), some.complete], [['c0', 'c40'], false]);
  const rest = (await call('find_conversations', { query: 'po', until: some.next_until })).data;
  assert.ok(rest.matches.some((m) => m.id === 'c80') && rest.complete);

  const since = new Date((1_800_000_000 - 30 * 3600) * 1000).toISOString().slice(0, 10);
  const recent = (await call('find_conversations', { query: 'po', since })).data;
  assert.deepEqual([recent.matches.map((m) => m.id).includes('c80'), recent.complete], [false, true]);
});
