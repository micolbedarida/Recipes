// Local writes, the outbox, Google sign-in and Drive sync.
//
// Every change is written to IndexedDB first and queued in the outbox.
// sync() then pulls newer files from Drive and pushes the queue.

import * as db from './db.js';
import {
  nowIso, planOutbox, decideMerge, uniqueId, checkBookName, rootCandidates, ROOT_NAME, OLD_ROOT_NAME,
  THEMES, isTheme,
} from './logic.js';

const API = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const FOLDER = 'application/vnd.google-apps.folder';
const BOOK_FILE = 'cookbook.json';
const SETTINGS_FILE = 'settings.json';
const KEEP_CONFLICTS_MS = 7 * 24 * 60 * 60 * 1000;

// ---------- Status ----------

export const status = {
  configured: false,
  signedIn: false,
  syncing: false,
  pending: 0,
  lastSync: null,
  error: null,
  notice: null,    // progress text, e.g. "Downloading 12 of 189"
  missing: [],     // recipes deleted elsewhere, waiting for the user's decision
  needsName: false, // a new person, signed in, with no cookbook name yet
  remoteEmpty: false, // Drive has no recipes: offer the first import
};

const listeners = new Set();
export const onStatus = (fn) => listeners.add(fn);
let dataVersion = 0; // bumps whenever recipes or images change
function emit(changedData = false) {
  if (changedData) dataVersion++;
  for (const fn of listeners) fn(status, dataVersion);
}

// ---------- Local writes ----------

async function enqueue(stores, op) {
  const { remove, add } = planOutbox(await stores.outbox.all(), op);
  for (const seq of remove) await stores.outbox.delete(seq);
  if (add) await stores.outbox.put({ ...add });
}

async function countPending() {
  status.pending = (await db.keys('outbox')).length;
}

async function afterLocalChange() {
  await countPending();
  emit(true);
  scheduleSync();
}

const addConflict = (stores, recipe, reason) =>
  stores.conflicts.put({ id: recipe.id, recipe, reason, savedAt: nowIso() });

/**
 * Save a new or edited recipe.
 * `base` is the `updated` value the editor started from (null for new).
 */
export async function saveRecipe(recipe, { newImages = [], removedImages = [], base = null } = {}) {
  await db.tx(['recipes', 'images', 'outbox', 'conflicts'], async (s) => {
    const current = await s.recipes.get(recipe.id);
    // Sync changed the recipe while it was being edited: keep that version.
    if (current && base && current.updated !== base) await addConflict(s, current, 'Replaced by your edit');
    for (const { path, blob } of newImages) {
      await s.images.put(blob, path);
      await enqueue(s, { type: 'image', id: recipe.id, path });
    }
    await s.recipes.put(recipe);
    await enqueue(s, { type: 'upsert', id: recipe.id });
    for (const path of removedImages) await enqueue(s, { type: 'trashImage', id: recipe.id, path });
  });
  await afterLocalChange();
}

/** Ids that must not be reused for a new recipe. */
export async function takenIds() {
  const [ids, paths] = await Promise.all([db.keys('recipes'), db.keys('files')]);
  return ids.concat(paths.filter((p) => p.startsWith('recipes/')).map((p) => p.slice(8, -5)));
}

export async function deleteRecipe(id) {
  await db.tx(['recipes', 'outbox'], async (s) => {
    const recipe = await s.recipes.get(id);
    if (!recipe) return;
    await s.recipes.delete(id);
    await enqueue(s, { type: 'trash', id, images: recipe.images });
  });
  await afterLocalChange();
}

/** Tags added on their own, with no recipe using them yet. Kept in tags.json on Drive. */
export async function extraTags() {
  return (await db.get('meta', 'extraTags'))?.names ?? [];
}

export async function saveExtraTags(names) {
  await db.tx(['meta', 'outbox'], async (s) => {
    await s.meta.put({ names, updated: nowIso() }, 'extraTags');
    await enqueue(s, { type: 'tags' });
  });
  await afterLocalChange();
}

/** Name of the main Drive folder. Folders remembered without a name date from before v29. */
export async function folderName() {
  const folders = await db.get('meta', 'folders');
  return folders ? folders.rootName ?? OLD_ROOT_NAME : ROOT_NAME;
}

