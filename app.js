// Screens and user interaction. Routes live in the URL hash:
//   #/  #/recipe/<id>  #/new  #/edit/<id>  #/tags  #/recover  #/help  #/assistant  #/stats  #/settings

import * as db from './db.js';
import * as sync from './sync.js';
import { assistantScreen, ICON } from './AI_assistant.js';
import {
  escapeHtml as esc, renderMarkdown, splitStructured, buildStructured, filterRecipes, tagCounts, addTag, renameTag,
  deleteTag, uniqueId, nowIso, parseTagFilter, addToFilter, removeLastFromFilter,
  filterUsesTag, checkBookName, DEFAULT_BOOK_NAME, readableSize, THEMES,
} from './logic.js';

const view = document.getElementById('view');
const statusBar = document.getElementById('status');
const banner = document.getElementById('banner');

// Kept only while the app is open, so the list always starts sorted A–Z.
const filter = { query: '', expression: '', sort: 'az', open: false };
let listScroll = 0;
let editor = null; // state of the open edit form
let shownRecipe = {}; // id and `updated` of the recipe page on screen
let busy = false;  // a bulk change or import is running

const date = (iso) => new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------- Photos ----------

const urls = new Map(); // path -> object URL

async function photoUrl(path) {
  if (!urls.has(path)) {
    const blob = await db.get('images', path);
    if (!blob) return null;
    urls.set(path, URL.createObjectURL(blob));
  }
  return urls.get(path);
}

async function fillPhotos(root) {
  for (const img of root.querySelectorAll('img[data-path]')) {
    const url = await photoUrl(img.dataset.path);
    if (url) img.src = url;
    else img.alt = 'Photo not downloaded yet';
  }
}

/** Resize to at most 1200px on the long side and save as JPEG. */
async function resizePhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, 1200 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff'; // JPEG has no transparency
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob) throw new Error('Could not convert photo');
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------- Full-size viewer ----------

const viewer = document.getElementById('viewer');
let shown = { paths: [], index: 0 };

async function showPhoto(index) {
  const n = shown.paths.length;
  shown.index = (index + n) % n;
  viewer.querySelector('img').src = (await photoUrl(shown.paths[shown.index])) ?? '';
  viewer.querySelector('.count').textContent = n > 1 ? `${shown.index + 1} / ${n}` : '';
  viewer.querySelectorAll('.prev, .next').forEach((b) => { b.hidden = n < 2; });
}

function openViewer(paths, index) {
  shown = { paths, index };
  showPhoto(index);
  viewer.showModal();
}

