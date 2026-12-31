/** Stand-in for Missive's MCP server and its sign-in service. */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const tool = (name, description = name) => ({
  name,
  description,
  inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'see get_conversations' } } },
});

export async function fakeOfficial() {
  const state = {
    down: false,
    refreshable: true,
    registrations: 0,
    refreshes: 0,
    calls: [],
    person: randomUUID(),
    access: new Map(), // token -> user id
    refresh: new Map(),
    authorize: undefined,
    tools: ['search_conversations', 'update_conversation', 'compose_draft', 'deliver_draft', 'create_post', 'search_rules', 'manage_rules', 'brand_new_tool'].map((n) => tool(n)),
  };
  const issue = (person) => {
    const tokens = { access_token: `a-${randomUUID()}`, refresh_token: `r-${randomUUID()}`, expires_in: 3600 };
    state.access.set(tokens.access_token, person);
    state.refresh.set(tokens.refresh_token, person);
    return tokens;
  };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    if (state.down) return send(503, {});
    if (req.url === '/oauth/register') {
      state.registrations++;
      return send(201, { client_id: 'official-client' });
    }
    if (req.url === '/oauth/token') {
      const form = Object.fromEntries(new URLSearchParams(raw));
      if (form.grant_type === 'authorization_code') {
        return form.code === 'good' && form.code_verifier ? send(200, issue(state.person)) : send(400, { error: 'invalid_grant' });
      }
      state.refreshes++;
      // Each refresh token works once.
      const person = state.refresh.get(form.refresh_token);
      if (!state.refreshable || !state.refresh.delete(form.refresh_token)) return send(400, { error: 'invalid_grant' });
      return send(200, issue(person));
    }
    if (req.method !== 'POST') return send(405);
    if (!state.access.has(req.headers.authorization?.slice(7))) return send(401);
    const { id, method, params } = JSON.parse(raw);
    if (id === undefined) return send(202);
    const reply = (result) => send(200, { jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
    }
    if (method === 'tools/list') return reply({ tools: state.tools });
    if (params.name === 'search_users') {
      const id = state.access.get(req.headers.authorization.slice(7));
      const user = `<user id="${id}" name="A &quot;B&quot;" email="${id}@example.com" current_user="true" organization_ids="o" />`;
      return reply({ content: [{ type: 'text', text: state.anonymous ? '<users></users>' : `<users>${user}</users>` }] });
    }
    state.calls.push(params);
    return reply({ content: [{ type: 'text', text: `official ${params.name}` }] });
  });
  await new Promise((resolve) => server.listen(0, resolve));
  state.url = `http://localhost:${server.address().port}`;
  state.close = () => server.close();
  return state;
}