/** The cookbook's name, or null if none is chosen yet. Kept in cookbook.json on Drive. */
export async function bookName() {
  const saved = await db.get('meta', 'bookName');
  if (saved) return saved.name;
  return (await folderName()) === OLD_ROOT_NAME ? OLD_ROOT_NAME : null; // the first owner's title
}

export async function saveBookName(name) {
  await db.tx(['meta', 'outbox'], async (s) => {
    await s.meta.put({ name, updated: nowIso() }, 'bookName');
    await enqueue(s, { type: 'book' });
  });
  status.needsName = false;
  await afterLocalChange();
}

/** The chosen theme colour. Kept in settings.json on Drive. */
export async function theme() {
  return (await db.get('meta', 'theme'))?.name ?? THEMES[0];
}

export async function saveTheme(name) {
  await db.tx(['meta', 'outbox'], async (s) => {
    await s.meta.put({ name, updated: nowIso() }, 'theme');
    await enqueue(s, { type: 'settings' });
  });
  await afterLocalChange();
}

/** Bytes used on Drive as of the last sync: {recipes, photos}, or null if not known yet. */
export async function driveSize() {
  return db.tx(['files'], async (s) => {
    const [paths, files] = [await s.files.keys(), await s.files.all()]; // both in key order
    if (!files.some((f) => f.size >= 0)) return null;
    const sum = (folder) => files.reduce((n, f, i) => n + (paths[i].startsWith(folder) ? f.size || 0 : 0), 0);
    return { recipes: sum('recipes/'), photos: sum('images/') };
  });
}

/** Save recipes whose tags changed (from renameTag / deleteTag). */
export async function saveTagChanges(changed, onProgress) {
  const updated = nowIso();
  for (const [i, { id, tags }] of changed.entries()) {
    await db.tx(['recipes', 'outbox'], async (s) => {
      const current = await s.recipes.get(id);
      if (!current) return;
      await s.recipes.put({ ...current, tags, updated });
      await enqueue(s, { type: 'upsert', id });
    });
    onProgress?.(i + 1, changed.length);
  }
  await afterLocalChange();
}

/** First-run import from the original-import/recipes folder. Skips ids already here. */
export async function importRecipes(recipes, images, onProgress) {
  let added = 0;
  for (const [i, recipe] of recipes.entries()) {
    await db.tx(['recipes', 'images', 'outbox'], async (s) => {
      if (await s.recipes.get(recipe.id)) return;
      for (const path of recipe.images) {
        const blob = images.get(path);
        if (!blob) continue;
        await s.images.put(blob, path);
        await enqueue(s, { type: 'image', id: recipe.id, path });
      }
      await s.recipes.put(recipe);
      await enqueue(s, { type: 'upsert', id: recipe.id });
      added++;
    });
    onProgress?.(i + 1, recipes.length);
  }
  await afterLocalChange();
  return added;
}

// ---------- Recovering old versions ----------

async function purgeConflicts() {
  const limit = Date.now() - KEEP_CONFLICTS_MS;
  for (const c of await db.all('conflicts')) {
    if (new Date(c.savedAt).getTime() < limit) await db.del('conflicts', c.key);
  }
}

export async function listConflicts() {
  await purgeConflicts();
  return (await db.all('conflicts')).reverse();
}

export async function restoreConflict(key) {
  await db.tx(['recipes', 'images', 'outbox', 'conflicts', 'files'], async (s) => {
    const entry = await s.conflicts.get(key);
    if (!entry) return;
    const { id } = entry.recipe;
    const current = await s.recipes.get(id);
    if (current) await addConflict(s, current, 'Replaced by a restore');
    const recipe = { ...entry.recipe, updated: nowIso() };
    // Photos may have been trashed since: upload any that Drive no longer has.
    for (const path of recipe.images) {
      if (!(await s.files.get(path)) && (await s.images.get(path))) {
        await enqueue(s, { type: 'image', id, path });
      }
    }
    await s.recipes.put(recipe);
    await enqueue(s, { type: 'upsert', id });
    for (const path of current?.images ?? []) {
      if (!recipe.images.includes(path)) await enqueue(s, { type: 'trashImage', id, path });
    }
    await s.conflicts.delete(key);
  });
  await afterLocalChange();
}

// ---------- Recipes deleted on another device ----------