viewer.querySelector('.close').onclick = () => viewer.close();
viewer.querySelector('.prev').onclick = () => showPhoto(shown.index - 1);
viewer.querySelector('.next').onclick = () => showPhoto(shown.index + 1);
viewer.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') showPhoto(shown.index - 1);
  if (e.key === 'ArrowRight') showPhoto(shown.index + 1);
});
let touchX = null;
viewer.addEventListener('touchstart', (e) => { touchX = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
viewer.addEventListener('touchend', (e) => {
  if (touchX === null || shown.paths.length < 2) return;
  const dx = e.changedTouches[0].clientX - touchX;
  if (Math.abs(dx) > 50) showPhoto(shown.index + (dx < 0 ? 1 : -1));
}, { passive: true });

// ---------- Status bar and banners ----------

function renderStatus() {
  const s = sync.status;
  let text;
  if (!navigator.onLine) text = 'Offline';
  else if (s.syncing) text = s.notice ?? 'Syncing…';
  else if (!s.configured) text = 'Google Drive not set up (see README)';
  else if (s.error && s.signedIn) text = `Sync problem: ${s.error}`;
  else if (!s.signedIn) text = s.error ?? 'Not signed in';
  else text = s.lastSync
    ? `Synced ${new Date(s.lastSync).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}`
    : 'Not synced yet';
  if (s.pending && !s.syncing) text += ` · ${plural(s.pending, 'change')} waiting`;

  // Stays out of sight unless something is waiting or needs doing.
  statusBar.hidden = !(!navigator.onLine || s.pending || !s.configured || !s.signedIn || s.error || s.notice);
  statusBar.querySelector('span').textContent = text;
  const button = statusBar.querySelector('button');
  button.hidden = !s.configured || !navigator.onLine || s.syncing;
  button.textContent = s.signedIn ? 'Sync now' : 'Sign in to sync';
  button.onclick = () => (s.signedIn ? sync.sync() : sync.signIn());
}

let bannerShown = '';
function renderBanner() {
  const missing = sync.status.missing;
  const key = JSON.stringify(missing);
  if (key === bannerShown) return;
  bannerShown = key;
  banner.hidden = !missing.length;
  if (!missing.length) return;
  banner.innerHTML = `
    <p><strong>${plural(missing.length, 'recipe')} deleted from Drive on another device.</strong>
    Remove here too, or keep and upload again?</p>
    <ul>${missing.map((r) => `
      <li><span>${esc(r.title)}</span>
        <button data-remove="${esc(r.id)}">Remove</button>
        <button data-keep="${esc(r.id)}">Keep</button></li>`).join('')}
    </ul>
    ${missing.length > 1 ? '<button data-remove-all>Remove all</button> <button data-keep-all>Keep all</button>' : ''}`;
}

banner.onclick = async (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  const all = sync.status.missing.map((r) => r.id);
  if (button.dataset.remove) await sync.removeMissing([button.dataset.remove]);
  if (button.dataset.keep) await sync.keepMissing([button.dataset.keep]);
  if ('removeAll' in button.dataset && confirm(`Remove ${plural(all.length, 'recipe')} from this device?`)) {
    await sync.removeMissing(all);
  }
  if ('keepAll' in button.dataset) await sync.keepMissing(all);
};

// ---------- Menu ----------

const MENU = [
  ['', 'All recipes'], ['tags', 'Manage Tags'], ['settings', 'Settings'],
  ['help', 'Help'], ['stats', 'Your cookbook in numbers'],
];

/** The ☰ menu, on every page. The page you are on is marked; a recipe's own pages are not in it. */
function menu() {
  const [, screen = ''] = location.hash.split('/');
  return `<details class="menu">
        <summary class="button" aria-label="Menu">☰</summary>
        <nav>${MENU.map(([to, label]) => `<a href="#/${to}"${to === screen ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>
      </details>`;
}

// The menu closes when you choose something, tap elsewhere or press Escape.
const closeMenu = (except) => {
  const menu = view.querySelector('details.menu[open]');
  if (menu && !menu.contains(except)) menu.open = false;
};
document.addEventListener('click', (e) => closeMenu(e.target.closest?.('.menu a') ? null : e.target));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

// ---------- Cookbook name ----------

let bookTitle = DEFAULT_BOOK_NAME;

/** Show the name in the title, the browser tab and the iPhone's Home Screen suggestion. */
async function showBookName() {
  bookTitle = (await sync.bookName()) ?? DEFAULT_BOOK_NAME;
  document.title = bookTitle;
  document.querySelector('meta[name=apple-mobile-web-app-title]').content = bookTitle;
  const heading = view.querySelector('.brand');
  if (heading) heading.textContent = bookTitle;
  const setting = view.querySelector('#bookname');
  if (setting) setting.textContent = bookTitle;
}

const naming = document.getElementById('naming');
const nameInput = naming.querySelector('#naming-name');
let mustName = false; // a new person's first name can't be skipped

function openNaming(required) {
  mustName = required;
  naming.querySelector('#naming-title').textContent = required ? 'Name your cookbook' : 'Rename cookbook';
  naming.querySelector('#naming-later').hidden = !required;
  naming.querySelector('#naming-cancel').hidden = required;
  naming.querySelector('#naming-problem').textContent = '';
  nameInput.value = bookTitle;
  naming.showModal();
  nameInput.select();
}

naming.querySelector('#naming-cancel').onclick = () => naming.close();
naming.addEventListener('cancel', (e) => { if (mustName) e.preventDefault(); });
naming.addEventListener('keydown', (e) => { if (mustName && e.key === 'Escape') e.preventDefault(); });
naming.addEventListener('close', () => askForName()); // in case a browser closes it anyway
naming.querySelector('form').onsubmit = async (e) => {
  e.preventDefault();
  const problem = naming.querySelector('#naming-problem');
  const { name, error } = checkBookName(nameInput.value);
  problem.textContent = error ?? '';
  if (error) return nameInput.focus();
  try {
    if (mustName || name !== bookTitle) await sync.saveBookName(name);
    await showBookName();
    naming.close();
  } catch (err) {
    problem.textContent = `Could not save: ${err.message}`;
  }
};

/** Ask a new person for a name once Drive has been checked and has none. */
function askForName() {
  if (naming.open) {
    if (mustName && !sync.status.needsName) naming.close(); // named on another device meanwhile
  } else if (sync.status.needsName && current === '#/' && !busy && !document.querySelector('dialog[open]')) {
    openNaming(true);
  }
}

// ---------- List ----------

async function listScreen() {
  view.before(statusBar); // keep it safe while the screen is redrawn
  view.innerHTML = `
    <header class="masthead">
      <div>
        <h1 class="brand">${esc(bookTitle)}</h1>
        <svg class="brush" viewBox="0 0 260 14" preserveAspectRatio="none" aria-hidden="true">
          <path d="M2 9C30 5 62 4 98 3.500C140 2.500 196 1.500 250 2.500L258 4L247 5.500L256 7.500C214 8 170 8.500 128 10C88 11 50 11.500 18 13L6 12.500L13 11Z"/>
        </svg>
      </div>
      ${menu()}
    </header>
    <div class="addwrap"><a class="button primary add" href="#/new" aria-label="Add recipe">+</a><span class="addlabel" aria-hidden="true">Add recipe</span></div>
    <label class="search"><span class="sr">Search titles</span>
      <input type="search" id="search" placeholder="Search titles" value="${esc(filter.query)}" autocomplete="off"></label>
    <div class="tags" id="offers" role="group" aria-label="Matching tags"></div>
    <details class="filter" ${filter.open ? 'open' : ''}>
      <summary><span>Filter by tag<span id="selected"></span></span></summary>
      <label><span class="sr">Tag filter</span>
        <input type="text" id="expression" placeholder="(parve or dairy) and chocolate" value="${esc(filter.expression)}"
          autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
      <div class="operators" role="group" aria-label="Add to the tag filter">
        ${['and', 'or', 'not', '(', ')'].map((o) => `<button data-add="${o}">${o}</button>`).join('')}
        <button data-remove aria-label="Delete the last item">Undo</button>
      </div>
      <p class="problem" id="problem" role="status"></p>
      <div class="tags" id="tagpanel"></div>
      <button class="primary show" id="show" hidden></button>
    </details>
    <div class="row list-meta">
      <span id="count" role="status"></span>
      <button class="text" id="clear">Clear filters</button>
      <label class="sort">Sort
        <select id="sort">
          ${[['az', 'A–Z'], ['newest', 'Newest first'], ['oldest', 'Oldest first']].map(([value, label]) =>
            `<option value="${value}" ${filter.sort === value ? 'selected' : ''}>${label}</option>`).join('')}
        </select></label>
    </div>
    <div id="statusslot"></div>
    <div id="import"></div>
    <ul class="recipes" id="results"></ul>`;

  view.querySelector('#statusslot').replaceWith(statusBar); // under the count line
  const search = view.querySelector('#search');
  search.oninput = () => { filter.query = search.value; updateResults(); };
  const details = view.querySelector('details.filter');
  details.ontoggle = () => { filter.open = details.open; };
  const expression = view.querySelector('#expression');
  const setExpression = (text) => {
    filter.expression = expression.value = text;
    updateResults();
  };
  expression.oninput = () => setExpression(expression.value);
  view.querySelector('.operators').onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    setExpression(button.dataset.add
      ? addToFilter(filter.expression, button.dataset.add, tagNames)
      : removeLastFromFilter(filter.expression, tagNames));
  };
  view.querySelector('#offers').onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    filter.query = search.value = ''; // the typed text becomes a tag filter
    setExpression(addToFilter(filter.expression, button.dataset.tag, tagNames));
  };
  view.querySelector('#tagpanel').onclick = (e) => {
    const button = e.target.closest('button');
    if (button) setExpression(addToFilter(filter.expression, button.dataset.tag, tagNames));
  };
  // Close the tag panel so only the matching recipes are left on screen.
  const showResults = () => {
    filter.open = details.open = false;
    expression.blur(); // puts the phone keyboard away
    window.scrollTo(0, 0);
  };
  view.querySelector('#show').onclick = showResults;
  expression.onkeydown = (e) => {
    if (e.key === 'Enter' && !parseTagFilter(filter.expression, tagNames).error) showResults();
  };
  view.querySelector('#sort').onchange = (e) => { filter.sort = e.target.value; updateResults(); };
  view.querySelector('#clear').onclick = () => {
    filter.query = '';
    filter.expression = '';
    listScreen();
  };
  await refreshList();
}

let recipes = [];
let tagNames = [];

/** Redraw everything on the list that depends on the data, keeping the search box. */
async function refreshList() {
  recipes = await db.all('recipes');
  const tags = tagCounts(recipes, await sync.extraTags());
  tagNames = tags.map((t) => t.name);
  const panel = view.querySelector('#tagpanel');
  if (!panel) return;
  panel.innerHTML = tags.map((t) => `
    <button class="chip" data-tag="${esc(t.name)}">${esc(t.name)} <small>${t.count}</small></button>`).join('');
  updateResults();
  renderImport();
}

function updateResults() {
  const { match = null, error } = parseTagFilter(filter.expression, tagNames);
  const found = filterRecipes(recipes, { query: filter.query, match, sort: filter.sort });
  drawOffers();
  view.querySelectorAll('#tagpanel .chip').forEach((chip) => {
    chip.setAttribute('aria-current', filterUsesTag(filter.expression, chip.dataset.tag, tagNames));
  });
  view.querySelector('#results').innerHTML = found.map((r) => `
    <li><a href="#/recipe/${encodeURIComponent(r.id)}">
      <span class="title">${esc(r.title)}</span>
      <span class="meta">${r.tags.map(esc).join(' · ')}</span></a></li>`).join('');
  view.querySelector('#count').textContent = found.length === recipes.length
    ? plural(recipes.length, 'recipe')
    : `${found.length} of ${plural(recipes.length, 'recipe')}`;
  view.querySelector('#problem').textContent = error ? `Tag filter not applied yet. ${error}` : '';
  view.querySelector('#selected').textContent = error ? ' (not applied)' : match ? `: ${filter.expression}` : '';
  const show = view.querySelector('#show');
  show.hidden = !match && !error;
  show.disabled = !!error;
  show.textContent = error ? 'Finish the filter to show recipes' : `Show ${plural(found.length, 'recipe')}`;
  view.querySelector('#clear').hidden = !filter.query && !filter.expression;
}

/** Tags with a word starting with what is being typed in the search box. */
function drawOffers() {
  const q = filter.query.trim().toLowerCase();
  const startsAWord = (tag) => tag.toLowerCase().split(' ').some((_, i, words) => words.slice(i).join(' ').startsWith(q));
  const offers = q.length < 2 ? [] : tagNames
    .filter((t) => startsAWord(t) && !filterUsesTag(filter.expression, t, tagNames)).slice(0, 5);
  view.querySelector('#offers').innerHTML = offers.map((t) => `
    <button class="chip" data-tag="${esc(t)}">Filter by tag: <b>${esc(t)}</b></button>`).join('');
}

// ---------- First-run import ----------

function renderImport() {
  const box = view.querySelector('#import');
  if (!box || busy) return;
  const s = sync.status;
  // Only redraw when the message changes, so an open folder picker is not lost.
  const kind = recipes.length ? 'none'
    : !s.signedIn ? (s.configured ? 'welcome' : 'setup')
    : s.remoteEmpty && !s.syncing ? 'import' : 'loading';
  if (box.dataset.kind === kind || (box.dataset.kind === 'import' && kind === 'loading')) return;
  box.dataset.kind = kind;
  if (kind === 'none') { box.innerHTML = ''; return; }
  if (kind === 'welcome' || kind === 'setup') {
    box.innerHTML = `<div class="card"><h2>Welcome</h2>
      <p>${s.configured
    ? 'Sign in with Google to load your recipes from Drive.'
    : 'Copy config.example.js to config.js and add your Google client ID (see README).'}</p>
      ${s.configured ? '<button class="primary" id="signin">Sign in with Google</button>' : ''}</div>`;
    const button = box.querySelector('#signin');
    if (button) button.onclick = () => sync.signIn();
  } else if (kind === 'import') {
    box.innerHTML = `<div class="card"><h2>Import your recipes</h2>
      <p>Your Drive folder is empty. Choose the <code>original-import/recipes</code> folder on your computer.
      (Do this on a laptop: iPhone cannot pick folders.)</p>
      <label class="button primary">Choose folder<input type="file" webkitdirectory multiple class="sr"></label>
      <p role="status" id="progress"></p></div>`;
    box.querySelector('input').onchange = (e) => runImport([...e.target.files]);
  } else {
    box.innerHTML = '<p>Loading your recipes…</p>';
  }
}

async function runImport(files) {
  const progress = view.querySelector('#progress');
  busy = true;
  try {
    const found = [];
    const images = new Map();
    for (const file of files) {
      const parts = (file.webkitRelativePath || file.name).split('/');
      const folder = parts.at(-2);
      const name = parts.at(-1);
      if (folder === 'recipes' && name.endsWith('.json') && name !== 'index.json') {
        found.push(JSON.parse(await file.text()));
      } else if (folder === 'images' && /\.(jpe?g|png)$/i.test(name)) {
        const type = /png$/i.test(name) ? 'image/png' : 'image/jpeg';
        images.set(`images/${name}`, new Blob([await file.arrayBuffer()], { type }));
      }
    }
    if (!found.length) throw new Error('No recipe files found. Choose the original-import/recipes folder.');
    const bad = found.find((r) => !r.id || !r.title || !Array.isArray(r.tags) || !Array.isArray(r.images));
    if (bad) throw new Error('A file in that folder is not a recipe.');
    const lost = found.flatMap((r) => r.images).filter((p) => !images.has(p));
    if (lost.length && !confirm(`${plural(lost.length, 'photo')} missing from the folder. Import anyway?`)) return;
    const added = await sync.importRecipes(found, images, (i, n) => { progress.textContent = `Importing ${i} of ${n}…`; });
    alert(`Imported ${plural(added, 'recipe')} and ${plural(images.size, 'photo')}. Uploading to Drive now; keep the app open until the status says Synced.`);
  } catch (error) {
    alert(error.message);
  } finally {
    busy = false;
    refreshList();
  }
}

// ---------- Recipe ----------

async function recipeScreen(id) {
  const recipe = await db.get('recipes', id);
  if (!recipe) return notFound();
  // Photos placed in the text show there; the gallery holds only the others.
  const extras = recipe.images.filter((p) => !recipe.body_markdown.includes(`(${p})`));
  view.innerHTML = `
    <header class="bar">
      <a class="button primary" href="#/">Back</a>
      <span class="grow"></span>
      <a class="button text" href="#/edit/${encodeURIComponent(id)}">Edit</a>
      <button class="text" id="delete">Delete</button>
      ${menu()}
    </header>
    <article>
      <h1>${esc(recipe.title)}</h1>
      <div class="tags" id="rtags"></div>
      <div id="tagadd" hidden>
        <label class="sr" for="newtag">New tag</label>
        <input id="newtag" autocomplete="off" autocapitalize="off" placeholder="Type a tag" enterkeyhint="done">
        <div class="tags" id="suggestions" aria-label="Matching tags"></div>
      </div>
      <p class="meta" id="updated"></p>
      <div class="body">${renderMarkdown(recipe.body_markdown)}</div>
      ${extras.length ? `<h2>Photos</h2><div class="gallery">${extras.map((p) => {
        const i = recipe.images.indexOf(p);
        return `<button data-photo="${i}" aria-label="View photo ${i + 1} full size"><img data-path="${esc(p)}" alt=""></button>`;
      }).join('')}</div>` : ''}
    </article>`;

  const allRecipes = await db.all('recipes');
  let allTags = tagCounts(allRecipes, await sync.extraTags()).map((t) => t.name);
  let shownTags = recipe.tags;
  const adder = view.querySelector('#tagadd');
  const input = view.querySelector('#newtag');
  const suggestions = view.querySelector('#suggestions');
  const drawTags = (updated) => {
    view.querySelector('#rtags').innerHTML = shownTags.map((t) =>
      `<button class="chip" data-tag="${esc(t)}" title="Filter by this tag">${esc(t)}</button>`).join('') +
      `<button class="chip new" id="addtag" aria-expanded="${!adder.hidden}">${adder.hidden ? '+ Tag' : 'Done'}</button>`;
    view.querySelector('#updated').textContent = `Updated ${date(updated)}`;
    shownRecipe.updated = updated;
  };
  const drawChoices = () => { suggestions.innerHTML = tagChoices(input.value, allTags, shownTags); };
  const addToRecipe = async (text) => {
    const stored = await db.get('recipes', id);
    if (!stored) return;
    const tags = text.split(',').reduce((list, name) => addTag(list, name, allTags), stored.tags);
    input.value = '';
    if (tags.length !== stored.tags.length) {
      shownTags = tags;
      const updated = nowIso();
      drawTags(updated); // before saving, so the sync redraw sees nothing new
      allTags = [...new Set([...allTags, ...tags])];
      await sync.saveRecipe({ ...stored, tags, updated }, { base: stored.updated });
    }
    drawChoices();
  };
  input.oninput = drawChoices;
  input.onkeydown = (e) => { if (e.key === 'Enter') addToRecipe(input.value); };
  suggestions.onclick = (e) => {
    const button = e.target.closest('button');
    if (button) addToRecipe(button.dataset.tag);
  };
  shownRecipe = { id, updated: recipe.updated };
  drawTags(recipe.updated);

  view.querySelector('#rtags').onclick = async (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    if (button.id === 'addtag') {
      adder.hidden = !adder.hidden;
      input.value = '';
      drawChoices();
      drawTags(shownRecipe.updated);
      if (!adder.hidden) input.focus();
      return;
    }
    const names = tagCounts(await db.all('recipes'), await sync.extraTags()).map((t) => t.name);
    const tag = names.find((n) => n.toLowerCase() === button.dataset.tag.toLowerCase()) ?? button.dataset.tag;
    // Narrow the filter to this tag, unless it is already exactly that.
    if (filter.expression !== tag) filter.expression = addToFilter(filter.expression, tag, names);
    filter.open = false;
    listScroll = 0;
    location.hash = '#/';
  };
  view.querySelector('#delete').onclick = async () => {
    if (!confirm(`Delete “${recipe.title}”? Its file and photos go to Google Drive Trash.`)) return;
    await sync.deleteRecipe(id);
    location.hash = '#/';
  };
  view.querySelector('.body').onclick = (e) => {
    const index = recipe.images.indexOf(e.target.dataset?.path);
    if (index >= 0) openViewer(recipe.images, index);
  };
  view.querySelector('.gallery')?.addEventListener('click', (e) => {
    const button = e.target.closest('button');
    if (button) openViewer(recipe.images, Number(button.dataset.photo));
  });
  await fillPhotos(view);
}

function notFound() {
  view.innerHTML = `
    <header class="bar"><a class="button primary" href="#/">Back</a>${menu()}</header>
    <p>Recipe not found.</p>`;
}

// ---------- Add / edit ----------

const snapshot = (e) => JSON.stringify([e.title, e.tags, e.body, e.fields, e.images, e.added.length]);
const isDirty = () => Boolean(editor) && (snapshot(editor) !== editor.original || Boolean(editor.tagText.trim()));

/** Buttons for the tags matching what was typed, plus one to create it as new. */
function tagChoices(text, allTags, chosen) {
  const name = text.trim();
  const q = name.toLowerCase();
  if (!q) return '';
  const same = (t) => t.toLowerCase() === q;
  const taken = new Set(chosen.map((t) => t.toLowerCase()));
  const button = (tag, label, extra = '') =>
    `<button type="button" class="chip ${extra}" data-tag="${esc(tag)}">${esc(label)}</button>`;
  let html = allTags.filter((t) => t.toLowerCase().includes(q) && !taken.has(t.toLowerCase()))
    .slice(0, 8).map((t) => button(t, `+ ${t}`)).join('');
  if (!allTags.some(same) && !taken.has(q)) html += button(name, `+ Add new tag “${name}”`, 'new');
  return html;
}

async function editScreen(id) {
  const recipe = id ? await db.get('recipes', id) : null;
  if (id && !recipe) return notFound();
  const allRecipes = await db.all('recipes');
  const allTags = tagCounts(allRecipes, await sync.extraTags()).map((t) => t.name);
  editor = {
    hash: location.hash,
    title: recipe?.title ?? '',
    tags: [...(recipe?.tags ?? [])],
    body: recipe?.body_markdown ?? '',
    // Four boxes for new recipes and ones already in the agreed structure; any other old
    // text keeps its single box so nothing gets rearranged.
    fields: recipe && recipe.body_markdown.trim() ? splitStructured(recipe.body_markdown) : { yields: '', ingredients: '', method: '', notes: '', source: '' },
    images: [...(recipe?.images ?? [])],
    added: [], // {blob, url}
    tagText: '',
  };
  editor.original = snapshot(editor);
  const state = editor;
  const back = recipe ? `#/recipe/${encodeURIComponent(id)}` : '#/';

  view.innerHTML = `
    <form novalidate>
      <header class="bar">
        <a class="button primary" href="${back}">Cancel</a>
        <span class="grow"></span>
        <button class="primary" type="submit">Save</button>
        ${menu()}
      </header>
      ${recipe ? '' : `<div class="aiwrap"><a class="button ai" href="#/assistant" aria-label="Use AI to create a new recipe">${ICON.wand} Use AI</a><span class="ailabel" aria-hidden="true">Use AI to create a new recipe</span></div>`}
      <label>Title <input id="title" required value="${esc(state.title)}"></label>
      <div class="field">
        <label for="tag">Tags</label>
        <div class="tags" id="chips"></div>
        <input id="tag" autocomplete="off" autocapitalize="off" placeholder="Type a tag, then press Enter" enterkeyhint="done">
        <div class="tags" id="suggestions" aria-label="Matching tags"></div>
        <details class="picker" id="picker">
          <summary>Choose from all tags</summary>
          <input type="search" id="pickq" placeholder="Search tags" autocomplete="off" aria-label="Search tags">
          <div id="picklist" role="group" aria-label="All tags"></div>
          <button type="button" class="primary" id="pickdone">Done</button>
        </details>
      </div>
      ${state.fields ? `
      <label>Yields <input id="f-yields" value="${esc(state.fields.yields)}" placeholder="e.g. Enough for 4 people (optional)" autocomplete="off"></label>
      <label>Ingredients <textarea id="f-ingredients" rows="8">${esc(state.fields.ingredients)}</textarea></label>
      <p class="meta">One ingredient per line. A line ending with a colon, like “For the dough:”, starts a new group. Bullets are added when you save.</p>
      <label>Method <textarea id="f-method" rows="8">${esc(state.fields.method)}</textarea></label>
      <p class="meta">One step per line. Numbers are added when you save. A colon at the end of a line starts a new group, and numbering starts again at 1.</p>
      <label>Notes <textarea id="f-notes" rows="4">${esc(state.fields.notes)}</textarea></label>
      <label>Source <textarea id="f-source" rows="2">${esc(state.fields.source)}</textarea></label>` : `
      <label>Text <textarea id="body" rows="16">${esc(state.body)}</textarea></label>
      <p class="meta">**bold**, *italic*, lines starting with “- ” or “1. ” make lists, “## ” makes a heading.</p>`}
      <div class="field">
        <span>Photos</span>
        <div class="gallery" id="photos"></div>
        <label class="button">Add photos<input type="file" id="files" accept="image/*" multiple class="sr"></label>
      </div>
    </form>`;

  const form = view.querySelector('form');
  const tagInput = view.querySelector('#tag');
  const title = view.querySelector('#title');
  title.oninput = () => { state.title = title.value; };
  const body = view.querySelector('#body');
  if (body) body.oninput = () => { state.body = body.value; };
  for (const key of ['yields', 'ingredients', 'method', 'notes', 'source']) {
    const box = view.querySelector(`#f-${key}`);
    if (box) box.oninput = () => { state.fields[key] = box.value; };
  }

  let pickQuery = '';
  const drawPicker = () => {
    const has = (list, name) => list.some((t) => t.toLowerCase() === name.toLowerCase());
    const everyTag = [...allTags, ...state.tags.filter((t) => !has(allTags, t))]
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    const q = pickQuery.trim().toLowerCase();
    let html = everyTag.filter((t) => t.toLowerCase().includes(q)).map((t) => `
      <label class="pick"><input type="checkbox" data-tag="${esc(t)}" ${has(state.tags, t) ? 'checked' : ''}> <span>${esc(t)}</span></label>`).join('');
    if (q && !has(everyTag, pickQuery.trim())) {
      html += `<button type="button" class="chip new" data-new="${esc(pickQuery.trim())}">+ Add new tag “${esc(pickQuery.trim())}”</button>`;
    }
    view.querySelector('#picklist').innerHTML = html || '<p class="meta">No tags match.</p>';
  };
  const drawChips = (keepPicker = false) => {
    view.querySelector('#chips').innerHTML = state.tags.map((t, i) => `
      <button type="button" class="chip" data-i="${i}" aria-label="Remove tag ${esc(t)}">${esc(t)} ×</button>`).join('');
    if (!keepPicker) drawPicker();
  };
  const drawSuggestions = () => {
    view.querySelector('#suggestions').innerHTML = tagChoices(state.tagText, allTags, state.tags);
  };
  const commitTag = (text) => {
    state.tags = addTag(state.tags, text, allTags);
    state.tagText = tagInput.value = '';
    drawChips();
    drawSuggestions();
  };
  tagInput.oninput = () => {
    state.tagText = tagInput.value;
    if (state.tagText.includes(',')) state.tagText.split(',').forEach(commitTag);
    else drawSuggestions();
  };
  tagInput.onkeydown = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    commitTag(tagInput.value);
  };
  view.querySelector('#chips').onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    state.tags = state.tags.filter((_, i) => i !== Number(button.dataset.i));
    drawChips();
    drawSuggestions();
  };
  const pickq = view.querySelector('#pickq');
  pickq.oninput = () => { pickQuery = pickq.value; drawPicker(); };
  pickq.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
  view.querySelector('#pickdone').onclick = () => { view.querySelector('#picker').open = false; };
  view.querySelector('#picklist').onchange = (e) => {
    const box = e.target.closest('input[type=checkbox]');
    if (!box) return;
    const name = box.dataset.tag;
    state.tags = box.checked
      ? addTag(state.tags, name, allTags)
      : state.tags.filter((t) => t.toLowerCase() !== name.toLowerCase());
    drawChips(true);
    drawSuggestions();
  };
  view.querySelector('#picklist').onclick = (e) => {
    const button = e.target.closest('button[data-new]');
    if (!button) return;
    state.tags = addTag(state.tags, button.dataset.new, allTags);
    pickQuery = pickq.value = '';
    drawChips();
    drawSuggestions();
  };
  view.querySelector('#suggestions').onclick = (e) => {
    const button = e.target.closest('button');
    if (button) commitTag(button.dataset.tag);
  };

  const photos = view.querySelector('#photos');
  const drawPhotos = async () => {
    photos.innerHTML = state.images.map((p) => `
      <figure><img data-path="${esc(p)}" alt="Recipe photo">
        <button type="button" data-old="${esc(p)}">Remove</button></figure>`).join('') +
      state.added.map((a, i) => `
      <figure><img src="${a.url}" alt="New photo">
        <button type="button" data-new="${i}">Remove</button></figure>`).join('');
    await fillPhotos(photos);
  };
  photos.onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const { old } = button.dataset;
    if (old !== undefined) state.images = state.images.filter((p) => p !== old);
    else state.added.splice(Number(button.dataset.new), 1);
    drawPhotos();
  };
  let adding = Promise.resolve();
  view.querySelector('#files').onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    adding = adding.then(async () => {
      for (const file of files) {
        try {
          const blob = await resizePhoto(file);
          state.added.push({ blob, url: URL.createObjectURL(blob) });
        } catch {
          alert(`Could not read ${file.name}. Try a JPEG or PNG.`);
        }
      }
      await drawPhotos();
    });
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!state.title.trim()) {
      alert('Please give the recipe a title.');
      return title.focus();
    }
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      await adding;
      commitTag(state.tagText);
      const newId = recipe?.id ?? uniqueId(state.title, await sync.takenIds());
      const stamp = nowIso();
      // New photos always get a new file name: photos on Drive never change.
      const newImages = state.added.map((a) => ({
        path: `images/${newId}-${crypto.randomUUID().slice(0, 8)}.jpg`, blob: a.blob,
      }));
      const removedImages = (recipe?.images ?? []).filter((p) => !state.images.includes(p));
      const withoutRemoved = (t) => {
        for (const path of removedImages) {
          t = t.split(`![image](${path})`).join('').replace(/\n{3,}/g, '\n\n').trim();
        }
        return t;
      };
      const text = state.fields
        ? buildStructured(Object.fromEntries(Object.entries(state.fields).map(([k, v]) => [k, withoutRemoved(v)])))
        : withoutRemoved(state.body);
      await sync.saveRecipe({
        id: newId,
        title: state.title.trim(),
        tags: state.tags,
        created: recipe?.created ?? stamp,
        updated: stamp,
        body_markdown: text,
        images: [...state.images, ...newImages.map((i) => i.path)],
      }, { newImages, removedImages, base: recipe?.updated ?? null });
      editor = null;
      location.replace(`#/recipe/${encodeURIComponent(newId)}`);
    } catch (error) {
      submit.disabled = false;
      alert(`Could not save: ${error.message}`);
    }
  };

  drawChips();
  await drawPhotos();
}

