// Tests for logic.js. Open tests.html through a local web server (see README).
// They use no storage and no network, so they cannot touch your recipes.
import {
  nowIso, slugify, uniqueId, tagCounts, addTag, renameTag, deleteTag, filterRecipes,
  parseTagFilter, addToFilter, removeLastFromFilter,
  filterUsesTag,
  checkBookName, rootCandidates, readableSize, THEMES, isTheme, planOutbox, decideMerge, renderMarkdown, splitStructured, buildStructured,
} from './logic.js';

const results = [];
function test(name, fn) {
  try { fn(); results.push({ name }); } catch (error) { results.push({ name, error: error.message }); }
}
function equal(actual, expected) {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`expected ${e}\n  actual ${a}`);
}

const recipe = (title, tags = [], extra = {}) => ({
  id: slugify(title), title, tags, images: [], body_markdown: '',
  created: '2021-01-01T00:00:00Z', updated: '2021-01-01T00:00:00Z', ...extra,
});
const book = [
  recipe('Brownies', ['Dessert', 'Chocolate']),
  recipe('apple crumble', ['Dessert', 'Vegetarian']),
  recipe('Brownies (photo)', []),
  recipe('Soup', ['Vegetarian']),
];
const titles = (list) => list.map((r) => r.title);

test('timestamps are ISO 8601 without milliseconds', () => {
  equal(nowIso(new Date('2021-02-03T21:06:38.512Z')), '2021-02-03T21:06:38Z');
});

test('slugify', () => {
  equal(slugify('Apple Crumble (dairy)'), 'apple-crumble-dairy');
  equal(slugify("  Grandpa's  Potatoes! "), 'grandpa-s-potatoes');
  equal(slugify('Plätzchen è'), 'platzchen-e');
  equal(slugify('???'), 'untitled');
  equal(slugify('a'.repeat(100)).length, 80);
});

test('new ids get -2, -3 when taken', () => {
  equal(uniqueId('Soup', []), 'soup');
  equal(uniqueId('Soup', ['soup']), 'soup-2');
  equal(uniqueId('Soup', ['soup', 'soup-2']), 'soup-3');
});

test('list is sorted by title, ignoring case', () => {
  equal(titles(filterRecipes(book)), ['apple crumble', 'Brownies', 'Brownies (photo)', 'Soup']);
});

test('search is a case-insensitive title substring', () => {
  equal(titles(filterRecipes(book, { query: 'BROWN' })), ['Brownies', 'Brownies (photo)']);
  equal(titles(filterRecipes(book, { query: 'chocolate' })), []);
});

const names = ['Chocolate', 'Dairy', 'Dessert', 'Parve', 'Vegetarian', 'ready to video', 'Bread and butter', 'or'];
const pick = (text) => {
  const { match, error } = parseTagFilter(text, names);
  if (error) throw new Error(error);
  return titles(filterRecipes(book, { match }));
};
const problem = (text) => parseTagFilter(text, names).error ?? '';

test('typed filter: and, or, not, parentheses', () => {
  equal(pick('vegetarian and dessert'), ['apple crumble']);
  equal(pick('Vegetarian OR Dessert'), ['apple crumble', 'Brownies', 'Soup']);
  equal(pick('(vegetarian or chocolate) and dessert'), ['apple crumble', 'Brownies']);
  equal(pick('dessert and not chocolate'), ['apple crumble']);
  equal(pick('not (dessert or vegetarian)'), ['Brownies (photo)']);
  equal(parseTagFilter('  ', names), { match: null });
});

test('typed filter: tag names with spaces or operator words', () => {
  for (const text of ['ready to video or parve', 'bread and butter and parve', '“or” or "Dairy"']) equal(problem(text), '');
});

test('typed filter: mistakes give a message', () => {
  const has = (text, part) => equal([text, problem(text).includes(part)], [text, true]);
  has('parve or dairy and chocolate', 'parentheses');
  has('(parve or dairy', '“)” is missing');
  has('parve)', 'without a “(”');
  has('parve and', 'isn’t finished');
  has('and parve', 'missing before');
  has('parve dairy', 'Put “and” or “or”');
  has('choclate cake', 'No tag called “choclate cake”');
});

