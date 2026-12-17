// One-off tool: save recipes from an amended folder into the app, as ordinary edits.
// The app then uploads them to Drive and replaces each Drive file in place.
// Only body_markdown and tags are ever taken from the folder.
import * as db from './db.js';
import * as sync from './sync.js';
import { nowIso, escapeHtml as esc } from './logic.js';

const $ = (id) => document.getElementById(id);
const lower = (s) => s.toLowerCase();
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sameTags = (a, b) => a.length === b.length && a.every((t) => b.includes(t));

let analysis = null; // what the chosen folder would change
let applying = false;

// ---------- 1. Sync state ----------

function drawSync() {
  const s = sync.status;
  let text;
  if (!s.configured) text = 'Google Drive is not set up on this page.';
  else if (!s.signedIn) text = 'Not signed in. Sign in so the app can finish syncing.';
  else if (s.syncing) text = s.notice ?? 'Syncing…';
  else if (s.pending) text = `${plural(s.pending, 'change')} waiting to upload…`;
  else if (s.error) text = `Sync problem: ${s.error}`;
  else if (!s.lastSync) text = 'Not synced yet…';
  else text = `Synced ${new Date(s.lastSync).toLocaleString()}. The app is up to date.`;
  $('sync').textContent = text;
  $('signin').hidden = !s.configured || s.signedIn;
  const ready = s.signedIn && !s.syncing && !s.pending && !s.error && Boolean(s.lastSync);
  $('folder').disabled = !ready || applying;
  $('folder').parentElement.style.opacity = $('folder').disabled ? '.5' : '1';
  if (applying) $('progress').textContent = s.pending ? `Uploading, ${s.pending} to go…` : $('progress').textContent;
  if (applying === 'uploading' && ready) {
    applying = false;
    $('progress').textContent = 'Done. Every change is on Drive. Tell Claude so the page can be removed.';
  }
}
sync.onStatus(drawSync);
$('signin').onclick = () => sync.signIn();

// ---------- 2. Read the folder ----------

async function readFolder(files) {
  const found = new Map();
  const problems = [];
  const list = [...files].filter((f) => /\.json$/i.test(f.name) && f.name !== 'index.json');
  const inRecipes = list.filter((f) => /(^|\/)recipes\/[^/]+\.json$/.test(f.webkitRelativePath));
  for (const file of inRecipes.length ? inRecipes : list) {
    try {
      const recipe = JSON.parse(await file.text());
      const stem = file.name.replace(/\.json$/i, '');
      if (typeof recipe.id !== 'string' || typeof recipe.body_markdown !== 'string' ||
          !Array.isArray(recipe.tags) || recipe.tags.some((t) => typeof t !== 'string')) {
        throw new Error('missing id, body_markdown or tags');
      }
      if (recipe.id !== stem) throw new Error(`id “${recipe.id}” does not match the file name`);
      found.set(recipe.id, recipe);
    } catch (error) {
      problems.push(`${file.name}: ${error.message}`);
    }
  }
  return { found, problems };
}

/** Compare the folder with the copies stored in the app. Nothing is saved here. */
async function analyse(files) {
  const { found, problems } = await readFolder(files);
  const stored = new Map((await db.all('recipes')).map((r) => [r.id, r]));
  const result = { changes: [], same: 0, notInApp: [], newer: [], ignored: 0, problems, tagAdds: new Map(), tagRemoves: new Map() };
  for (const [id, folder] of found) {
    const app = stored.get(id);
    if (!app) { result.notInApp.push(id); continue; }
    const added = folder.tags.filter((t) => !app.tags.some((x) => lower(x) === lower(t)));
    const removed = app.tags.filter((t) => !folder.tags.some((x) => lower(x) === lower(t)));
    const bodyChanged = folder.body_markdown !== app.body_markdown;
    if (['title', 'created'].some((k) => folder[k] !== app[k]) || !sameTags(folder.images ?? [], app.images)) result.ignored++;
    if (!bodyChanged && !added.length && !removed.length) { result.same++; continue; }
    const change = { id, title: app.title, bodyChanged, added, removed, newer: Boolean(folder.updated) && app.updated > folder.updated, folder, app };
    (change.newer ? result.newer : result.changes).push(change);
    for (const t of added) result.tagAdds.set(t, (result.tagAdds.get(t) ?? 0) + 1);
    for (const t of removed) result.tagRemoves.set(t, (result.tagRemoves.get(t) ?? 0) + 1);
  }
  result.missingInFolder = [...stored.keys()].filter((id) => !found.has(id)).length;
  return result;
}

// ---------- 3. Report and options ----------

const tagLine = (map) => [...map].map(([t, n]) => `“${esc(t)}” on ${plural(n, 'recipe')}`).join(', ');
const chosen = () => ({
  addTags: $('opt-add')?.checked ?? true,
  removeTags: $('opt-remove')?.checked ?? false,
  includeNewer: $('opt-newer')?.checked ?? false,
});

