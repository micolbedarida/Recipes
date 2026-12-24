// Pure logic: no DOM, no storage, no network. Tested by tests.html.

/** Now, as ISO 8601 UTC without milliseconds: 2021-02-03T21:06:38Z */
export function nowIso(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function slugify(title) {
  return title
    .normalize('NFKD').replace(/[̀-ͯ]/g, '') // drop accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'untitled';
}

/** Slug for a new recipe: appends -2, -3, ... while the id is taken. */
export function uniqueId(title, takenIds) {
  const taken = new Set(takenIds);
  const base = slugify(title);
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

// ---------- Tags ----------

const lower = (s) => s.toLowerCase();
const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

/** [{name, count}] sorted alphabetically. Tags nobody uses simply don't appear. */
export function tagCounts(recipes, extras = []) {
  const counts = new Map(); // lower-case name -> {name, count}
  for (const r of recipes) {
    for (const tag of new Set(r.tags.map(lower))) {
      const entry = counts.get(tag);
      if (entry) entry.count++;
      else counts.set(tag, { name: r.tags.find((t) => lower(t) === tag), count: 1 });
    }
  }
  // Tags added on their own (no recipe uses them yet) show with a count of 0.
  for (const name of extras) {
    if (!counts.has(lower(name))) counts.set(lower(name), { name, count: 0 });
  }
  return [...counts.values()].sort((a, b) => byName(a.name, b.name));
}

/** The existing spelling of a tag if there is one, else the input trimmed. */
export function canonicalTag(input, existing) {
  const name = input.trim().replace(/\s+/g, ' ');
  return existing.find((t) => lower(t) === lower(name)) ?? name;
}

/** Add a tag to a list without creating case-insensitive duplicates. */
export function addTag(tags, input, existing) {
  const name = canonicalTag(input, [...tags, ...existing]);
  if (!name || tags.some((t) => lower(t) === lower(name))) return tags;
  return [...tags, name];
}

function dedupe(tags) {
  const seen = new Set();
  return tags.filter((t) => !seen.has(lower(t)) && seen.add(lower(t)));
}

/** Returns only the recipes that change, as new objects. */
function changeTags(recipes, transform) {
  const changed = [];
  for (const r of recipes) {
    const tags = dedupe(transform(r.tags));
    if (tags.length !== r.tags.length || tags.some((t, i) => t !== r.tags[i])) {
      changed.push({ ...r, tags });
    }
  }
  return changed;
}

/**
 * Rename `from` to `to`. If `to` is a different existing tag this is a merge and
 * that tag's spelling wins. A change of capitals only changes the spelling.
 */
export function renameTag(recipes, from, to) {
  let name = to.trim().replace(/\s+/g, ' ');
  if (!name) return [];
  if (lower(name) !== lower(from)) {
    name = canonicalTag(name, tagCounts(recipes).map((t) => t.name));
  }
  return changeTags(recipes, (tags) => tags.map((t) => (lower(t) === lower(from) ? name : t)));
}

export function deleteTag(recipes, tag) {
  return changeTags(recipes, (tags) => tags.filter((t) => lower(t) !== lower(tag)));
}

// ---------- List ----------

/**
 * The list: title search, optional tag test (see parseTagFilter) and sort order.
 * sort is 'az', 'newest' or 'oldest'; the last two use the date added.
 */
export function filterRecipes(recipes, { query = '', match = null, sort = 'az' } = {}) {
  const q = lower(query.trim());
  const byTitle = (a, b) => byName(a.title, b.title);
  const byAge = (a, b) => Date.parse(a.created) - Date.parse(b.created);
  const order = {
    az: byTitle,
    oldest: (a, b) => byAge(a, b) || byTitle(a, b),
    newest: (a, b) => byAge(b, a) || byTitle(a, b),
  }[sort];
  return recipes
    .filter((r) => (!q || lower(r.title).includes(q)) && (!match || match(new Set(r.tags.map(lower)))))
    .sort(order);
}

// ---------- Typed tag filter, e.g. (parve or dairy) and not chocolate ----------

const OPERATORS = ['and', 'or', 'not'];
const QUOTES = /["“”]/; // phones often type curly quotes

/**
 * Split a filter into tokens {type, value, start}. Known tag names are matched
 * first (longest first), so names with spaces need no quotes.
 */
function tokenize(text, tagNames) {
  const known = tagNames.filter((n) => !OPERATORS.includes(lower(n))).sort((a, b) => b.length - a.length);
  const endsAt = (i) => i >= text.length || /[\s()"“”]/.test(text[i]);
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i])) { i++; continue; }
    const start = i;
    const tag = known.find((n) => lower(text.slice(i, i + n.length)) === lower(n) && endsAt(i + n.length));
    if (tag) {
      tokens.push({ type: 'tag', value: tag, start });
      i += tag.length;
    } else if (text[i] === '(' || text[i] === ')') {
      tokens.push({ type: text[i], start });
      i++;
    } else if (QUOTES.test(text[i])) {
      let end = i + 1;
      while (end < text.length && !QUOTES.test(text[end])) end++;
      tokens.push({ type: 'tag', value: text.slice(i + 1, end), start });
      i = end + 1;
    } else {
      const word = text.slice(i).match(/^[^\s()"“”]+/)[0];
      i += word.length;
      const previous = tokens.at(-1);
      if (OPERATORS.includes(lower(word))) tokens.push({ type: lower(word), start });
      else if (previous?.type === 'word') previous.value = text.slice(previous.start, i);
      else tokens.push({ type: 'word', value: word, start }); // not a known tag
    }
  }
  return tokens;
}

/**
 * Returns {match} (null for an empty filter; otherwise a function taking a Set
 * of lower-case tags) or {error} with a message to show.
 */
export function parseTagFilter(text, tagNames = []) {
  const tokens = tokenize(text, tagNames);
  if (!tokens.length) return { match: null };
  const known = new Set(tagNames.map(lower));
  let pos = 0;
  const fail = (message) => { throw new Error(message); };

  // Terms joined by one kind of operator. Mixing needs parentheses.
  const group = () => {
    const parts = [term()];
    let operator = null;
    while (pos < tokens.length && tokens[pos].type !== ')') {
      const { type } = tokens[pos++];
      if (type !== 'and' && type !== 'or') fail('Put “and” or “or” between tags.');
      if (operator && type !== operator) {
        fail('Add parentheses to show how “and” and “or” group, for example (parve or dairy) and chocolate.');
      }
      operator = type;
      parts.push(term());
    }
    return operator === 'or'
      ? (has) => parts.some((part) => part(has))
      : (has) => parts.every((part) => part(has));
  };

  const term = () => {
    const token = tokens[pos++];
    if (!token) fail('The filter isn’t finished yet.');
    if (token.type === 'not') {
      const inner = term();
      return (has) => !inner(has);
    }
    if (token.type === '(') {
      const inner = group();
      if (tokens[pos++]?.type !== ')') fail('A “)” is missing.');
      return inner;
    }
    if (token.type !== 'tag' && token.type !== 'word') fail(`A tag is missing before “${token.type}”.`);
    const name = lower(token.value);
    if (!known.has(name)) fail(`No tag called “${token.value}”.`);
    return (has) => has.has(name);
  };

  try {
    const match = group();
    if (pos < tokens.length) fail('There is a “)” without a “(”.');
    return { match };
  } catch (error) {
    return { error: error.message };
  }
}

/**
 * Add a tapped tag, operator or parenthesis to the end of a filter. A tag, "not"
 * or "(" straight after a tag gets "and" first; if the filter so far is an "or"
 * list, it is put in parentheses so the result stays unambiguous.
 */
export function addToFilter(text, piece, tagNames = []) {
  const tokens = tokenize(text, tagNames);
  const operator = OPERATORS.includes(piece) || piece === '(' || piece === ')';
  const word = !operator ? (OPERATORS.includes(lower(piece)) ? `"${piece}"` : piece) : piece;
  let before = text.trimEnd();
  if (!before) return word;
  const afterTerm = ['tag', 'word', ')'].includes(tokens.at(-1)?.type);
  if (afterTerm && !['and', 'or', ')'].includes(piece)) {
    let depth = 0;
    const topLevelOr = tokens.some((t) => {
      if (t.type === '(') depth++;
      if (t.type === ')') depth--;
      return t.type === 'or' && depth === 0;
    });
    if (topLevelOr && !parseTagFilter(before, tagNames).error) before = `(${before})`;
    before += ' and';
  }
  return before + (piece === ')' || before.endsWith('(') ? '' : ' ') + word;
}

/** Whether a tag already appears in a filter. */
export function filterUsesTag(text, tag, tagNames = []) {
  return tokenize(text, tagNames).some((t) => t.value && lower(t.value) === lower(tag));
}

/** The filter without its last tag, operator or parenthesis. */
export function removeLastFromFilter(text, tagNames = []) {
  const last = tokenize(text, tagNames).at(-1);
  return last ? text.slice(0, last.start).trimEnd() : '';
}

// ---------- Outbox ----------

/**
 * Decide how a new operation changes the queue. The queue runs in order, so a
 * recipe's photos must be queued before the recipe itself.
 * Operations: {type:'image', id, path}, {type:'upsert', id},
 * {type:'trashImage', id, path}, {type:'trash', id, images}.
 * Returns {remove: [seq], add: op | null}.
 */
export function planOutbox(queue, op) {
  const seqs = (test) => queue.filter(test).map((e) => e.seq);
  switch (op.type) {
    case 'upsert': // one pending upsert per recipe, always at the end
      return { remove: seqs((e) => e.type === 'upsert' && e.id === op.id), add: op };
    case 'image':
      return {
        remove: seqs((e) => e.type === 'trashImage' && e.path === op.path),
        add: queue.some((e) => e.type === 'image' && e.path === op.path) ? null : op,
      };
    case 'trashImage':
      return { remove: seqs((e) => e.type === 'image' && e.path === op.path), add: op };
    case 'trash': // pending uploads for a deleted recipe are pointless
      return { remove: seqs((e) => e.id === op.id && (e.type === 'upsert' || e.type === 'image')), add: op };
    case 'tags': // the saved list of extra tags: only the latest matters
      return { remove: seqs((e) => e.type === 'tags'), add: op };
    case 'book': // the cookbook's name: only the latest matters
      return { remove: seqs((e) => e.type === 'book'), add: op };
    case 'settings': // the theme colour: only the latest matters
      return { remove: seqs((e) => e.type === 'settings'), add: op };
    default:
      throw new Error(`Unknown operation ${op.type}`);
  }
}

// ---------- Cookbook name and Drive folder ----------

export const DEFAULT_BOOK_NAME = 'My Recipes';
export const MAX_BOOK_NAME = 40;
export const ROOT_NAME = 'Recipes'; // the Drive folder for new people
export const OLD_ROOT_NAME = "Micchi's Recipes"; // the first owner's Drive folder, and their starting title

/** Check a typed cookbook name. Returns {name} tidied up, or {error} to show. */
export function checkBookName(text) {
  const name = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'Please type a name.' };
  if (name.length > MAX_BOOK_NAME) return { error: `Please use at most ${MAX_BOOK_NAME} characters.` };
  return { name };
}

/**
 * The folders that can be the app's main folder, best first: "Recipes", then the old name.
 * Drive's search is loose (asking for "Recipes" can also return the "recipes" subfolder),
 * so only an exact name counts.
 */
export function rootCandidates(folders) {
  return [ROOT_NAME, OLD_ROOT_NAME].flatMap((name) => folders.filter((f) => f.name === name));
}

// ---------- Theme colour ----------

/** The themes; their colours are in styles.css. The first is the standard one. */
export const THEMES = ['orange', 'blue', 'purple', 'green'];
export const isTheme = (value) => THEMES.includes(value);

// ---------- File sizes ----------

/** Bytes as a short number and unit, e.g. {value: '2.4', unit: 'MB'}. 1 MB = 1000 KB. */
export function readableSize(bytes) {
  let n = bytes / 1000;
  if (n > 0 && n < 1) n = 1; // never show a real file as 0
  let unit = 'KB';
  for (const next of ['MB', 'GB']) {
    if (Math.round(n) < 1000) break;
    n /= 1000;
    unit = next;
  }
  const rounded = unit === 'KB' || n >= 9.95 ? Math.round(n) : Math.round(n * 10) / 10;
  return { value: String(rounded), unit };
}

// ---------- Conflicts ----------

const content = (r) => JSON.stringify([r.title, r.tags, r.created, r.updated, r.body_markdown, r.images]);

/**
 * What to do when a Drive copy differs from what this device last saw.
 * `synced` = this device has seen this recipe on Drive before.
 */
export function decideMerge({ local, remote, pendingUpsert, pendingTrash, synced }) {
  if (pendingTrash) return 'skip';
  if (!local) return 'take-remote';
  if (content(local) === content(remote)) return 'same';
  if (!pendingUpsert) return 'take-remote';
  // Two different new recipes that happen to have the same id.
  if (!synced && local.created !== remote.created) return 'rename-local';
  return new Date(remote.updated) > new Date(local.updated) ? 'remote-wins' : 'local-wins';
}

// ---------- Markdown ----------

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const INLINE = /!\[([^\]]*)\]\((images\/[^)\s]+)\)|\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)|(https?:\/\/[^\s<>]+)/g;