// ---------- Tags ----------

async function tagsScreen() {
  const all = await db.all('recipes');
  const extras = await sync.extraTags();
  const tags = tagCounts(all, extras);
  const inExtras = (name) => extras.some((e) => e.toLowerCase() === name.toLowerCase());
  const without = (name) => extras.filter((e) => e.toLowerCase() !== name.toLowerCase());
  view.innerHTML = `
    <header class="bar"><a class="button primary" href="#/">Back</a>${menu()}</header>
    <h1>Manage Tags</h1>
    <button class="primary" id="addtag" type="button">Add tag</button>
    <p role="status" id="progress"></p>
    <ul class="taglist">${tags.map((t) => `
      <li data-tag="${esc(t.name)}">
        <span><strong>${esc(t.name)}</strong> <span class="meta">${plural(t.count, 'recipe')}</span></span>
        <span class="actions"><button data-do="recipes">Recipes</button>
        <button data-do="rename">Rename</button>
        <button data-do="merge">Merge into…</button>
        <button data-do="delete" class="text">Delete</button></span>
      </li>`).join('')}</ul>
    <dialog id="pickrecipes"><form method="dialog">
      <h2 id="prtitle"></h2>
      <input type="search" id="prq" placeholder="Search recipes" aria-label="Search recipes" autocomplete="off">
      <div id="prlist" role="group" aria-label="Recipes"></div>
      <div class="row"><button value="cancel">Cancel</button><button value="ok" class="primary">Save</button></div>
    </form></dialog>
    <dialog id="merge"><form method="dialog">
      <label>Merge into <select></select></label>
      <div class="row"><button value="cancel">Cancel</button><button value="ok" class="primary">Merge</button></div>
    </form></dialog>`;

  // nextExtras: the new list of unused-tag names, or null when it doesn't change.
  const apply = async (changed, question, nextExtras = null) => {
    if (!changed.length && !nextExtras) return;
    const warning = changed.length > 20 ? `Warning: this is a large change (more than 20 recipes).\n\n` : '';
    const count = changed.length ? `\n${plural(changed.length, 'recipe')} will change.` : '';
    if (!confirm(`${warning}${question}${count}`)) return;
    busy = true;
    const progress = view.querySelector('#progress');
    view.querySelectorAll('.taglist button').forEach((b) => { b.disabled = true; });
    try {
      if (changed.length) {
        await sync.saveTagChanges(changed, (i, n) => { progress.textContent = `Updating ${n} recipes… (${i} of ${n})`; });
      }
      if (nextExtras) await sync.saveExtraTags(nextExtras);
    } finally {
      busy = false;
      if (location.hash === '#/tags') await tagsScreen();
    }
  };

  /** Tick-list of recipes for one tag. Saving adds the tag to ticked recipes and removes it from the others. */
  const chooseRecipes = async (tag) => {
    const fresh = await db.all('recipes');
    const has = (r) => r.tags.some((t) => t.toLowerCase() === tag.toLowerCase());
    const ticked = new Set(fresh.filter(has).map((r) => r.id));
    const sorted = [...fresh].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
    const dialog = view.querySelector('#pickrecipes');
    const search = dialog.querySelector('#prq');
    const list = dialog.querySelector('#prlist');
    dialog.querySelector('#prtitle').textContent = `Recipes with “${tag}”`;
    search.value = '';
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.innerHTML = sorted.filter((r) => r.title.toLowerCase().includes(q)).map((r) => `
        <label class="pick"><input type="checkbox" data-id="${esc(r.id)}" ${ticked.has(r.id) ? 'checked' : ''}>
        <span>${esc(r.title)}</span></label>`).join('') || '<p class="meta">No recipes match.</p>';
    };
    search.oninput = draw;
    search.onkeydown = (e) => { if (e.key === 'Enter') e.preventDefault(); };
    list.onchange = (e) => {
      const box = e.target.closest('input[type=checkbox]');
      if (box) box.checked ? ticked.add(box.dataset.id) : ticked.delete(box.dataset.id);
    };
    draw();
    dialog.returnValue = '';
    dialog.onclose = async () => {
      if (dialog.returnValue !== 'ok' || busy) return;
      const latest = await db.all('recipes');
      const changed = [];
      for (const r of latest) {
        if (ticked.has(r.id) && !has(r)) changed.push({ id: r.id, tags: [...r.tags, tag] });
        else if (!ticked.has(r.id) && has(r)) {
          changed.push({ id: r.id, tags: r.tags.filter((t) => t.toLowerCase() !== tag.toLowerCase()) });
        }
      }
      if (!changed.length) return;
      busy = true;
      const progress = view.querySelector('#progress');
      view.querySelectorAll('.taglist button, #addtag').forEach((b) => { b.disabled = true; });
      try {
        await sync.saveTagChanges(changed, (i, n) => { progress.textContent = `Updating ${n} recipes… (${i} of ${n})`; });
      } finally {
        busy = false;
        if (location.hash === '#/tags') await tagsScreen();
      }
    };
    dialog.showModal();
  };

  view.querySelector('#addtag').onclick = async () => {
    if (busy) return;
    const name = prompt('Name of the new tag:')?.trim();
    if (!name) return;
    const existing = tags.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (existing) return alert(`There is already a tag called “${existing.name}”.`);
    await sync.saveExtraTags([...extras, name]);
    if (location.hash === '#/tags') await tagsScreen();
    await chooseRecipes(name); // optional: tick the recipes it applies to, or Cancel
  };

  view.querySelector('.taglist').onclick = async (e) => {
    const button = e.target.closest('button');
    if (!button || busy) return;
    const { tag } = button.closest('li').dataset;
    const fresh = await db.all('recipes');
    if (button.dataset.do === 'recipes') {
      await chooseRecipes(tag);
    } else if (button.dataset.do === 'delete') {
      await apply(deleteTag(fresh, tag), `Delete the tag “${tag}”? The recipes are kept.`,
        inExtras(tag) ? without(tag) : null);
    } else if (button.dataset.do === 'rename') {
      const name = prompt(`Rename “${tag}” to:`, tag)?.trim();
      if (!name || name === tag) return;
      const existing = tags.find((t) => t.name.toLowerCase() === name.toLowerCase() && t.name !== tag);
      const renamed = inExtras(tag) ? (existing ? without(tag) : [...without(tag), name]) : null;
      await apply(renameTag(fresh, tag, name), existing
        ? `Merge “${tag}” into the existing tag “${existing.name}”?`
        : `Rename “${tag}” to “${name}”?`, renamed);
    } else {
      const dialog = view.querySelector('#merge');
      dialog.querySelector('select').innerHTML = tags.filter((t) => t.name !== tag)
        .map((t) => `<option>${esc(t.name)}</option>`).join('');
      dialog.returnValue = '';
      dialog.onclose = async () => {
        if (dialog.returnValue !== 'ok') return;
        const target = dialog.querySelector('select').value;
        await apply(renameTag(fresh, tag, target), `Merge “${tag}” into “${target}”?`,
          inExtras(tag) ? without(tag) : null);
      };
      dialog.showModal();
    }
  };
}