test('tapping builds a filter', () => {
  const tap = (...pieces) => pieces.reduce((text, piece) => addToFilter(text, piece, names), '');
  equal(tap('(', 'Parve', 'or', 'Dairy', ')', 'and', 'Chocolate'), '(Parve or Dairy) and Chocolate');
  equal(tap('Parve', 'Chocolate'), 'Parve and Chocolate');
  equal(tap('Parve', 'or', 'Dairy', 'Chocolate'), '(Parve or Dairy) and Chocolate');
  equal(tap('Chocolate', 'not', 'Dairy'), 'Chocolate and not Dairy');
  equal(removeLastFromFilter('Parve and ready to video', names), 'Parve and');
  equal(removeLastFromFilter('Parve', names), '');
});

test('knows whether a tag is already in the filter', () => {
  equal(filterUsesTag('(parve or ready to video)', 'Ready to video', names), true);
  equal(filterUsesTag('parve', 'Dairy', names), false);
});

test('search and tags combine', () => {
  const { match } = parseTagFilter('vegetarian', names);
  equal(titles(filterRecipes(book, { query: 'so', match })), ['Soup']);
});

test('sort by date added, newest or oldest', () => {
  const dated = [
    recipe('B', [], { created: '2021-05-01T00:00:00Z', updated: '2026-01-01T00:00:00Z' }),
    recipe('C', [], { created: '2023-05-01T00:00:00Z' }),
    recipe('A', [], { created: '2021-05-01T00:00:00Z' }),
  ];
  equal(titles(filterRecipes(dated, { sort: 'oldest' })), ['A', 'B', 'C']);
  equal(titles(filterRecipes(dated, { sort: 'newest' })), ['C', 'A', 'B']);
  equal(titles(filterRecipes(dated, { sort: 'az' })), ['A', 'B', 'C']);
});

test('tag counts are alphabetical', () => {
  equal(tagCounts(book), [{ name: 'Chocolate', count: 1 }, { name: 'Dessert', count: 2 }, { name: 'Vegetarian', count: 2 }]);
});

test('typing an existing tag reuses its spelling', () => {
  equal(addTag([], 'dessert', ['Dessert']), ['Dessert']);
  equal(addTag(['Dessert'], 'DESSERT', ['Dessert']), ['Dessert']);
  equal(addTag([], '  New   tag ', []), ['New tag']);
  equal(addTag(['a'], '   ', []), ['a']);
});

test('rename changes only recipes with the tag', () => {
  const changed = renameTag(book, 'dessert', 'Desserts');
  equal(changed.map((r) => [r.title, r.tags]), [
    ['Brownies', ['Desserts', 'Chocolate']], ['apple crumble', ['Desserts', 'Vegetarian']],
  ]);
  equal(book[0].tags, ['Dessert', 'Chocolate']); // input untouched
});

test('renaming to an existing tag merges, keeping the target spelling', () => {
  const list = [recipe('A', ['Sweet', 'Dessert']), recipe('B', ['Sweet']), recipe('C', ['Dessert'])];
  const changed = renameTag(list, 'sweet', 'DESSERT');
  equal(changed.map((r) => [r.title, r.tags]), [['A', ['Dessert']], ['B', ['Dessert']]]);
});

test('changing only capitals changes the spelling', () => {
  equal(renameTag(book, 'Dessert', 'DESSERT').map((r) => r.tags[0]), ['DESSERT', 'DESSERT']);
  equal(renameTag(book, 'Dessert', 'Dessert'), []);
  equal(renameTag(book, 'Dessert', '  '), []);
});

test('delete tag, case-insensitive, keeps recipes', () => {
  const changed = deleteTag(book, 'VEGETARIAN');
  equal(changed.map((r) => [r.title, r.tags]), [['apple crumble', ['Dessert']], ['Soup', []]]);
});

// Apply planOutbox to a queue, as sync.js does.
const queueUp = (...ops) => {
  let seq = 0;
  let queue = [];
  for (const op of ops) {
    const { remove, add } = planOutbox(queue, op);
    queue = queue.filter((e) => !remove.includes(e.seq));
    if (add) queue.push({ ...add, seq: ++seq });
  }
  return queue.map((e) => `${e.type}:${e.path ?? e.id}`);
};

test('outbox keeps photos ahead of their recipe', () => {
  equal(queueUp(
    { type: 'upsert', id: 'a' },
    { type: 'upsert', id: 'b' },
    { type: 'image', id: 'a', path: 'images/1.jpg' },
    { type: 'upsert', id: 'a' },
  ), ['upsert:b', 'image:images/1.jpg', 'upsert:a']);
});

