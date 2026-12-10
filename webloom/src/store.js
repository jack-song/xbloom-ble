// Where webloom keeps recipes: IndexedDB in the browser, one record per recipe.
//
//   { file, text, mtime, brewedAt, notes }
//
// `file` is the recipe's identity (the old cache filename, e.g. 2026-09-04-dose15.yaml),
// `text` its YAML exactly as it will be handed to the machine, `brewedAt` when it last
// started a brew (epoch ms, or null), `notes` the user's free text. The Python web UI
// kept the last two in side ledgers beside the files; here they ride on the record, so
// a rename or delete can't leave them behind.
//
// Two backends with the same four async methods: `idbStore()` for the page and
// `memoryStore()` for tests.

const DB_NAME = 'webloom';
const STORE = 'recipes';

/** IndexedDB-backed store. */
export async function idbStore({ indexedDB = globalThis.indexedDB } = {}) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'file' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const run = (mode, fn) =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  return {
    get: (file) => run('readonly', (s) => s.get(file)),
    all: () => run('readonly', (s) => s.getAll()),
    put: (rec) => run('readwrite', (s) => s.put(rec)).then(() => rec),
    delete: (file) => run('readwrite', (s) => s.delete(file)),
  };
}

/** In-memory store with the same interface (tests). */
export function memoryStore(records = []) {
  const m = new Map(records.map((r) => [r.file, { ...r }]));
  return {
    get: async (file) => (m.has(file) ? { ...m.get(file) } : undefined),
    all: async () => [...m.values()].map((r) => ({ ...r })),
    put: async (rec) => (m.set(rec.file, { ...rec }), rec),
    delete: async (file) => void m.delete(file),
  };
}

/**
 * Is this origin's storage persistent (exempt from the browser's eviction)? Asks for it
 * once if not. → true / false, or null when the browser has no Storage API.
 */
export async function persistence({ storage = globalThis.navigator?.storage, ask = true } = {}) {
  if (!storage?.persisted) return null;
  if (await storage.persisted()) return true;
  return ask && storage.persist ? storage.persist() : false;
}
