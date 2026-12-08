import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractMainContent, extractWindows, findSnippetMatches, PageSnapshots, validateExtractLimits, EXTRACT_MAX_OUTPUT_CHARS } from '../web-search/webpage.ts';

test('a relative document base applies to both relative and root links', () => {
  const result = extractMainContent('<head><base href="../refs/"></head><main><p>Read <a href="study">the study</a> and <a href="/appendix#x">its appendix</a>.</p></main>', 'https://example.invalid/v2/posts/final');
  assert.match(result.markdown, /\(https:\/\/example\.invalid\/v2\/refs\/study\)/);
  assert.match(result.markdown, /\(https:\/\/example\.invalid\/appendix#x\)/);
});

test('snippet counts separate capped occurrences from merged windows', () => {
  for (const [text, expected, more] of [['x x', 2, false], ['x x x', 2, true], ['other', 0, false]] as const) {
    const result = findSnippetMatches(text, 'x', 4, 2);
    assert.equal(result.matches, expected);
    assert.equal(result.windows.length, expected ? 1 : 0);
    assert.equal(result.moreMatches, more);
  }
});

test('page snapshots enforce owner, count, byte and lifetime bounds', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const store = new PageSnapshots();
  const page = { url: 'https://example.invalid', finalUrl: 'https://example.invalid', title: 'v1', markdown: 'body', usedReadability: true };
  const first = store.retain('a', page)!;
  const second = store.retain('b', page)!;
  assert.throws(() => store.read('b', first), /unavailable/);
  store.clearOwner('a');
  assert.throws(() => store.read('a', first), /unavailable/);
  assert.equal(store.read('b', second).title, 'v1');
  for (let i = 0; i < 16; i++) store.retain('b', page);
  assert.throws(() => store.read('b', second), /unavailable/);
  assert.equal(store.retain('b', { ...page, markdown: '😀'.repeat(600_000) }), undefined);
  const large = { ...page, markdown: 'x'.repeat(2_000_000) };
  const oldest = store.retain('b', large)!;
  for (let i = 0; i < 4; i++) store.retain('b', large);
  assert.throws(() => store.read('b', oldest), /unavailable/);
  const newest = store.retain('b', page)!;
  t.mock.timers.tick(30 * 60_000);
  assert.throws(() => store.read('b', newest), /unavailable/);
});

test('a small activity widget cannot replace the substantive sections of a landing page', () => {
  const activity = Array.from({ length: 10 }, (_, i) =>
    `<p>Visitor ${i} completed a small action. This activity feed updates during the day.</p>`).join('');
  // Readability treats "community" as unlikely article content, although this
  // page uses it for the actual product guide rather than a comment sidebar.
  const sections = Array.from({ length: 7 }, (_, i) => `<section><h2>Feature ${i}</h2><p>${
    'Substantive details about this feature and its supported use cases. '.repeat(15)
  }</p></section>`).join('');
  const result = extractMainContent(`<title>Product guide</title><nav>Unrelated navigation</nav>
    <main><div class="activity-content">${activity}</div><div class="community">${sections}</div></main>
    <script>window.unrelatedScript = 'not page content';</script>`);
  assert.equal(result.usedReadability, false);
  assert.match(result.markdown, /Feature 0/);
  assert.match(result.markdown, /Feature 6/);
  assert.match(result.text, /Substantive details/);
  assert.doesNotMatch(result.markdown, /Unrelated navigation|unrelatedScript/);
});

test('ordinary articles retain reader extraction and exclude large navigation and hidden content', () => {
  const article = 'An ordinary article explains its subject with complete paragraphs and useful context. '.repeat(12);
  const result = extractMainContent(`<title>Article title</title>
    <nav>${'<a href="/menu">Unrelated navigation entry</a>'.repeat(500)}</nav>
    <main><article><header><h1>Article heading</h1></header><p>${article}</p></article>
    <aside>${'Unrelated sidebar. '.repeat(500)}</aside><div hidden>${'Hidden content. '.repeat(500)}</div></main>`);
  assert.equal(result.usedReadability, true);
  assert.match(result.markdown, /ordinary article explains/);
  assert.match(result.text, /ordinary article explains/);
  assert.doesNotMatch(result.markdown, /Unrelated navigation|Unrelated sidebar|Hidden content/);
});

test('extract rejects invalid numeric limits before scanning even an empty document', () => {
  for (const context of [-1, NaN, Infinity, -Infinity, 0.5, 10_001, Number.MAX_SAFE_INTEGER, '400', null]) {
    assert.throws(() => extractWindows('', 'needle', context as number, 5), /contextChars/);
  }
  for (const count of [0, -1, NaN, Infinity, -Infinity, 1.5, 21, Number.MAX_SAFE_INTEGER, '5', null]) {
    assert.throws(() => extractWindows('', 'needle', 400, count as number), /maxMatches/);
  }
  assert.throws(() => validateExtractLimits('needle', 10_000, 20), /combined output budget/);
  assert.throws(() => extractWindows('', 'x'.repeat(50_000), 0, 1), /combined output budget/);
  assert.throws(() => extractWindows('', '', 0, 1), /nonempty string/);
  assert.throws(() => extractWindows('', null as unknown as string, 0, 1), /nonempty string/);
});

test('zero context returns exact matches and respects the match count', () => {
  assert.deepEqual(extractWindows('needle elsewhere NEEDLE last needle', 'needle', 0, 2), [
    { index: 1, start: 0, end: 6, text: 'needle' },
    { index: 2, start: 17, end: 23, text: 'NEEDLE' },
  ]);
  assert.deepEqual(extractWindows('', 'needle', 0, 1), []);
  assert.deepEqual(extractWindows('unmatched document', 'needle', 0, 1), []);
  assert.doesNotThrow(() => validateExtractLimits('needle', 10_000, 2));
  assert.doesNotThrow(() => validateExtractLimits('needle', 0, 20));
});

test('literal metacharacters and Unicode queries preserve source offsets', () => {
  const text = 'start 😀 猫+犬 😀 finish';
  const windows = extractWindows(text, '猫+犬', 1, 1);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].text, ' 猫+犬 ');
  assert.equal(windows[0].text, text.slice(windows[0].start, windows[0].end));
  const emoji = extractWindows(text, '😀', 0, 2);
  assert.deepEqual(emoji.map(window => window.text), ['😀', '😀']);
});

test('context boundaries cannot split Unicode surrogate pairs', () => {
  const text = '😀needle😀';
  const windows = extractWindows(text, 'needle', 1, 1);
  assert.deepEqual(windows, [{ index: 1, start: 0, end: text.length, text }]);
  assert.equal(windows[0].text.isWellFormed(), true);
});

test('maximum-budget non-overlapping windows retain all matches within the aggregate cap', () => {
  // Each edge lands in a surrogate pair, using the two reserved code units.
  const chunk = '😀' + 'a'.repeat(1245) + 'needle' + 'b'.repeat(1245) + '😀';
  const text = Array(20).fill(chunk).join(' '.repeat(3000));
  const windows = extractWindows(text, 'needle', 1246, 20);
  assert.equal(windows.length, 20);
  assert.equal(windows.reduce((sum, window) => sum + window.text.length, 0), EXTRACT_MAX_OUTPUT_CHARS);
  for (const window of windows) {
    assert.equal(window.text, chunk);
    assert.equal(window.text.isWellFormed(), true);
    assert.equal(window.text, text.slice(window.start, window.end));
  }
});

test('overlapping extraction windows merge without duplicating returned characters', () => {
  const text = 'prefix needle nearby needle suffix';
  const windows = extractWindows(text, 'needle', 10, 20);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].text, text);
});