// ---------- Old versions (conflicts) ----------

async function recoverScreen() {
  const entries = await sync.listConflicts();
  view.innerHTML = `
    <header class="bar"><a class="button primary" href="#/">Back</a>${menu()}</header>
    <h1>Old versions</h1>
    <p>When two devices change the same recipe, the newer change wins. The other version is kept
    here, on this device only, for 7 days.</p>
    ${entries.length ? '' : '<p class="meta">Nothing to recover.</p>'}
    ${entries.map((c) => `
      <details class="card">
        <summary><strong>${esc(c.recipe.title)}</strong>
          <span class="meta">${esc(c.reason)} · saved ${date(c.savedAt)}</span></summary>
        <p class="meta">Tags: ${c.recipe.tags.map(esc).join(' · ') || 'none'} · ${plural(c.recipe.images.length, 'photo')}</p>
        <div class="body">${renderMarkdown(c.recipe.body_markdown)}</div>
        <button class="primary" data-key="${c.key}">Restore this version</button>
      </details>`).join('')}`;
  view.querySelectorAll('[data-key]').forEach((button) => {
    button.onclick = async () => {
      if (!confirm('Restore this version? The current one is kept here for 7 days.')) return;
      await sync.restoreConflict(Number(button.dataset.key));
      recoverScreen();
    };
  });
  await fillPhotos(view);
}

