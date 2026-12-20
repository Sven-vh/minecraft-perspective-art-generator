// Started by run.bat (or `npm start`): builds the app when the code changed since the last build,
// serves it on this computer only and opens it in the default browser.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, preview } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const PORT = 4731; // fixed, so saved settings (stored per address) are there next time
const url = `http://localhost:${PORT}/`;

const openBrowser = (u) => {
  if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', u], { detached: true, stdio: 'ignore' }).unref();
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [u], { detached: true, stdio: 'ignore' }).unref();
};

// already running (run.bat started twice)? then just open it again
try {
  const res = await fetch(url, { signal: AbortSignal.timeout(800) });
  if ((await res.text()).includes('<title>Perspective Art Generator')) {
    console.log(`Perspective Art Generator is already running at ${url}, opening it.`);
    openBrowser(url);
    process.exit(0);
  }
} catch { /* nothing there: start it */ }

const newest = (p) => {
  if (!existsSync(p)) return 0;
  const s = statSync(p);
  if (!s.isDirectory()) return s.mtimeMs;
  return Math.max(0, ...readdirSync(p).map(f => newest(join(p, f))));
};
const built = join(root, 'dist', 'index.html');
const sources = ['src', 'index.html', 'package.json', 'package-lock.json', 'vite.config.ts'].map(f => join(root, f));
if (!existsSync(built) || Math.max(...sources.map(newest)) > statSync(built).mtimeMs) {
  console.log('Building Perspective Art Generator (only after the code changed)...');
  await build({ root, logLevel: 'warn' });
}

let server;
try {
  server = await preview({ root, logLevel: 'warn', preview: { port: PORT, strictPort: true, open: false } });
} catch (e) {
  console.error(`\nPort ${PORT} is used by another program: ${e.message}`);
  process.exit(1);
}
console.log(`\n  Perspective Art Generator is running at ${url}\n  Keep this window open while you use it. Close it (or press Ctrl+C) to stop.\n`);
openBrowser(url);
const stop = () => server.close().finally(() => process.exit(0));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
