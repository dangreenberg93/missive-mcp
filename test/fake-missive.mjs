/** In-memory stand-in for the Missive REST API, with the behavior seen on the real one (Dec 2026). */
import { randomUUID } from 'node:crypto';

export const ME = 'me@example.com';

const json = (body, status = 200, headers = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers });

export function fakeMissive({ conversationId, messages = [], sanitize = (html) => html }) {
  const state = { calls: [], drafts: new Map(), rateLimitNext: 0, active: 0, maxActive: 0, mergedInto: undefined };

  function respond(method, path, query, body) {
    if (state.rateLimitNext > 0) {
      state.rateLimitNext--;
      return json({ error: 'Too many requests' }, 429, { 'Retry-After': '1' });
    }
    const inConversation = path.match(/^\/conversations\/([^/]+)\/(messages|posts|comments|drafts)$/);
    if (inConversation) {
      if (Number(query.get('limit')) > 10) return json({ error: { message: "max 'limit' value is 10" } }, 400);
      const [, id, kind] = inConversation;
      if (kind === 'messages') return json({ messages: messages.map(({ body: _body, ...rest }) => rest) });
      if (kind === 'drafts') return json({ drafts: [...state.drafts.values()].filter((d) => d.conversation.id === id) });
      return json({ [kind]: [] });
    }
    if (method === 'GET' && path.startsWith('/conversations/')) {
      return json({ conversations: [{ id: state.mergedInto ?? conversationId, organization: { id: 'org-1' } }] });
    }
    if (method === 'PATCH' && path.startsWith('/conversations/')) return json({ conversations: body.conversations });
    if (path === '/users') return json({ users: [{ id: 'u1', email: ME, me: true }, { id: 'u2', email: 'x@example.com' }] });
    if (method === 'POST' && path === '/drafts') {
      const draft = body.drafts;
      const id = randomUUID();
      // Without a conversation id a draft always starts a new conversation.
      const conversation = draft.conversation ?? randomUUID();
      let html = sanitize(draft.body);
      if (draft.add_default_signature) html += '<div class="missive_signature">Best, Me</div>';
      if (draft.quote_previous_message) html += '<div>On Monday, X wrote:</div><div class="missive_quote">old text</div>';
      state.drafts.set(id, { ...draft, id, body: html, conversation: { id: conversation } });
      return json({ drafts: { id, conversation } }, 201);
    }
    if (method === 'GET' && path.startsWith('/messages/')) {
      const found = path.slice(10).split(',').map((id) => state.drafts.get(id) ?? messages.find((m) => m.id === id));
      if (found.some((m) => !m)) return json({ error: 'not found' }, 404);
      return json({ messages: found.length === 1 ? found[0] : found });
    }
    if (method === 'POST') return json(body, 201);
    if (method === 'DELETE') return json(null, 204);
    return json({ error: `unhandled ${method} ${path}` }, 500);
  }

  state.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace(/^\/v1/, '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    state.calls.push({ method, path, query: Object.fromEntries(searchParams), body });
    state.maxActive = Math.max(state.maxActive, ++state.active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    state.active--;
    return respond(method, path, searchParams, body);
  };
  return state;
}