const link = (url, text) =>
  `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${text}</a>`;

function italic(s) {
  return s
    .replace(/(?<![*\w])\*(?![*\s])([^*]+?)(?<![\s*])\*(?![*\w])/g, '<em>$1</em>')
    .replace(/(?<!\w)_(?![_\s])([^_]+?)(?<![\s_])_(?!\w)/g, '<em>$1</em>');
}

/** One line of text. `bold` carries an open ** across lines. */
function inline(line, state) {
  // Images and links are set aside so * and _ inside URLs are left alone.
  const held = [];
  const hold = (html) => `\u0000${held.push(html) - 1}\u0000`;
  const text = line.replaceAll('\u0000', '').replace(INLINE, (m, alt, src, label, href, bare) => {
    if (src) return hold(`<img data-path="${escapeHtml(src)}" alt="${escapeHtml(alt || 'Recipe photo')}">`);
    if (href) return hold(link(href, escapeHtml(label)));
    const trail = bare.match(/[.,;:!?)\]*_]+$/)?.[0] ?? ''; // punctuation after a URL
    const url = bare.slice(0, bare.length - trail.length);
    return hold(link(url, escapeHtml(url))) + trail;
  });

  const parts = escapeHtml(text).split('**');
  let out = '';
  parts.forEach((part, i) => {
    if (i > 0) state.bold = !state.bold;
    if (part) out += state.bold ? `<strong>${italic(part)}</strong>` : italic(part);
  });
  return out.replace(/\u0000(\d+)\u0000/g, (m, i) => held[i]);
}

