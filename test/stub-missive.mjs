/** Preloaded into the server under test, so that it never calls the real Missive API. */
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const { hostname, pathname } = new URL(url instanceof Request ? url.url : url);
  if (hostname === 'localhost') return realFetch(url, init);
  if (hostname !== 'public.missiveapp.com') throw new Error(`Unexpected request to ${hostname}`);
  if (new Headers(init?.headers).get('Authorization')?.includes('revoked')) return Response.json({}, { status: 401 });
  if (pathname.endsWith('/users')) return Response.json({ users: [{ id: 'u1', email: 'me@example.com', me: true }] });
  return Response.json({ organizations: [{ id: 'org-1', name: 'Test Org' }] });
};
