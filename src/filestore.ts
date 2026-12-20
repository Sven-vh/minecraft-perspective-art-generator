// Keeps the uploaded picture file and the export folder between visits (IndexedDB holds big files and folder
// handles, localStorage does not).
const DB = 'perspective-art', STORE = 'files';

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function run<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((res, rej) => {
      const req = f(db.transaction(STORE, mode).objectStore(STORE));
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  } finally {
    db.close();
  }
}

export const putFile = (key: string, file: Blob) => run('readwrite', s => s.put(file, key)).then(() => true, () => false);
export const getFile = (key: string) => run<Blob | undefined>('readonly', s => s.get(key)).then(b => (b instanceof Blob ? b : null), () => null);
/** Any value IndexedDB can store, such as a folder handle. */
export const putValue = (key: string, v: unknown) => run('readwrite', s => s.put(v, key)).then(() => true, () => false);
export const getValue = (key: string) => run<unknown>('readonly', s => s.get(key)).then(v => v ?? null, () => null);
export const deleteFile = (key: string) => run('readwrite', s => s.delete(key)).then(() => true, () => false);
