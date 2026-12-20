// "Save to a folder" in the browser itself, with the File System Access API (Chrome, Edge and Opera on a computer),
// like Photopea: the visitor picks a folder once and exports are written straight into it. The folder is remembered
// between visits (IndexedDB keeps the folder handle); the browser asks again for permission when it needs to.
// Chromium refuses folders inside AppData, where the default .minecraft is: run.bat's local server can write there.
import { getValue, putValue } from './filestore.ts';

type Perm = 'granted' | 'denied' | 'prompt';
interface DirHandle extends FileSystemDirectoryHandle {
  queryPermission?(d: { mode: 'readwrite' }): Promise<Perm>;
  requestPermission?(d: { mode: 'readwrite' }): Promise<Perm>;
}
type Picker = (o?: { id?: string; mode?: 'read' | 'readwrite'; startIn?: FileSystemHandle | string }) => Promise<DirHandle>;
const picker = () => (window as unknown as { showDirectoryPicker?: Picker }).showDirectoryPicker;

const KEY = 'export-folder';
let handle: DirHandle | null = null;
let loading: Promise<void> | null = null;

/** The browser can save into a folder the visitor picks. */
export const canPickDir = () => typeof picker() === 'function' && isSecureContext;

/** Loads the folder picked on an earlier visit. */
export function loadDir(): Promise<void> {
  return (loading ??= getValue(KEY).then(v => {
    if (v && typeof v === 'object' && (v as DirHandle).kind === 'directory') handle = v as DirHandle;
  }));
}

/** The picked folder's name ('' when there is none). Browsers only tell the name, not the whole path. */
export const dirName = () => handle?.name || '';

/** Opens the browser's folder window; must run from a click. True when a folder was picked, false when cancelled. */
export async function chooseDir(): Promise<boolean> {
  try {
    const h = await picker()!({ id: 'perspective-art', mode: 'readwrite', ...(handle ? { startIn: handle } : {}) });
    handle = h;
    void putValue(KEY, h);
    return true;
  } catch (e) {
    if ((e as DOMException).name === 'AbortError') return false;
    throw e;
  }
}

/** Makes sure the picked folder may be written, asking the visitor when needed; must run from a click. */
export async function dirReady(): Promise<'ok' | 'none' | 'denied'> {
  if (!handle) return 'none';
  if (!handle.queryPermission) return 'ok';
  if ((await handle.queryPermission({ mode: 'readwrite' })) === 'granted') return 'ok';
  return (await handle.requestPermission?.({ mode: 'readwrite' })) === 'granted' ? 'ok' : 'denied';
}

/** Writes one file into the picked folder, replacing a file with the same name. */
export async function writeToDir(name: string, data: Uint8Array | Blob): Promise<{ replaced: boolean }> {
  if (!handle) throw new Error('no folder chosen');
  let replaced = false;
  try { await handle.getFileHandle(name); replaced = true; } catch { /* a new file */ }
  const file = await handle.getFileHandle(name, { create: true });
  const out = await file.createWritable();
  try {
    await out.write(data instanceof Blob ? data : new Blob([data as BlobPart]));
    await out.close();
  } catch (e) {
    await out.abort().catch(() => undefined);
    throw e;
  }
  return { replaced };
}