export async function removeMissing(ids) {
  await db.tx(['recipes', 'files'], async (s) => {
    for (const id of ids) {
      await s.recipes.delete(id);
      await s.files.delete(`recipes/${id}.json`);
    }
  });
  status.missing = status.missing.filter((r) => !ids.includes(r.id));
  await afterLocalChange();
}

export async function keepMissing(ids) {
  await db.tx(['recipes', 'images', 'outbox', 'files'], async (s) => {
    for (const id of ids) {
      const recipe = await s.recipes.get(id);
      if (!recipe) continue;
      await s.files.delete(`recipes/${id}.json`);
      for (const path of recipe.images) {
        await s.files.delete(path); // it was probably trashed with the recipe
        if (await s.images.get(path)) await enqueue(s, { type: 'image', id, path });
      }
      await enqueue(s, { type: 'upsert', id });
    }
  });
  status.missing = status.missing.filter((r) => !ids.includes(r.id));
  await afterLocalChange();
}

// ---------- Google sign-in (Google Identity Services, token model) ----------

let tokenClient = null;
let token = null; // {value, expires}

function loadGoogle() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.onload = resolve;
    script.onerror = () => { script.remove(); reject(new Error('Could not load Google sign-in')); };
    document.head.append(script);
  });
}

async function prepareSignIn() {
  if (tokenClient || !status.configured || !navigator.onLine) return;
  await loadGoogle();
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: window.CONFIG.clientId,
    scope: SCOPE,
    callback: async (response) => {
      if (response.error) {
        status.error = `Sign-in failed: ${response.error}`;
        return emit();
      }
      if (!window.google.accounts.oauth2.hasGrantedAllScopes(response, SCOPE)) {
        status.error = 'Sign-in needs permission to use Google Drive. Please tick the box.';
        return emit();
      }
      token = { value: response.access_token, expires: Date.now() + (response.expires_in - 60) * 1000 };
      await db.put('meta', token, 'token');
      status.signedIn = true;
      status.error = null;
      emit();
      sync();
    },
    error_callback: (error) => {
      status.error = `Sign-in was not completed (${error.type})`;
      emit();
    },
  });
}

/** Call directly from a tap or click, or the browser blocks the popup. */
export function signIn() {
  if (tokenClient) return tokenClient.requestAccessToken({ prompt: '' });
  prepareSignIn()
    .then(() => { status.error = 'Google sign-in is ready: tap Sign in again.'; })
    .catch((e) => { status.error = e.message; })
    .finally(() => emit());
}

async function expireToken() {
  token = null;
  status.signedIn = false;
  await db.del('meta', 'token');
}

// ---------- Drive REST ----------

async function drive(url, options = {}) {
  if (!token || token.expires < Date.now()) {
    await expireToken();
    throw Object.assign(new Error('Sign in to sync'), { auth: true });
  }
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${token.value}`, ...options.headers },
  });
  if (response.status === 401) {
    await expireToken();
    throw Object.assign(new Error('Sign in to sync'), { auth: true });
  }
  if (!response.ok) {
    const detail = await response.json().then((j) => j.error?.message, () => '');
    throw Object.assign(new Error(`Drive error ${response.status} ${detail ?? ''}`.trim()), {
      status: response.status,
    });
  }
  return response;
}

const quote = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

async function search(q) {
  const files = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q, pageSize: '1000', spaces: 'drive',
      fields: 'nextPageToken,files(id,name,modifiedTime,size)',
      ...(pageToken && { pageToken }),
    });
    const page = await (await drive(`${API}?${params}`)).json();
    files.push(...page.files);
    pageToken = page.nextPageToken;
  } while (pageToken);
  return files;
}

/** name -> file for one folder. Of two files with one name, the newest wins. */
async function listFolder(folderId) {
  const files = await search(`${quote(folderId)} in parents and trashed = false`);
  files.sort((a, b) => a.modifiedTime.localeCompare(b.modifiedTime));
  return new Map(files.map((f) => [f.name, f]));
}

async function findOrCreateFolder(name, parent) {
  const q = `name = ${quote(name)} and mimeType = '${FOLDER}' and trashed = false` +
    ` and ${quote(parent)} in parents`;
  const found = (await search(q)).find((f) => f.name === name);
  return found ? found.id : createFolder(name, parent);
}

async function createFolder(name, parent) {
  const response = await drive(`${API}?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, ...(parent && { parents: [parent] }) }),
  });
  return (await response.json()).id;
}