// ---------- Settings ----------

/** Colour the app, and mark the chosen colour if the Settings screen is open. */
function applyTheme(name) {
  document.documentElement.dataset.theme = name;
  view.querySelectorAll('.theme').forEach((b) => b.setAttribute('aria-pressed', b.dataset.pick === name));
}
const showTheme = async () => applyTheme(await sync.theme());

async function settingsScreen() {
  view.innerHTML = `
    <header class="bar"><a class="button primary" href="#/">Back</a>${menu()}</header>
    <h1>Settings</h1>
    <section class="setting">
      <h2>Rename cookbook</h2>
      <div class="row"><span id="bookname">${esc(bookTitle)}</span><button type="button" id="rename">Rename</button></div>
    </section>
    <section class="setting">
      <h2 id="themetitle">Change theme color</h2>
      <p class="meta">Used for buttons, links, bar charts and the line under the title.</p>
      <div class="themes" role="group" aria-labelledby="themetitle">${THEMES.map((name) => `
        <button type="button" class="theme" data-pick="${name}">
          <span class="swatch" data-theme="${name}" aria-hidden="true"><i></i><i></i></span>${name[0].toUpperCase()}${name.slice(1)}</button>`).join('')}
      </div>
    </section>`;
  view.querySelector('#rename').onclick = () => openNaming(false);
  view.querySelector('.themes').onclick = async (e) => {
    const name = e.target.closest('button')?.dataset.pick;
    if (!name || name === document.documentElement.dataset.theme) return;
    applyTheme(name);
    try {
      await sync.saveTheme(name);
    } catch (error) {
      await showTheme();
      alert(`Could not save: ${error.message}`);
    }
  };
  await showTheme();
}