/** Small, safe Markdown renderer: everything that is not supported is escaped. */
export function renderMarkdown(markdown) {
  const state = { bold: false };
  const lists = []; // open lists: {tag, indent}
  let html = '';
  const closeLists = (indent = -1) => {
    while (lists.length && lists.at(-1).indent > indent) html += `</li></${lists.pop().tag}>`;
  };

  for (const line of String(markdown).split(/\r?\n/)) {
    const item = line.match(/^(\s*)(?:([-*+])|(\d+)\.)\s+(.*)$/);
    if (item) {
      const [, space, bullet, number, rest] = item;
      const indent = space.length;
      const tag = bullet ? 'ul' : 'ol';
      closeLists(indent);
      let top = lists.at(-1);
      if (top && top.indent === indent && top.tag !== tag) {
        html += `</li></${lists.pop().tag}>`;
        top = lists.at(-1);
      }
      if (top && top.indent === indent) html += '</li><li>';
      else {
        html += tag === 'ol' && number !== '1' ? `<ol start="${number}"><li>` : `<${tag}><li>`;
        lists.push({ tag, indent });
      }
      html += inline(rest, state);
      continue;
    }
    closeLists();
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 6); // h1 is the recipe title
      html += `<h${level}>${inline(heading[2], state)}</h${level}>`;
    } else {
      const text = inline(line.trim(), state);
      html += text ? `<p>${text}</p>` : (line.trim() ? '' : '<div class="gap"></div>');
    }
  }
  closeLists();
  return html;
}