/** Does this main folder have any recipe files in it? */
async function holdsRecipes(root) {
  const inside = await search(`${quote(root)} in parents and mimeType = '${FOLDER}' and trashed = false`);
  for (const folder of inside.filter((f) => f.name === 'recipes')) {
    if ([...(await listFolder(folder.id)).keys()].some((name) => name.endsWith('.json'))) return true;
  }
  return false;
}

/**
 * Find the main folder, or create "Recipes" if there is none. If both names exist, an
 * empty "Recipes" must never hide the recipes in the old folder, so the first one that
 * holds recipes wins. A failed search throws, so it can't lead to a new, empty folder.
 */
async function findRoot() {
  const names = [ROOT_NAME, OLD_ROOT_NAME].map((name) => `name = ${quote(name)}`).join(' or ');
  const found = rootCandidates(await search(`(${names}) and mimeType = '${FOLDER}' and trashed = false`));
  if (found.length > 1) {
    for (const folder of found) if (await holdsRecipes(folder.id)) return folder;
  }
  return found[0] ?? { id: await createFolder(ROOT_NAME), name: ROOT_NAME };
}

async function folderExists(id) {
  try {
    const file = await (await drive(`${API}/${id}?fields=trashed`)).json();
    return !file.trashed;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

async function ensureFolders() {
  const saved = await db.get('meta', 'folders');
  if (saved) {
    const ok = await Promise.all([saved.root, saved.recipes, saved.images].map(folderExists));
    if (ok.every(Boolean)) return saved;
    await db.tx(['files', 'meta'], async (s) => { // stale ids: start the map again
      await s.files.clear();
      await s.meta.delete('folders');
    });
  }
  const { id: root, name: rootName } = await findRoot();
  const folders = {
    root,
    rootName,
    recipes: await findOrCreateFolder('recipes', root),
    images: await findOrCreateFolder('images', root),
  };
  await db.put('meta', folders, 'folders');
  return folders;
}

function multipart(metadata, blob) {
  const boundary = `recipes-${crypto.randomUUID()}`;
  return {
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
      `--${boundary}\r\nContent-Type: ${blob.type}\r\n\r\n`,
      blob,
      `\r\n--${boundary}--`,
    ]),
  };
}

const fileName = (path) => path.slice(path.indexOf('/') + 1);

/** Drive id for a path such as "recipes/x.json", from the map or by name. */
// recipes/x.json and images/x.jpg live in their folders; tags.json, cookbook.json and settings.json live in the main folder.
const parentOf = (path, folders) => folders[path.split('/')[0]] ?? folders.root;

async function findFile(path, folders) {
  const known = await db.get('files', path);
  if (known) return known.driveId;
  const parent = parentOf(path, folders);
  const found = await search(`name = ${quote(fileName(path))} and ${quote(parent)} in parents and trashed = false`);
  return found.find((f) => f.name === fileName(path))?.id ?? null; // Drive's search is loose
}

async function upload(path, blob, folders) {
  let id = await findFile(path, folders); // avoids duplicates when retrying
  const fields = 'uploadType=multipart&fields=id,modifiedTime,size';
  const create = () => drive(`${UPLOAD}?${fields}`, {
    method: 'POST',
    ...multipart({ name: fileName(path), parents: [parentOf(path, folders)] }, blob),
  });
  let response;
  try {
    response = id
      ? await drive(`${UPLOAD}/${id}?${fields}`, { method: 'PATCH', ...multipart({}, blob) })
      : await create();
  } catch (error) {
    if (!(id && error.status === 404)) throw error;
    response = await create();
  }
  const file = await response.json();
  await db.put('files', { driveId: file.id, modifiedTime: file.modifiedTime, size: Number(file.size) }, path);
}