test('outbox: deleting cancels pending uploads', () => {
  equal(queueUp(
    { type: 'image', id: 'a', path: 'images/1.jpg' },
    { type: 'upsert', id: 'a' },
    { type: 'upsert', id: 'b' },
    { type: 'trash', id: 'a', images: ['images/1.jpg'] },
  ), ['upsert:b', 'trash:a']);
});

test('outbox: removing a photo cancels its upload', () => {
  equal(queueUp(
    { type: 'image', id: 'a', path: 'images/1.jpg' },
    { type: 'upsert', id: 'a' },
    { type: 'trashImage', id: 'a', path: 'images/1.jpg' },
  ), ['upsert:a', 'trashImage:images/1.jpg']);
});

test('conflicts: last write wins', () => {
  const older = recipe('A', [], { updated: '2021-01-01T00:00:00Z' });
  const newer = recipe('A', ['x'], { updated: '2021-01-02T00:00:00Z' });
  const decide = (o) => decideMerge({ pendingUpsert: true, pendingTrash: false, synced: true, ...o });
  equal(decide({ local: older, remote: newer }), 'remote-wins');
  equal(decide({ local: newer, remote: older }), 'local-wins');
  equal(decide({ local: newer, remote: older, pendingUpsert: false }), 'take-remote');
  equal(decide({ local: undefined, remote: older }), 'take-remote');
  equal(decide({ local: older, remote: { ...older } }), 'same');
  equal(decide({ local: older, remote: newer, pendingTrash: true }), 'skip');
  equal(decide({ local: older, remote: { ...newer, created: '2022-01-01T00:00:00Z' }, synced: false }), 'rename-local');
});

test('markdown: formatting and lists', () => {
  equal(renderMarkdown('## Method'), '<h3>Method</h3>');
  equal(renderMarkdown('a **b** *c*'), '<p>a <strong>b</strong> <em>c</em></p>');
  equal(renderMarkdown('- a\n- b'), '<ul><li>a</li><li>b</li></ul>');
  equal(renderMarkdown('1. a\n  - b\n2. c'), '<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>');
});

test('markdown: bold across lines and stray spaces (as in the imported recipes)', () => {
  equal(renderMarkdown('**\nSauce\n**\nplain'),
    '<p><strong>Sauce</strong></p><p>plain</p>');
  equal(renderMarkdown('- 250g **flour **'), '<ul><li>250g <strong>flour </strong></li></ul>');
  equal(renderMarkdown('3tbsp oil* plus more'), '<p>3tbsp oil* plus more</p>');
});

test('markdown: links and images', () => {
  equal(renderMarkdown('![image](images/x.jpg)'), '<p><img data-path="images/x.jpg" alt="image"></p>');
  equal(renderMarkdown('see https://a.com/x_y_z.'),
    '<p>see <a href="https://a.com/x_y_z" target="_blank" rel="noopener noreferrer">https://a.com/x_y_z</a>.</p>');
  equal(renderMarkdown('[here](https://a.com)'),
    '<p><a href="https://a.com" target="_blank" rel="noopener noreferrer">here</a></p>');
});

test('markdown: HTML and unsafe links are escaped', () => {
  equal(renderMarkdown('<img src=x onerror=alert(1)>'), '<p>&lt;img src=x onerror=alert(1)&gt;</p>');
  equal(renderMarkdown('[a](javascript:alert(1))'), '<p>[a](javascript:alert(1))</p>');
  equal(renderMarkdown('![a](https://evil/x.png)').includes('<img'), false);
});