// ---------- Recipe structure (Recipe_Structure.md) ----------
// A recipe body has four bold headers: INGREDIENTS, METHOD, NOTES, SOURCE. The edit screen
// shows them as separate boxes (plus Yields) and builds the body text when the recipe is saved.

const SECTION_NAMES = ['INGREDIENTS', 'METHOD', 'NOTES', 'SOURCE'];
const isLabelText = (line) => /:\s*$/.test(line);
const isIndented = (line) => /^\s+\S/.test(line);

/** Splits a body that has all four headers, in order. Returns null for any other text. */
export function splitStructured(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const at = [];
  let from = 0;
  for (const name of SECTION_NAMES) {
    const i = lines.findIndex((l, n) => n >= from && l.trim() === `**${name}**`);
    if (i < 0) return null;
    at.push(i);
    from = i + 1;
  }
  if (lines.slice(0, at[0]).some((l) => l.trim())) return null;
  const part = (k) => lines.slice(at[k] + 1, k < 3 ? at[k + 1] : lines.length);
  const trimBlank = (arr) => arr.join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '');

  let ingredients = part(0).filter((l) => l.trim());
  let yields = '';
  const y = ingredients[0]?.match(/^Yields:\s*(.*)$/);
  if (y) { yields = y[1].trim(); ingredients = ingredients.slice(1); }
  const showLabel = (l) => {
    const m = l.match(/^\*([^*].*?)\*\s*$/);
    return m ? (isLabelText(m[1]) ? m[1] : `${m[1]}:`) : null;
  };
  const ingredientsText = ingredients.map((l) => showLabel(l) ?? l.replace(/^- /, '')).join('\n');
  const methodText = part(1).filter((l) => l.trim())
    .map((l) => showLabel(l) ?? l.replace(/^\d+\.\s+/, '')).join('\n');
  return {
    yields, ingredients: ingredientsText, method: methodText,
    notes: trimBlank(part(2)), source: trimBlank(part(3)),
  };
}