// ---------- Help ----------

// ---------- Your cookbook in numbers ----------

async function statsScreen() {
  const all = await db.all('recipes');
  const tags = tagCounts(all).filter((t) => t.count > 0)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const most = tags[0]?.count ?? 1;
  const photos = new Set(all.flatMap((r) => r.images)).size;
  const size = await sync.driveSize();
  const total = size && readableSize(size.recipes + size.photos);
  const part = (bytes) => { const { value, unit } = readableSize(bytes); return `${value} ${unit}`; };
  view.innerHTML = `
    <header class="bar"><a class="button primary" href="#/">Back</a>${menu()}</header>
    <h1>Your cookbook in numbers</h1>
    <div class="kpis">
      <div class="kpi"><b>${all.length}</b>${all.length === 1 ? 'recipe' : 'recipes'}</div>
      <div class="kpi"><b>${photos}</b>${photos === 1 ? 'photo' : 'photos'}</div>
      <div class="kpi">${total
    ? `<b>${total.value}</b>${total.unit} on Google Drive<br>Photos ${part(size.photos)}<br>Recipes ${part(size.recipes)}`
    : '<b>–</b>Space used on Google Drive: shown after the next sync'}</div>
    </div>
    <h2 class="section">Recipes per tag</h2>
    ${tags.length ? `<ul class="tagbars">${tags.map((t) => `
      <li><button type="button" class="tagbar" data-tag="${esc(t.name)}" aria-label="${esc(t.name)}, ${plural(t.count, 'recipe')}. Show these recipes.">
        <span class="fill"></span>
        <span class="label"><b>${t.count}</b> · ${esc(t.name)}</span>
      </button></li>`).join('')}</ul>` : '<p class="meta">No tags are in use yet.</p>'}`;
  // Set with the style object (not an inline style attribute), which the page's security policy allows.
  view.querySelectorAll('button.tagbar').forEach((b, i) => {
    b.style.setProperty('--w', `${Math.max((tags[i].count / most) * 100, 3)}%`);
  });
  view.querySelector('.tagbars')?.addEventListener('click', (e) => {
    const bar = e.target.closest('button.tagbar');
    if (!bar) return;
    // Show only the recipes with this tag.
    filter.query = '';
    filter.expression = addToFilter('', bar.dataset.tag, tagCounts(all).map((t) => t.name));
    filter.open = false;
    listScroll = 0;
    location.hash = '#/';
  });
}