/** The recipe as it would be saved, or null when nothing would change. */
function planned(change, stored, options) {
  let tags = [...stored.tags];
  if (options.addTags) for (const t of change.added) tags.push(t);
  if (options.removeTags) tags = tags.filter((t) => !change.removed.includes(t));
  const body = change.folder.body_markdown;
  if (body === stored.body_markdown && sameTags(tags, stored.tags)) return null;
  return { ...stored, body_markdown: body, tags };
}

function drawReport() {
  const a = analysis;
  const options = chosen();
  const todo = a.changes.concat(options.includeNewer ? a.newer : []).filter((c) => planned(c, c.app, options));
  const lines = [
    `<p><strong>${plural(todo.length, 'recipe')}</strong> would be updated; ${plural(a.same, 'recipe')} already match.</p>`,
  ];
  if (a.notInApp.length) lines.push(`<p>${plural(a.notInApp.length, 'recipe')} in the folder ${a.notInApp.length === 1 ? 'is' : 'are'} not in the app and will be skipped: ${a.notInApp.map(esc).join(', ')}.</p>`);
  if (a.missingInFolder) lines.push(`<p>${plural(a.missingInFolder, 'recipe')} in the app ${a.missingInFolder === 1 ? 'is' : 'are'} not in the folder and will be left alone.</p>`);
  if (a.ignored) lines.push(`<p class="meta">${plural(a.ignored, 'recipe')} differ in title, created date or photos. Those fields are ignored.</p>`);
  if (a.problems.length) lines.push(`<p>Skipped, could not be read:</p><ul>${a.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>`);
  lines.push('<details><summary>Show the recipes</summary><ul>' + todo.map((c) =>
    `<li>${esc(c.title)}<span class="meta"> ${c.bodyChanged ? 'text' : ''}${c.added.length ? ` +${c.added.map(esc).join(', +')}` : ''}${c.removed.length ? ` −${c.removed.map(esc).join(', −')}` : ''}</span></li>`).join('') + '</ul></details>');
  $('summary').innerHTML = lines.join('');

  const opts = [];
  if (a.tagAdds.size) opts.push(`<label><input type="checkbox" id="opt-add" ${options.addTags ? 'checked' : ''}> Add tags that are in the folder but not in the app: ${tagLine(a.tagAdds)}</label>`);
  if (a.tagRemoves.size) opts.push(`<label><input type="checkbox" id="opt-remove" ${options.removeTags ? 'checked' : ''}> Also remove tags that are in the app but not in the folder: ${tagLine(a.tagRemoves)}. Tick this only if you removed them on purpose.</label>`);
  if (a.newer.length) opts.push(`<label><input type="checkbox" id="opt-newer" ${options.includeNewer ? 'checked' : ''}> Also replace the ${plural(a.newer.length, 'recipe')} edited in the app after your folder was downloaded: ${a.newer.slice(0, 8).map((c) => esc(c.title)).join(', ')}${a.newer.length > 8 ? '…' : ''}</label>`);
  $('options').innerHTML = opts.join('<br>');
  $('options').hidden = !opts.length;
  $('options').onchange = drawReport;
  $('apply').textContent = `Update ${plural(todo.length, 'recipe')}`;
  $('apply').disabled = !todo.length;
  $('report').hidden = false;
}

$('folder').onchange = async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  $('progress').textContent = 'Reading the folder…';
  analysis = await analyse(files);
  $('chosen').textContent = `Read ${plural(files.length, 'file')}.`;
  $('progress').textContent = '';
  drawReport();
};

// ---------- 4. Save ----------

$('apply').onclick = async () => {
  const options = chosen();
  const todo = analysis.changes.concat(options.includeNewer ? analysis.newer : []).filter((c) => planned(c, c.app, options));
  if (!confirm(`Update ${plural(todo.length, 'recipe')}? Each old version is kept for 7 days under Old versions in the app.`)) return;
  applying = true;
  $('apply').disabled = true;
  $('folder').disabled = true;
  let saved = 0;
  for (const [i, change] of todo.entries()) {
    $('progress').textContent = `Saving ${i + 1} of ${todo.length}…`;
    const stored = await db.get('recipes', change.id);
    const next = stored && planned(change, stored, options);
    if (!next) continue;
    // A base that differs from the stored `updated` makes the app keep the old copy under Old versions.
    await sync.saveRecipe({ ...next, updated: nowIso() }, { base: 'folder update' });
    saved++;
  }
  analysis = null;
  $('report').hidden = true;
  applying = 'uploading';
  $('progress').textContent = `Saved ${plural(saved, 'recipe')} in the app. Uploading to Drive…`;
  drawSync();
};

await sync.start();
drawSync();
