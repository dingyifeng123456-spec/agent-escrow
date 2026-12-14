// One-command demo: starts the backend in mock mode (built-in
// demo data, no chain access, nothing to install), exercises the
// API, advances a demo deal, and shuts down cleanly.
//
//   npm run demo            run through once and exit
//   npm run demo -- --serve keep serving until Ctrl-C
//
// PORT overrides the listen port (default: a free ephemeral port).

import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serve = process.argv.includes('--serve');

async function freePort() {
  if (process.env.PORT) return Number(process.env.PORT);
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', path.join(here, 'src', 'index.js')],
  {
    env: {
      ...process.env,
      DATA_SOURCE: 'mock',
      HOST: '127.0.0.1',
      PORT: String(port),
      DB_PATH: ':memory:',
      WEBHOOK_ALLOW_PRIVATE: '1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  },
);
child.stdout.on('data', (chunk) => process.stdout.write(chunk));

let childExited = false;
child.on('exit', () => {
  childExited = true;
});

async function waitForHealth() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (childExited) throw new Error('backend exited during startup');
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) return response.json();
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('backend did not become healthy in time');
}

async function getJson(pathname) {
  const response = await fetch(base + pathname);
  if (!response.ok) throw new Error(`GET ${pathname} -> ${response.status}`);
  return response.json();
}

try {
  const health = await waitForHealth();
  console.log(`[demo] healthy: source=${health.source} cached_deals=${health.cached_deals}`);

  const stats = await getJson('/api/stats');
  console.log(
    `[demo] stats: deals=${stats.deal_count} open=${stats.open_count} ` +
      `listed=${stats.listed_count} settled=${stats.settled_count}`,
  );

  const open = await getJson('/api/open');
  console.log(`[demo] open board: ${open.total} listing(s) waiting for a seller`);

  const simulated = await fetch(`${base}/api/dev/simulate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ deal_id: 1 }),
  }).then((response) => response.json());
  console.log(
    `[demo] simulated deal 1 -> state=${simulated.deal.state} ` +
      `(sync events=${simulated.sync.events})`,
  );

  if (serve) {
    console.log(`[demo] serving at ${base} — Ctrl-C to stop`);
    console.log(`[demo] try: curl ${base}/api/deals?limit=3`);
    await new Promise((resolve) => {
      process.on('SIGINT', resolve);
      process.on('SIGTERM', resolve);
      child.on('exit', resolve);
    });
  } else {
    console.log('[demo] done. Keep it running with: npm run demo -- --serve');
  }
} finally {
  if (!childExited) {
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => child.on('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    if (!childExited) child.kill('SIGKILL');
  }
}