async function helpScreen() {
  const folder = await sync.folderName();
  view.innerHTML = `
    <header class="bar"><a class="button primary" href="#/">Back</a>${menu()}</header>
    <h1>Help</h1>
    <h2>Filtering by tag</h2>
    <p>Type tags joined by <b>and</b>, <b>or</b> and <b>not</b>, or tap them in the list. For example:
    <code>(parve or dairy) and chocolate</code>, or <code>chocolate and not dairy</code>. When you use
    both “and” and “or”, add parentheses to show what goes together.</p>
    <h2>Sorting</h2>
    <p>“Newest” and “oldest” go by the date a recipe was added, not when it was last edited.</p>
    <h2>Sync</h2>
    <p>Changes are saved on this device first, then sent to the “${esc(folder)}” folder in your
    Google Drive. Google sign-ins last about an hour; after that, tap “Sign in to sync”.</p>
    <h2>Cookbook name</h2>
    <p>To change the title of your cookbook, tap ☰, then “Settings”. The new name shows on
    all your devices after they sync. The folder in Google Drive keeps its own name, “${esc(folder)}”:
    please don't rename that folder in Drive, or a new device will not find your recipes.</p>
    <h2>Theme color</h2>
    <p>Choose the app's color in ☰, “Settings”. It changes on your other devices after they sync.</p>
    <h2>Conflicts</h2>
    <p>If the same recipe is changed on two devices, the change made last wins. The other version is
    kept for 7 days under <a href="#/recover">Old versions</a> on the device that noticed the clash.
    If you delete a recipe on one device while editing it on another, check Drive Trash.</p>
    <h2>Backup</h2>
    <p>Your Drive copy is the backup. A browser can clear the data of a web page that is not
    installed, so add the app to your Home Screen. Deleted recipes go to Drive Trash, where Google
    keeps them for 30 days.</p>`;
}

