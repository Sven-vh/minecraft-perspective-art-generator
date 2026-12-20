// "Save to a folder": exports go straight into a folder on this computer through the local server
// (tools/local-files.ts). Only available when the app runs from the project (run.bat, npm start, npm run dev).

const H = { 'x-perspective-art': '1' };

export interface LocalInfo {
  platform: string;
  canPick: boolean; // a native folder window can be opened (Windows)
  minecraft: string | null; // the .minecraft folder, when it exists
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T & { error?: string }> {
  try {
    const r = await fetch(url, { ...init, headers: { ...H, ...(init.headers || {}) } });
    if (!(r.headers.get('content-type') || '').includes('application/json')) return { error: 'The local server is not running.' } as T & { error?: string };
    return await r.json();
  } catch {
    return { error: 'The local server is not running. Start it with run.bat.' } as T & { error?: string };
  }
}

let info: Promise<LocalInfo | null> | null = null;
/** What the local server offers, or null when the page is not served by it. */
export function localInfo(): Promise<LocalInfo | null> {
  // the helper only exists on the local server (run.bat), never on the public site
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return Promise.resolve(null);
  return (info ??= call<LocalInfo>('/api/local').then(r => (r.error || !r.platform ? null : r)));
}

export const pickFolder = (start: string) =>
  call<{ path?: string; cancelled?: boolean }>('/api/pick-folder', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ start }) });

export const checkFolder = (dir: string) => call<{ path?: string }>('/api/folder?dir=' + encodeURIComponent(dir));

export async function saveToFolder(dir: string, name: string, data: Uint8Array | Blob) {
  const q = `?dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(name)}`;
  return call<{ path?: string; dir?: string; replaced?: boolean }>('/api/save' + q, { method: 'POST', body: data as BodyInit });
}

/** The end of a long path, for messages: "…\saves\My World\datapacks". */
export function shortPath(p: string, keep = 3) {
  const parts = p.split(/[\\/]/).filter(Boolean);
  const sep = p.includes('\\') ? '\\' : '/';
  return parts.length <= keep ? p : '…' + sep + parts.slice(-keep).join(sep);
}
