/** In-memory stand-in for the Missive REST API, with the behavior seen on the real one (Dec 2026). */
import { randomUUID } from 'node:crypto';

export const ME = 'me@example.com';

const json = (body, status = 200, headers = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers });

export function fakeMissive({ conversationId, messages = [], sanitize = (html) => html }) {
  const state = { files: new Map(), calls: [], drafts: new Map(), rateLimitNext: 0, active: 0, maxActive: 0, mergedInto: undefined, sent: [], conversations: [], scheduled: [], failSend: 0, failDelete: false, refuseFrom: undefined, beforeCreate: undefined };

  function respond(method, path, query, body) {
    if (state.rateLimitNext > 0) {
      state.rateLimitNext--;
      return json({ error: 'Too many requests' }, 429, { 'Retry-After': '1' });
    }
    const inConversation = path.match(/^\/conversations\/([^/]+)\/(messages|posts|comments|drafts)$/);
    if (inConversation) {
      if (Number(query.get('limit')) > 10) return json({ error: { message: "max 'limit' value is 10" } }, 400);
      const [, id, kind] = inConversation;
      if (kind === 'messages') {
        const until = Number(query.get('until') ?? Infinity);
        const page = messages.filter((m) => (m.delivered_at ?? 0) <= until).slice(0, Number(query.get('limit')));
        return json({ messages: page.map(({ body: _body, ...rest }) => rest) });
      }
      if (kind === 'drafts') return json({ drafts: [...state.drafts.values()].filter((d) => d.conversation.id === id) });
      return json({ [kind]: [] });
    }
    if (method === 'GET' && path === '/conversations') {
      const until = Number(query.get('until') ?? Infinity);
      return json({ conversations: state.conversations.filter((c) => c.last_activity_at <= until).slice(0, Number(query.get('limit'))) });
    }
    if (method === 'GET' && path.startsWith('/conversations/')) {
      return json({ conversations: [{ id: state.mergedInto ?? conversationId, organization: { id: 'org-1' } }] });
    }
    if (method === 'PATCH' && path.startsWith('/conversations/')) return json({ conversations: body.conversations });
    if (path === '/responses') return json({ responses: [{ id: 'r1', title: 'Refund', body: 'Our <b>policy</b>' }, { id: 'r2', title: 'Hours', body: 'x' }] });
    if (path === '/users') return json({ users: [{ id: 'u1', email: ME, me: true }, { id: 'u2', email: 'x@example.com' }] });
    if (method === 'POST' && path === '/drafts') {
      const draft = body.drafts;
      state.beforeCreate?.(draft);
      if (draft.from_field && draft.from_field.address === state.refuseFrom) return json({ error: 'cannot send from' }, 400);
      if (draft.send && state.failSend) return json({ error: 'send failed' }, state.failSend);
      const id = randomUUID();
      // Without a conversation id a draft always starts a new conversation.
      const conversation = draft.conversation ?? randomUUID();
      let html = sanitize(draft.body);
      if (draft.add_default_signature && draft.from_field) html += '<div class="missive_signature">Best, Me</div>';
      if (draft.quote_previous_message) html += '<div>On Monday, X wrote:</div><div class="missive_quote">old text</div>';
      const attachments = (draft.attachments ?? []).map(({ filename, base64_data }) => {
        const fileId = randomUUID();
        state.files.set(`/files/${fileId}`, Buffer.from(base64_data, 'base64'));
        return { id: fileId, filename, size: 1, url: `https://attachments.example.com/files/${fileId}` };
      });
      const stored = { ...draft, id, body: html, attachments, type: 'email', updated_at: 1, email_message_id: '<>', conversation: { id: conversation } };
      if (draft.send_at) {
        state.scheduled.push({ ...stored, email_message_id: `<${id}@example.com>` });
      } else if (draft.send) {
        Object.assign(stored, { email_message_id: `<${id}@example.com>`, delivered_at: 500 });
        state.sent.push(stored);
        messages.unshift(stored);
      } else {
        state.drafts.set(id, stored);
      }
      return json({ drafts: { id, conversation } }, 201);
    }
    if (method === 'GET' && path.startsWith('/messages/')) {
      const found = path.slice(10).split(',').map((id) => state.drafts.get(id) ?? [...state.scheduled, ...messages].find((m) => m.id === id));
      if (found.some((m) => !m)) return json({ error: 'not found' }, 404);
      return json({ messages: found.length === 1 ? found[0] : found });
    }
    if (method === 'POST') return json(body, 201);
    if (method === 'DELETE' && path.startsWith('/drafts/')) {
      if (state.failDelete) return json({ error: 'no' }, 500);
      return state.drafts.delete(path.slice(8)) ? json(null, 204) : json({ error: 'not found' }, 404);
    }
    return json({ error: `unhandled ${method} ${path}` }, 500);
  }

  state.fetch = async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.startsWith('/files/')) return new Response(state.files.get(pathname));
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