// ---------- Router ----------

let current = '';

async function route() {
  const hash = location.hash || '#/';
  if (editor && hash !== editor.hash) {
    if (isDirty() && !confirm('Discard your unsaved changes?')) {
      history.pushState(null, '', editor.hash);
      return;
    }
    editor = null;
  } else if (editor) return;

  if (current === '#/') listScroll = window.scrollY;
  current = hash;
  if (viewer.open) viewer.close();
  view.before(statusBar); // the list moves it under its count line
  const [, screen = '', arg = ''] = hash.split('/');
  let id = '';
  try { id = decodeURIComponent(arg); } catch { /* broken link */ }
  if (screen === 'recipe') await recipeScreen(id);
  else if (screen === 'new') await editScreen(null);
  else if (screen === 'edit') await editScreen(id);
  else if (screen === 'tags') await tagsScreen();
  else if (screen === 'recover') await recoverScreen();
  else if (screen === 'help') await helpScreen();
  else if (screen === 'stats') await statsScreen();
  else if (screen === 'settings') await settingsScreen();
  else if (screen === 'assistant') await assistantScreen(view, { resizePhoto, menu });
  else await listScreen();
  window.scrollTo(0, screen ? 0 : listScroll);
  askForName();
}

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => { if (isDirty()) e.preventDefault(); });

// Redraw when sync brings in changes, without disturbing a form being edited.
let seenVersion = 0;
let redraw = null;
sync.onStatus((s, version) => {
  renderStatus();
  renderBanner();
  askForName();
  if (version === seenVersion) {
    if (current === '#/') renderImport();
    return;
  }
  clearTimeout(redraw);
  redraw = setTimeout(async () => {
    seenVersion = version;
    await showBookName();
    await showTheme();
    if (editor || busy || viewer.open) return;
    if (current === '#/') return refreshList();
    const y = window.scrollY;
    const menuOpen = Boolean(view.querySelector('details.menu[open]'));
    if (current.startsWith('#/recipe/')) {
      const open = decodeURIComponent(current.slice(9));
      const adding = view.querySelector('#tagadd')?.hidden === false;
      if (adding && (await db.get('recipes', open))?.updated === shownRecipe.updated) return;
      await recipeScreen(open);
    }
    else if (current === '#/tags' && !view.querySelector('dialog[open]')) await tagsScreen();
    else if (current === '#/stats') await statsScreen();
    if (menuOpen) view.querySelector('details.menu').open = true; // the redraw closed it
    window.scrollTo(0, y);
  }, 200);
});

await showTheme();
await showBookName();
await route();
renderStatus();
await sync.start();
navigator.storage?.persist?.();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
