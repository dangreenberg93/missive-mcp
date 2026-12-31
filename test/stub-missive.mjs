import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Preloaded into the server under test, so that it never calls the real Missive API. */
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const { hostname, pathname } = new URL(url instanceof Request ? url.url : url);
  if (hostname === 'localhost') return realFetch(url, init);
  if (hostname !== 'public.missiveapp.com') throw new Error(`Unexpected request to ${hostname}`);
  // Test API tokens look like "test-token-<user id>", with anything after it.
  const token = new Headers(init?.headers).get('Authorization') ?? '';
  if (token.includes('revoked') || existsSync(join(process.env.DATA_DIR, 'refuse-tokens'))) return Response.json({}, { status: 401 });
  const id = token.match(/[0-9a-f]{8}-[0-9a-f-]{27}/)?.[0] ?? 'u1';
  if (pathname.endsWith('/users')) return Response.json({ users: [{ id: 'other' }, { id, email: `${id}@example.com`, me: true }] });
  return Response.json({ organizations: [{ id: 'org-1', name: 'Test Org' }] });
};
