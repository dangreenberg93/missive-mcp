/** Preloaded into the server under test, so that it never calls the real Missive API. */
globalThis.fetch = async () => Response.json({ organizations: [{ id: 'org-1', name: 'Test Org' }] });
