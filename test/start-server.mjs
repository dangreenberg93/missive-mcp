/** Starts the built server as its own process, against the fakes. */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

export async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', './test/stub-missive.mjs', 'dist/server.js'], {
    env: { ...process.env, PORT: String(port), BASE_URL: `http://localhost:${port}`, ...env },
    stdio: ['ignore', 'pipe', env.QUIET ? 'ignore' : 'inherit'],
  });
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error('server exited')));
  });
  return { url: `http://localhost:${port}`, stop: () => child.kill() };
}
