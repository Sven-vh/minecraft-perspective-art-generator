// Vite plugin: lets the app save exports straight into a folder on this computer, such as a world's datapacks folder.
// Active while the app runs from this project (run.bat, npm start, npm run dev). A static copy of the site
// has no /api and the app falls back to normal downloads.
//
//   GET  /api/local                       what this computer offers: { platform, canPick, minecraft }
//   GET  /api/folder?dir=...              checks a folder path: { path } or { error }
//   POST /api/pick-folder  {start}        opens the Windows folder window: { path } or { cancelled }
//   POST /api/save?dir=...&name=...       body = the file: { path, dir, replaced }
//
// Only the app's own page may call it: the Host must be this computer (no DNS rebinding), and every call needs the
// x-perspective-art header, which another website cannot send without a CORS preflight this server never approves.
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { Plugin } from 'vite';

const FILE = /^[^<>:"/\\|?*\x00-\x1f]+\.(zip|schem|litematic|nbt|mcfunction|csv|png)$/i;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_BYTES = 512 * 1024 * 1024;

type Req = IncomingMessage;
type Res = ServerResponse;

function send(res: Res, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function fromApp(req: Req): boolean {
  let host = '';
  try { host = new URL(`http://${req.headers.host}`).hostname; } catch { return false; }
  if (!LOCAL_HOSTS.has(host)) return false;
  if (req.headers['x-perspective-art'] !== '1') return false;
  const origin = req.headers.origin;
  return !origin || origin === `http://${req.headers.host}`;
}

function minecraftDir(): string | null {
  const dir = process.platform === 'win32' ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), '.minecraft')
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'minecraft')
    : join(homedir(), '.minecraft');
  return isDir(dir) ? dir : null;
}

function isDir(p: string) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** Accepts pasted paths: quotes from "Copy as path", %APPDATA%, ~. */
function folderPath(raw: string | null | undefined): { path?: string; error?: string } {
  let p = (raw || '').trim().replace(/^"(.*)"$/, '$1').trim();
  if (!p) return { error: 'No folder chosen.' };
  p = p.replace(/%([^%]+)%/g, (m, v: string) => process.env[v] ?? process.env[v.toUpperCase()] ?? m);
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = join(homedir(), p.slice(1));
  if (!isAbsolute(p)) return { error: 'Use the full folder path, starting with the drive (C:\\...).' };
  p = resolve(p);
  if (!isDir(p)) return { error: 'That folder does not exist.' };
  return { path: p };
}

function readBody(req: Req, limit: number): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { fail(new Error('File too large.')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => ok(Buffer.concat(parts)));
    req.on('error', fail);
  });
}

let picking = false;
function pickFolder(script: string, start: string): Promise<{ path?: string; cancelled?: boolean; error?: string }> {
  return new Promise(done => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script], {
      windowsHide: true,
      env: { ...process.env, PERSPECTIVE_ART_START: start, PERSPECTIVE_ART_TITLE: 'Choose where Perspective Art Generator saves its files' },
    });
    let out = '', err = '';
    ps.stdout.setEncoding('utf8').on('data', d => (out += d));
    ps.stderr.setEncoding('utf8').on('data', d => (err += d));
    ps.on('error', e => done({ error: 'Could not open the folder window: ' + e.message }));
    ps.on('close', code => {
      const path = out.trim();
      if (code !== 0) done({ error: 'The folder window failed: ' + (err.trim().split('\n')[0] || `exit code ${code}`) });
      else done(path ? { path } : { cancelled: true });
    });
  });
}

export function localFiles(): Plugin {
  let root = process.cwd();
  const handle = async (req: Req, res: Res, next: () => void) => {
    const url = new URL(req.url || '/', 'http://local');
    if (!url.pathname.startsWith('/api/')) return next();
    if (!fromApp(req)) return send(res, 403, { error: 'Only the Perspective Art Generator page on this computer may use this.' });
    try {
      if (req.method === 'GET' && url.pathname === '/api/local') {
        return send(res, 200, { platform: process.platform, canPick: process.platform === 'win32', minecraft: minecraftDir() });
      }
      if (req.method === 'GET' && url.pathname === '/api/folder') {
        return send(res, 200, folderPath(url.searchParams.get('dir')));
      }
      if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
        if (process.platform !== 'win32') return send(res, 200, { error: 'Type or paste the folder path instead.' });
        if (picking) return send(res, 409, { error: 'The folder window is already open (it may be behind another window).' });
        let start = '';
        try { start = folderPath(JSON.parse((await readBody(req, 64 * 1024)).toString('utf8') || '{}').start).path || ''; } catch { /* no start folder */ }
        picking = true;
        try {
          return send(res, 200, await pickFolder(join(root, 'tools', 'pick-folder.ps1'), start || minecraftDir() || homedir()));
        } finally {
          picking = false;
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/save') {
        const dir = folderPath(url.searchParams.get('dir'));
        if (!dir.path) return send(res, 400, dir);
        const name = url.searchParams.get('name') || '';
        if (!FILE.test(name) || name.startsWith('.')) return send(res, 400, { error: 'Not a file name this app saves.' });
        const data = await readBody(req, MAX_BYTES);
        const file = join(dir.path, name);
        const replaced = existsSync(file);
        await writeFile(file, data);
        return send(res, 200, { path: file, dir: dir.path, replaced });
      }
      return send(res, 404, { error: 'Unknown request.' });
    } catch (e) {
      return send(res, 500, { error: (e as Error).message });
    }
  };
  return {
    name: 'perspective-art-local-files',
    configResolved(c) { root = c.root; },
    configureServer(server) { server.middlewares.use((req, res, next) => void handle(req, res, next)); },
    configurePreviewServer(server) { server.middlewares.use((req, res, next) => void handle(req, res, next)); },
  };
}
