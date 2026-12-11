import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fetchPageHtml } from '../web-search/aimode.ts';
import { WEB_TOOL_NAMES } from '../web-search/tool-contract.ts';
import { createBrowserFixture } from './fixtures/browser-fixture.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = createBrowserFixture();
const { browserTest, counts, search } = fixture;

browserTest('fetch loads CSS, images and previously blocked scripts, and waits for delayed content', async () => {
  const page = await fetchPageHtml({ url: `${fixture.origin}/page`, port: fixture.port, timeoutMs: 6000, stableMs: 150, pollIntervalMs: 40 });
  assert.match(page.html, /Rendered article: needleword/);
  assert.match(page.html, /data-style="rgb\(12, 34, 56\)"/);
  assert.match(page.html, /data-image="true"/);
  assert(page.elapsedMs >= 1800);
});

browserTest('fetch completes with a live countdown after delayed article content loads', async () => {
  const page = await fetchPageHtml({ url: `${fixture.origin}/ticker`, port: fixture.port, timeoutMs: 4000, stableMs: 250, pollIntervalMs: 40 });
  assert.match(page.html, /<main>Rendered article: needleword/);
  assert.match(page.html, /id="clock">00:00:-?\d+</);
  assert.doesNotMatch(page.html, /id="clock">00:00:#/);
  assert(page.elapsedMs >= 1800, 'the live counter must not cause the delayed article to be skipped');
  assert(page.elapsedMs < 4000, 'the live counter must not hold the finished article open');
});

browserTest('fetch still waits for labelled and indeterminate loading progress bars', async () => {
  for (const suffix of ['', '?indeterminate']) {
    const page = await fetchPageHtml({ url: `${fixture.origin}/loading-progress${suffix}`, port: fixture.port, timeoutMs: 4000, stableMs: 150, pollIntervalMs: 40 });
    assert.match(page.html, /id="article">Completed report\.<\/p>/);
    assert(page.elapsedMs >= 900);
  }
});

browserTest('generation pauses do not finish early and progress extends the inactivity timeout', async () => {
  const result = await search('progress', { timeoutMs: 900 });
  assert.equal(result.status, 'complete');
  assert.match(result.markdown, /Progress 4\. FINAL\./);
  assert(result.elapsedMs > 2400);
});

browserTest('persistent visible failures and main-document HTTP errors still report their evidence', async () => {
  await assert.rejects(search('error'), /Something went wrong and the content wasn't generated/);
  await assert.rejects(search('forbidden'), /HTTP 403/);
});

browserTest('Google plain-text failure is detected without treating old errors or quoted answers as failures', async () => {
  await assert.rejects(search('google-error'), /Something went wrong and an AI response wasn't generated/);
  assert.equal(counts.get('/ai?q=google-error'), 2, 'a second confirmed failure must stop the isolated-session retry');
  const recovered = await search('old-google-error');
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.markdown, 'A later turn completed successfully.');
  const quoted = await search('quoted-google-error');
  assert.equal(quoted.status, 'complete');
  assert.match(quoted.markdown, /an AI response wasn't generated/);
});

browserTest('AI Mode, fetch, and snippet tools work through the installed Pi extension loader', async (t) => {
  const sdk = process.env.PI_TEST_SDK || join(homedir(), '.local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works/pi-coding-agent');
  if (!existsSync(sdk)) { t.skip('Installed Pi SDK unavailable; this loader integration is not validated in this environment.'); return; }
  const names = ['CHROME_REMOTE_DEBUGGING_PORT', 'AI_MODE_URL', 'AI_MODE_SKIP_LOGIN_CHECK', 'AI_MODE_INCLUDE_SOURCES'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, { CHROME_REMOTE_DEBUGGING_PORT: String(fixture.port), AI_MODE_URL: `${fixture.origin}/ai`, AI_MODE_SKIP_LOGIN_CHECK: '1', AI_MODE_INCLUDE_SOURCES: '0' });
  try {
    const { loadExtensions } = await import(pathToFileURL(join(sdk, 'dist/core/extensions/loader.js')).href);
    const runtime = join(root, 'web-search/index.ts');
    const defaults = await loadExtensions([runtime], root);
    assert.deepEqual(defaults.errors, []);
    await assert.rejects(defaults.extensions[0].tools.get('fetch_webpage').definition.execute('private',
      { url: `${fixture.origin}/private-fixture` }, undefined, undefined, {}), /public network destination/);
    assert.equal(counts.get('/private-fixture'), undefined);

    const fixtureDir = await mkdtemp(join(tmpdir(), 'web-loader-fixture-'));
    t.after(() => rm(fixtureDir, { recursive: true, force: true }));
    const wrapper = join(fixtureDir, 'extension.mjs');
    const engine = join(root, 'web-search/aimode.ts');
    await writeFile(wrapper, `
      import register from ${JSON.stringify(runtime)};
      import { fetchPageHtml } from ${JSON.stringify(engine)};
      export default pi => register(pi, { fetchPage: options => {
        if (new URL(options.url).pathname === '/spill-fixture') return {
          html: '<main><article><p>' + 'Synthetic long public paragraph, with retained article content. '.repeat(2_000) +
            'OMITTEDFIXTURETAIL</p></article></main>',
          finalUrl: options.url, elapsedMs: 0,
        };
        return fetchPageHtml({ ...options, stableMs: 80, pollIntervalMs: 40 });
      } });
    `);
    const loaded = await loadExtensions([wrapper], root);
    assert.deepEqual(loaded.errors, []);
    const tools = loaded.extensions[0].tools;
    assert.deepEqual([...tools.keys()], [...WEB_TOOL_NAMES]);
    for (const [name, params] of [
      ['google_ai_search', { query: 'links-only-pi' }], ['fetch_webpage', { url: `${fixture.origin}/page` }],
      ['extract_webpage_snippets', { url: `${fixture.origin}/page`, query: 'needleword' }],
    ] as const) {
      const result = await tools.get(name).definition.execute(`fixture-${name}`, params, undefined, undefined, { sessionManager: { getSessionId: () => 'browser-loader-fixture', getSessionFile: () => '/fixture/session.jsonl' } });
      const text = result.content.map((part: any) => part.text || '').join('\n');
      if (name === 'google_ai_search') {
        assert.equal(result.details.status, 'complete');
        assert.equal(result.details.resultKind, 'links_only');
        assert.equal(result.details.freshConversation, true);
        assert.match(text, /fresh conversation/i);
        assert.match(text, /Web results only/i);
        assert.match(text, /Example snippet number 10\./);
        assert.equal(counts.get('/ai?q=links-only-pi'), 2);
      } else assert.match(text, /needleword/);
      assert.match(text, /UNTRUSTED WEB CONTENT/);
    }
    const owner = { sessionManager: { getSessionId: () => 'snapshot-owner' } };
    const other = { sessionManager: { getSessionId: () => 'snapshot-other' } };
    const fetchPage = tools.get('fetch_webpage').definition;
    const extract = tools.get('extract_webpage_snippets').definition;
    const page = await fetchPage.execute('page', { url: `${fixture.origin}/snapshot-redirect` }, undefined, undefined, owner);
    assert(page.content[0].text.includes(`[Read the paper](${fixture.origin}/docs/paper)`));
    const { snapshotId } = page.details;
    assert(snapshotId && page.content[0].text.includes(snapshotId));
    const samePage = await fetchPage.execute('saved-page', { snapshotId }, undefined, undefined, owner);
    assert.equal(samePage.content[0].text, page.content[0].text);
    const args = { snapshotId, query: 'needle', maxMatches: 2, contextChars: 40 };
    const excerpt = await extract.execute('excerpt', args, undefined, undefined, owner);
    assert.equal(excerpt.details.matches, 2);
    assert.equal(excerpt.details.windows, 1);
    assert.equal(excerpt.details.moreMatches, true);
    assert.equal(excerpt.details.finalUrl, `${fixture.origin}/docs/v1/page`);
    assert.match(excerpt.content[0].text, /additional matches/i);
    const complete = await extract.execute('all', { ...args, maxMatches: 3 }, undefined, undefined, owner);
    assert.equal(complete.details.matches, 3);
    assert.equal(complete.details.moreMatches, false);
    const spill = await fetchPage.execute('spill-fixture', { url: `${fixture.origin}/spill-fixture` }, undefined, undefined, owner);
    const original = spill.details.originalWebOutput;
    assert.ok(original);
    t.after(() => rm(dirname(original.path), { recursive: true, force: true }));
    const bytes = await readFile(original.path);
    assert.equal(spill.details.fullOutputPath, undefined);
    assert.equal(spill.details.returnedOutputCoverage, 'preview');
    assert.equal(original.bytes, bytes.length);
    assert.equal(original.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.ok(bytes.includes('OMITTEDFIXTURETAIL'), 'the full Markdown spill retains the last article text');
    assert.ok(!spill.content[0].text.includes('OMITTEDFIXTURETAIL'), 'the Pi preview omits the tail');
    await assert.rejects(extract.execute('other', args, undefined, undefined, other), /snapshot.*unavailable/i);
    await assert.rejects(extract.execute('mixed', { ...args, url: fixture.origin }, undefined, undefined, owner), /either.*url.*snapshotId/i);
    for (const close of loaded.extensions[0].handlers.get('session_shutdown')!) await close({}, owner);
    await assert.rejects(extract.execute('closed', args, undefined, undefined, owner), /snapshot.*unavailable/i);
    assert.equal(counts.get('/docs/v1/page'), 1);
  } finally {
    for (const name of names) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
}, 45000);
