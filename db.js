// Small promise wrapper around IndexedDB.
//
// Stores:
//   recipes    recipe JSON, key = id
//   images     photo Blobs, key = path ("images/x.jpg")
//   outbox     pending Drive operations, key = seq (run in order)
//   conflicts  losing versions, kept 7 days, key = key
//   files      what is on Drive, key = path -> {driveId, modifiedTime}
//   meta       folder ids, sign-in token, last sync time

const DB_NAME = 'recipes';

let opening;
function open() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('recipes', { keyPath: 'id' });
      db.createObjectStore('images');
      db.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
      db.createObjectStore('conflicts', { keyPath: 'key', autoIncrement: true });
      db.createObjectStore('files');
      db.createObjectStore('meta');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

const done = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/**
 * Run `work(stores)` in one transaction: all of it is saved, or none.
 * Inside `work`, only await database requests - awaiting anything else
 * (fetch, timers) closes the transaction.
 */
export async function tx(names, work) {
  const db = await open();
  const transaction = db.transaction(names, 'readwrite');
  const committed = new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error ?? new Error('Storage transaction failed'));
  });
  const stores = {};
  for (const name of names) {
    const s = transaction.objectStore(name);
    stores[name] = {
      get: (key) => done(s.get(key)),
      all: () => done(s.getAll()),
      keys: () => done(s.getAllKeys()),
      put: (value, key) => done(s.put(value, key)),
      delete: (key) => done(s.delete(key)),
      clear: () => done(s.clear()),
    };
  }
  let result;
  try {
    result = await work(stores);
  } catch (error) {
    committed.catch(() => {});
    try { transaction.abort(); } catch { /* already finished */ }
    throw error;
  }
  await committed;
  return result;
}

export const get = (store, key) => tx([store], (s) => s[store].get(key));
export const all = (store) => tx([store], (s) => s[store].all());
export const keys = (store) => tx([store], (s) => s[store].keys());
export const put = (store, value, key) => tx([store], (s) => s[store].put(value, key));
export const del = (store, key) => tx([store], (s) => s[store].delete(key));
