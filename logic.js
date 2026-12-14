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
export function tagCounts(recipes) {
  const counts = new Map(); // lower-case name -> {name, count}
  for (const r of recipes) {
    for (const tag of new Set(r.tags.map(lower))) {
      const entry = counts.get(tag);
      if (entry) entry.count++;
      else counts.set(tag, { name: r.tags.find((t) => lower(t) === tag), count: 1 });
    }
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

/** Title substring search AND tag filter, sorted by title. */
export function filterRecipes(recipes, { query = '', tags = [], mode = 'AND' } = {}) {
  const q = lower(query.trim());
  const wanted = [...tags].map(lower);
  return recipes
    .filter((r) => {
      if (q && !lower(r.title).includes(q)) return false;
      if (!wanted.length) return true;
      const has = new Set(r.tags.map(lower));
      return mode === 'OR' ? wanted.some((t) => has.has(t)) : wanted.every((t) => has.has(t));
    })
    .sort((a, b) => byName(a.title, b.title));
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
    default:
      throw new Error(`Unknown operation ${op.type}`);
  }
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