/** Typed lines to list lines. numbered: 1. 2. 3. (restarting after each label), else bullets. */
function formatList(text, numbered) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim());
  const out = [];
  let n = 0;
  lines.forEach((raw, i) => {
    if (isIndented(raw)) return out.push(raw.replace(/\s+$/, ''));
    const line = raw.trim();
    const next = lines[i + 1];
    if (isLabelText(line) && !(next && isIndented(next))) {
      if (out.length) out.push('');
      out.push(`*${line}*`);
      n = 0;
      return;
    }
    const bare = line.replace(/^(\d+[.)]|[-*•])\s+/, '');
    out.push(numbered ? `${++n}. ${bare}` : `- ${bare}`);
  });
  return out.join('\n');
}

/** The reverse of splitStructured: builds the body text from the separate boxes. */
export function buildStructured({ yields = '', ingredients = '', method = '', notes = '', source = '' }) {
  const y = String(yields).trim().replace(/^Yields:\s*/i, '');
  const ing = [y ? `Yields: ${y}` : '', formatList(ingredients, false)].filter(Boolean).join('\n');
  const clean = (t) => String(t ?? '').replace(/\r\n?/g, '\n').replace(/^\s*\n/, '').replace(/\s+$/, '');
  const section = (name, content) => `**${name}**\n${content ? `${content}\n` : ''}`;
  return [
    section('INGREDIENTS', ing), section('METHOD', formatList(method, true)),
    section('NOTES', clean(notes)), section('SOURCE', clean(source)),
  ].join('\n');
}