async function trash(path, folders) {
  const id = await findFile(path, folders);
  if (id) {
    try {
      await drive(`${API}/${id}`, {
        method: 'PATCH', // Trash, never a permanent delete
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      });
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  await db.del('files', path);
}

// ---------- Pull ----------

/** Run `work` over `items`, a few at a time. */
async function pool(items, work, size = 5) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

async function download(driveId) {
  return drive(`${API}/${driveId}?alt=media`);
}

/** Apply one downloaded recipe, deciding and writing in a single transaction. */
async function merge(remote, file) {
  const path = `recipes/${remote.id}.json`;
  await db.tx(['recipes', 'outbox', 'conflicts', 'files'], async (s) => {
    const local = await s.recipes.get(remote.id);
    const queue = await s.outbox.all();
    const mine = queue.filter((e) => e.id === remote.id);
    const action = decideMerge({
      local,
      remote,
      pendingUpsert: mine.some((e) => e.type === 'upsert'),
      pendingTrash: mine.some((e) => e.type === 'trash'),
      synced: Boolean(await s.files.get(path)),
    });
    if (action === 'skip') return;

    if (action === 'rename-local') {
      const id = uniqueId(local.title, (await s.recipes.keys()).concat(remote.id));
      await s.recipes.put({ ...local, id });
      for (const entry of mine) await s.outbox.put({ ...entry, id });
    }
    if (action === 'remote-wins') {
      await addConflict(s, local, 'This device’s version: the other was newer');
      for (const e of mine) if (e.type === 'upsert') await s.outbox.delete(e.seq);
    }
    if (action === 'local-wins') await addConflict(s, remote, 'Other device’s version: yours was newer');
    if (action === 'same') for (const e of mine) if (e.type === 'upsert') await s.outbox.delete(e.seq);
    if (['take-remote', 'remote-wins', 'rename-local'].includes(action)) await s.recipes.put(remote);
    await s.files.put({ driveId: file.id, modifiedTime: file.modifiedTime }, path);
  });
}

const isRecipe = (r) => r && typeof r.id === 'string' && typeof r.title === 'string' &&
  Array.isArray(r.tags) && Array.isArray(r.images) && typeof r.body_markdown === 'string';

async function pull(folders) {
  const [remoteRecipes, remoteImages] = await Promise.all([
    listFolder(folders.recipes), listFolder(folders.images),
  ]);

  // Which recipe files changed since we last saw them?
  const localIds = new Set(await db.keys('recipes'));
  const changed = [];
  for (const [name, file] of remoteRecipes) {
    if (!name.endsWith('.json')) continue;
    const seen = await db.get('files', `recipes/${name}`);
    if (seen?.modifiedTime === file.modifiedTime && localIds.has(name.slice(0, -5))) continue;
    changed.push([name, file]);
  }

  let count = 0;
  await pool(changed, async ([name, file]) => {
    const remote = await (await download(file.id)).json().catch(() => null);
    if (isRecipe(remote) && `${remote.id}.json` === name) await merge(remote, file);
    else console.warn(`Ignoring ${name}: not a recipe file`);
    status.notice = `Downloading recipes ${++count} of ${changed.length}`;
    emit(count % 25 === 0);
  });

  // The list of extra tags (tags.json). Unsent local changes win; they are uploaded next.
  let tagsChanged = false;
  const mainFiles = await listFolder(folders.root);
  const tagFile = mainFiles.get('tags.json');
  if (tagFile) {
    const seen = await db.get('files', 'tags.json');
    const pending = (await db.all('outbox')).some((e) => e.type === 'tags');
    if (!pending && seen?.modifiedTime !== tagFile.modifiedTime) {
      const remote = await (await download(tagFile.id)).json().catch(() => null);
      if (Array.isArray(remote?.tags) && remote.tags.every((t) => typeof t === 'string')) {
        await db.tx(['meta', 'files'], async (s) => {
          await s.meta.put({ names: remote.tags, updated: nowIso() }, 'extraTags');
          await s.files.put({ driveId: tagFile.id, modifiedTime: tagFile.modifiedTime }, 'tags.json');
        });
        tagsChanged = true;
      }
    }
  }

  const nameChanged = await pullBookName(mainFiles.get(BOOK_FILE), folders);
  const themeChanged = await pullSettings(mainFiles.get(SETTINGS_FILE));

  // Keep the image map in step with Drive.
  await db.tx(['files'], async (s) => {
    for (const path of await s.files.keys()) {
      if (path.startsWith('images/') && !remoteImages.has(fileName(path))) await s.files.delete(path);
    }
    for (const [name, file] of remoteImages) {
      await s.files.put({ driveId: file.id, modifiedTime: file.modifiedTime, size: Number(file.size) }, `images/${name}`);
    }
    for (const [name, file] of remoteRecipes) { // only the size: merge() keeps the rest
      const known = await s.files.get(`recipes/${name}`);
      if (known && known.size !== Number(file.size)) await s.files.put({ ...known, size: Number(file.size) }, `recipes/${name}`);
    }
  });

  // Recipes that are here but gone from Drive: ask before removing.
  const queue = await db.all('outbox');
  const queued = new Set(queue.filter((e) => e.type === 'upsert' || e.type === 'trash').map((e) => e.id));
  const local = await db.all('recipes');
  status.missing = local
    .filter((r) => !remoteRecipes.has(`${r.id}.json`) && !queued.has(r.id))
    .map((r) => ({ id: r.id, title: r.title }));
  status.remoteEmpty = remoteRecipes.size === 0;
  status.notice = null;
  emit(changed.length > 0 || tagsChanged || nameChanged || themeChanged);
}

/** Take the cookbook's name from Drive. An unsent local change wins; it is uploaded next. */
async function pullBookName(file, folders) {
  if (file) {
    status.needsName = false;
    if ((await db.get('files', BOOK_FILE))?.modifiedTime === file.modifiedTime) return false;
    const remote = await (await download(file.id)).json().catch(() => null);
    const { name } = checkBookName(remote?.name);
    if (!name) return false; // unreadable: leave it, rather than guess
    return db.tx(['meta', 'files', 'outbox'], async (s) => {
      if ((await s.outbox.all()).some((e) => e.type === 'book')) return false;
      await s.meta.put({ name, updated: nowIso() }, 'bookName');
      await s.files.put({ driveId: file.id, modifiedTime: file.modifiedTime }, BOOK_FILE);
      return true;
    });
  }
  // Nothing on Drive yet. The first owner starts with the old folder's name; others are asked.
  return db.tx(['meta', 'files', 'outbox'], async (s) => {
    await s.files.delete(BOOK_FILE); // if it was removed from Drive, upload a new one
    const saved = await s.meta.get('bookName');
    if (!saved && (folders.rootName ?? OLD_ROOT_NAME) !== OLD_ROOT_NAME) {
      status.needsName = true;
      return false;
    }
    if (!saved) await s.meta.put({ name: OLD_ROOT_NAME, updated: nowIso() }, 'bookName');
    await enqueue(s, { type: 'book' });
    return !saved;
  });
}

/** Take the theme colour from Drive. An unsent local change wins; it is uploaded next. */
async function pullSettings(file) {
  if (file) {
    if ((await db.get('files', SETTINGS_FILE))?.modifiedTime === file.modifiedTime) return false;
    const remote = await (await download(file.id)).json().catch(() => null);
    if (!isTheme(remote?.theme)) return false; // unreadable: keep what is here
    return db.tx(['meta', 'files', 'outbox'], async (s) => {
      if ((await s.outbox.all()).some((e) => e.type === 'settings')) return false;
      await s.meta.put({ name: remote.theme, updated: nowIso() }, 'theme');
      await s.files.put({ driveId: file.id, modifiedTime: file.modifiedTime }, SETTINGS_FILE);
      return true;
    });
  }
  // Not on Drive: nothing to do, unless a colour was chosen here.
  return db.tx(['meta', 'files', 'outbox'], async (s) => {
    await s.files.delete(SETTINGS_FILE);
    if (await s.meta.get('theme')) await enqueue(s, { type: 'settings' });
    return false;
  });
}

/** Fetch every photo not yet on this device, so they work offline. */
async function fetchImages() {
  const have = new Set(await db.keys('images'));
  const wanted = [...new Set((await db.all('recipes')).flatMap((r) => r.images))].filter((p) => !have.has(p));
  let count = 0;
  await pool(wanted, async (path) => {
    const file = await db.get('files', path);
    if (!file) return;
    const blob = await (await download(file.driveId)).blob();
    const type = path.endsWith('.png') ? 'image/png' : 'image/jpeg';
    await db.put('images', new Blob([blob], { type }), path);
    status.notice = `Downloading photos ${++count} of ${wanted.length}`;
    emit(true);
  }, 3);
  status.notice = null;
}

/** Drop local photos that no recipe, saved version or queued upload needs. */
async function cleanImages() {
  await db.tx(['recipes', 'conflicts', 'outbox', 'images'], async (s) => {
    const used = new Set([
      ...(await s.recipes.all()).flatMap((r) => r.images),
      ...(await s.conflicts.all()).flatMap((c) => c.recipe.images),
      ...(await s.outbox.all()).map((e) => e.path),
    ]);
    for (const path of await s.images.keys()) if (!used.has(path)) await s.images.delete(path);
  });
}

// ---------- Push ----------

async function run(op, folders) {
  if (op.type === 'tags') {
    const names = (await db.get('meta', 'extraTags'))?.names ?? [];
    await upload('tags.json', new Blob([JSON.stringify({ tags: names }, null, 2)], { type: 'application/json' }), folders);
  } else if (op.type === 'book') {
    const saved = await db.get('meta', 'bookName');
    if (saved) await upload(BOOK_FILE, new Blob([JSON.stringify({ name: saved.name }, null, 2)], { type: 'application/json' }), folders);
  } else if (op.type === 'settings') {
    await upload(SETTINGS_FILE, new Blob([JSON.stringify({ theme: await theme() }, null, 2)], { type: 'application/json' }), folders);
  } else if (op.type === 'upsert') {
    const recipe = await db.get('recipes', op.id);
    if (!recipe) return;
    const blob = new Blob([JSON.stringify(recipe, null, 2)], { type: 'application/json' });
    await upload(`recipes/${op.id}.json`, blob, folders);
  } else if (op.type === 'image') {
    const blob = await db.get('images', op.path);
    if (blob) await upload(op.path, blob, folders);
  } else {
    const used = new Set((await db.all('recipes')).flatMap((r) => r.images));
    if (op.type === 'trash') await trash(`recipes/${op.id}.json`, folders);
    for (const path of op.type === 'trash' ? op.images : [op.path]) {
      if (!used.has(path)) await trash(path, folders);
    }
  }
}

/** Process the outbox in order. A failure stops the queue; it is retried. */
async function push(folders) {
  for (;;) {
    const [op] = await db.all('outbox');
    if (!op) break;
    await countPending();
    status.notice = `Uploading, ${status.pending} to go`;
    emit();
    await run(op, folders);
    await db.del('outbox', op.seq);
  }
  status.notice = null;
}

// ---------- Sync loop ----------

let running = null;
let again = false;
let timer = null;
let retryDelay = 0;

function scheduleSync(delay = 500) {
  clearTimeout(timer);
  timer = setTimeout(sync, delay);
}

async function syncOnce() {
  const folders = await ensureFolders();
  await pull(folders);
  await push(folders);
  await fetchImages();
  await cleanImages();
}

export function sync() {
  if (running) { again = true; return running; }
  if (!status.signedIn || !navigator.onLine) { emit(); return Promise.resolve(); }
  clearTimeout(timer);
  status.syncing = true;
  status.error = null;
  emit();
  // The lock stops two open tabs from uploading the same queue.
  const locked = navigator.locks
    ? navigator.locks.request('recipes-sync', syncOnce)
    : syncOnce();
  running = locked.then(async () => {
    retryDelay = 0;
    status.lastSync = nowIso();
    await db.put('meta', status.lastSync, 'lastSync');
  }).catch((error) => {
    console.warn(error);
    status.error = error.auth ? null : error.message; // the button says it
    if (!error.auth) { // back off: 2s, 4s, 8s ... up to 5 minutes
      retryDelay = Math.min(retryDelay ? retryDelay * 2 : 2000, 300000);
      scheduleSync(retryDelay);
    }
  }).finally(async () => {
    running = null;
    status.syncing = false;
    status.notice = null;
    await countPending();
    emit(true);
    if (again) { again = false; scheduleSync(); }
  });
  return running;
}

export async function start() {
  status.configured = Boolean(window.CONFIG?.clientId) && !window.CONFIG.clientId.startsWith('YOUR_');
  const saved = await db.get('meta', 'token');
  if (saved && saved.expires > Date.now()) {
    token = saved;
    status.signedIn = true;
  }
  status.lastSync = (await db.get('meta', 'lastSync')) ?? null;
  await countPending();
  await purgeConflicts();

  const wake = () => {
    prepareSignIn().catch(() => {});
    if (token && token.expires < Date.now()) { token = null; status.signedIn = false; }
    sync();
  };
  window.addEventListener('online', wake);
  window.addEventListener('offline', () => emit());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  wake();
}
