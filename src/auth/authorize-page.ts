/**
 * The two pages of the sign-in: "Sign in with Missive", and the API token, which is asked once.
 */

interface SignInPage {
  /** Where the client sends people back to, shown so that they can see who is asking. */
  clientHost: string;
  /** Hidden form fields. */
  fields: Record<string, string | undefined>;
}

interface TokenPage extends SignInPage {
  /** Who signed in with Missive just now, if they did. */
  signedInAs?: string;
  error?: string;
}

export function renderSignInPage({ clientHost, fields }: SignInPage): string {
  return page(`
    <p>This gives <strong>${escapeHtml(clientHost)}</strong> access to your Missive: reading, drafting and sending email, and changing conversations, rules and calendars.</p>
    <p>Only continue if you just asked to connect it.</p>
    <form method="POST" action="/missive/start">
      ${hidden(fields)}
      <button type="submit">Sign in with Missive</button>
    </form>`);
}

export function renderTokenPage({ clientHost, fields, signedInAs, error }: TokenPage): string {
  const intro = signedInAs
    ? `<p>You are signed in as <strong>${escapeHtml(signedInAs)}</strong>. One last step, which you only do once: Missive needs an API token for drafts and tables.</p>`
    : `<p>This gives <strong>${escapeHtml(clientHost)}</strong> access to your Missive.</p>`;
  return page(`
    ${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
    ${intro}
    <ol>
      <li>In Missive, open <strong>Settings</strong>, then <strong>API</strong>.</li>
      <li>Click <strong>Create a new token</strong> and copy it.</li>
      <li>Paste it here.</li>
    </ol>
    <form method="POST" action="/authorize-submit">
      ${hidden(fields)}
      <label for="pat">Missive API token</label>
      <input type="password" id="pat" name="pat" required minlength="20" placeholder="Paste your API token" autocomplete="off">
      <button type="submit">Finish</button>
      <p class="help">It is stored encrypted. Next time, signing in with Missive is enough.</p>
    </form>`);
}

function page(content: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect to Missive</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f5f5f5; display: flex; justify-content: center; align-items: center; min-height: 100vh; padding: 20px; }
    .card { background: white; border-radius: 12px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); padding: 40px; max-width: 440px; width: 100%; }
    h1 { font-size: 1.4em; margin-bottom: 12px; color: #1a1a1a; }
    p, ol { color: #555; font-size: 0.9em; margin-bottom: 16px; line-height: 1.5; }
    ol { padding-left: 20px; }
    label { display: block; font-weight: 600; font-size: 0.85em; color: #333; margin-bottom: 8px; }
    input[type="password"] { width: 100%; padding: 10px 12px; border: 1px solid #ccc; border-radius: 6px; font-size: 0.95em; font-family: monospace; }
    input[type="password"]:focus { outline: none; border-color: #2f6fb5; box-shadow: 0 0 0 3px rgba(47,111,181,0.2); }
    button { width: 100%; padding: 12px; background: #2f6fb5; color: white; border: none; border-radius: 6px; font-size: 1em; font-weight: 600; cursor: pointer; margin-top: 16px; }
    button:hover { background: #255a94; }
    .error { background: #fef2f2; color: #b91c1c; padding: 10px 14px; border-radius: 6px; font-size: 0.85em; line-height: 1.5; margin-bottom: 16px; border: 1px solid #fecaca; }
    .help { font-size: 0.8em; color: #666; margin: 12px 0 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Connect to Missive</h1>${content}
  </div>
</body>
</html>`;
}

function hidden(fields: Record<string, string | undefined>): string {
  return Object.entries(fields)
    .filter(([, value]) => value)
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value!)}">`)
    .join('\n      ');
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