test('buildStructured adds bullets, numbers, italic groups and the Yields line', () => {
  const body = buildStructured({
    yields: 'for 2 quiches', ingredients: '9 eggs\nSalt\nFor quiche base:\n200g butter\nFlour',
    method: 'Blind bake\nFill\nFor the topping:\nMix\nSpread', notes: 'Nice', source: '',
  });
  equal(body, '**INGREDIENTS**\nYields: for 2 quiches\n- 9 eggs\n- Salt\n\n*For quiche base:*\n- 200g butter\n- Flour\n\n'
    + '**METHOD**\n1. Blind bake\n2. Fill\n\n*For the topping:*\n1. Mix\n2. Spread\n\n**NOTES**\nNice\n\n**SOURCE**\n');
});
test('buildStructured keeps all four headers when empty and does not double bullets', () => {
  equal(buildStructured({}), '**INGREDIENTS**\n\n**METHOD**\n\n**NOTES**\n\n**SOURCE**\n');
  equal(buildStructured({ ingredients: '- eggs\n* milk', method: '1. mix\n2) bake' }).includes('- eggs\n- milk'), true);
  equal(buildStructured({ method: '1. mix\n2) bake' }).includes('1. mix\n2. bake'), true);
});
test('a step ending in a colon with an indented list under it stays a step', () => {
  equal(buildStructured({ method: 'Assemble in this order:\n  - bread\n  - cheese' }),
    '**INGREDIENTS**\n\n**METHOD**\n1. Assemble in this order:\n  - bread\n  - cheese\n\n**NOTES**\n\n**SOURCE**\n');
});
test('splitStructured and buildStructured round-trip a structured recipe', () => {
  const body = '**INGREDIENTS**\nYields: Serves 8-10\n- 2 eggs\n\n*For dressing:*\n- Oil\n\n**METHOD**\n1. Whisk\n2. Pour\n\n**NOTES**\nTip one\n\nTip two\n\n**SOURCE**\nhttps://example.com\n';
  const parts = splitStructured(body);
  equal(parts.yields, 'Serves 8-10');
  equal(parts.ingredients, '2 eggs\nFor dressing:\nOil');
  equal(buildStructured(parts), body);
});
test('splitStructured gives null for text that is not in the structure', () => {
  equal(splitStructured('Just some text'), null);
  equal(splitStructured('**INGREDIENTS**\n- a\n**METHOD**\n1. b'), null);
  equal(splitStructured('Intro\n**INGREDIENTS**\n**METHOD**\n**NOTES**\n**SOURCE**\n'), null);
});

test('saved extra tags show with 0 recipes, without duplicating used ones', () => {
  const counts = tagCounts(book, ['Gluten free', 'dessert']);
  equal(counts.find((t) => t.name === 'Gluten free'), { name: 'Gluten free', count: 0 });
  equal(counts.filter((t) => t.name.toLowerCase() === 'dessert').length, 1);
  equal(counts.find((t) => t.name === 'Dessert').count, 2);
});
test('outbox keeps only the latest tag list upload', () => {
  equal(queueUp({ type: 'tags' }, { type: 'tags' }), ['tags:undefined']);
});

test('outbox keeps only the latest cookbook name upload', () => {
  equal(queueUp({ type: 'book' }, { type: 'tags' }, { type: 'book' }), ['tags:undefined', 'book:undefined']);
});
test('cookbook name: tidied, not empty, at most 40 characters', () => {
  equal(checkBookName("  Alex's   Recipes "), { name: "Alex's Recipes" });
  equal(checkBookName('   '), { error: 'Please type a name.' });
  equal(checkBookName(undefined), { error: 'Please type a name.' });
  equal(checkBookName('x'.repeat(40)), { name: 'x'.repeat(40) });
  equal(checkBookName('x'.repeat(41)), { error: 'Please use at most 40 characters.' });
});
test('main Drive folder: "Recipes" first, then the old name, never the "recipes" subfolder', () => {
  const [sub, old, main] = ['recipes', "Micchi's Recipes", 'Recipes'].map((name, id) => ({ id, name }));
  equal(rootCandidates([sub, old]), [old]);
  equal(rootCandidates([sub, old, main]), [main, old]);
  equal(rootCandidates([sub]), []);
});

test('file sizes: short, with the right unit', () => {
  const show = (n) => Object.values(readableSize(n)).join(' ');
  equal([0, 5, 445, 850400, 999600, 2440000, 12400000, 999600000, 1250000000].map(show),
    ['0 KB', '1 KB', '1 KB', '850 KB', '1 MB', '2.4 MB', '12 MB', '1 GB', '1.3 GB']);
});

test('theme colour: orange first, only known colours, latest upload only', () => {
  equal(THEMES, ['orange', 'blue', 'purple', 'green']);
  equal(['blue', 'pink', '', undefined, 'Blue'].map(isTheme), [true, false, false, false, false]);
  equal(queueUp({ type: 'settings' }, { type: 'book' }, { type: 'settings' }), ['book:undefined', 'settings:undefined']);
});

const failed = results.filter((r) => r.error);
document.getElementById('summary').textContent = failed.length
  ? `${failed.length} of ${results.length} tests FAILED`
  : `All ${results.length} tests passed`;
document.getElementById('results').innerHTML = '';
for (const r of results) {
  const li = document.createElement('li');
  li.textContent = r.error ? `FAIL ${r.name}\n  ${r.error}` : `ok ${r.name}`;
  if (r.error) li.className = 'fail';
  document.getElementById('results').append(li);
}
