import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import CDP from 'chrome-remote-interface';
import {
  canonicalWebToolName, WEB_TOOL_NAMES, searchOwnerId, validateSearchRequest,
  MAX_SEARCH_QUERY_BYTES, MAX_SEARCH_FOLLOW_UP_BYTES,
} from '../web-search/tool-contract.ts';

const handle = 'synthetic_handle_0123456789';
const context = (id = 'synthetic-session', file = '/synthetic/session.jsonl') => ({
  sessionManager: { getSessionId: () => id, getSessionFile: () => file },
});

const aliases = ['search', 'fetch', 'extract'];
function assertWebToolRegistration(tools: Map<string, any>) {
  assert.deepEqual(new Set(tools.keys()), new Set(WEB_TOOL_NAMES));
  for (const name of WEB_TOOL_NAMES) {
    const canonical = tools.get(name).definition;
    assert(canonical.promptSnippet);
    assert(canonical.promptGuidelines.length);
  }
  for (const alias of aliases) assert.equal(tools.has(alias), false, `${alias} is only an internal name mapping`);
}

test('web tool aliases translate to canonical names while other tool names stay intact', () => {
  assert.deepEqual(aliases.map(canonicalWebToolName), ['google_ai_search', 'fetch_webpage', 'extract_webpage_snippets']);
  for (const name of [...WEB_TOOL_NAMES, 'read', 'bash', '__proto__']) {
    assert.equal(canonicalWebToolName(name), name);
  }
});

test('search ownership is stable across reconstructed contexts and module reloads', async () => {
  const owner = searchOwnerId(context());
  assert.match(owner, /^[a-f0-9]{64}$/);
  assert.equal(searchOwnerId(context()), owner);
  const reloaded = await import('../web-search/tool-contract.ts?synthetic-reload=1');
  assert.equal(reloaded.searchOwnerId(context()), owner);
  assert.notEqual(searchOwnerId(context('another-session')), owner);
  assert.notEqual(searchOwnerId(context('synthetic-session', '/synthetic/another.jsonl')), owner);
});

test('ownership requires a trusted Pi identity and preserves session-manager method receivers', () => {
  for (const ctx of [undefined, null, {}, { ownerId: 'pretend-owner' }, { sessionManager: {} }, context('')]) {
    assert.throws(() => searchOwnerId(ctx), /SEARCH_OWNER_REQUIRED/);
  }
  const manager = {
    id: 'synthetic-manager', file: '/synthetic/manager.jsonl',
    getSessionId() { return this.id; }, getSessionFile() { return this.file; },
  };
  assert.equal(searchOwnerId({ sessionManager: manager }), searchOwnerId(context(manager.id, manager.file)));
});

test('model-supplied ownership and unexpected arguments never enter the engine request', () => {
  const input = { query: '  synthetic query  ', ownerId: 'foreign-owner', sessionId: 'foreign-session', extra: true };
  assert.deepEqual(validateSearchRequest(input), { query: 'synthetic query' });
  assert.equal(input.query, '  synthetic query  ', 'validation does not mutate tool arguments');
});

test('new, paired, continuing, pending-resume and close operations retain distinct contracts', () => {
  for (const request of [
    { query: 'new question' },
    { query: 'first question', followUp: 'second question' },
    { conversationId: handle, followUp: 'next question' },
    { conversationId: handle },
    { conversationId: handle, closeConversation: true },
  ]) assert.deepEqual(validateSearchRequest(request), request);
  assert.deepEqual(validateSearchRequest({ query: 'question', closeConversation: false }), { query: 'question' });
});

test('invalid operations and malformed handles are rejected', () => {
  for (const input of [
    null, undefined, 1, 'query', [], {}, { followUp: 'no conversation' },
    { query: '' }, { query: ' \n\t ' }, { query: 1 }, { query: 'ok', followUp: '' },
    { conversationId: 'short' }, { conversationId: '../outside_handle_0123456789' },
    { conversationId: handle, query: 'new' },
    { query: 'new', closeConversation: true },
    { conversationId: handle, followUp: 'next', closeConversation: true },
    { conversationId: handle, closeConversation: 'true' },
  ]) assert.throws(() => validateSearchRequest(input), /SEARCH_INVALID_REQUEST/);
});

test('search text limits count UTF-8 bytes rather than JavaScript characters', () => {
  const query = 'π'.repeat(MAX_SEARCH_QUERY_BYTES / 2);
  const followUp = '😀'.repeat(MAX_SEARCH_FOLLOW_UP_BYTES / 4);
  assert.equal(Buffer.byteLength(query), MAX_SEARCH_QUERY_BYTES);
  assert.equal(Buffer.byteLength(followUp), MAX_SEARCH_FOLLOW_UP_BYTES);
  assert.deepEqual(validateSearchRequest({ query, followUp }), { query, followUp });
  assert.throws(() => validateSearchRequest({ query: query + 'π' }), /8192 UTF-8 bytes/);
  assert.throws(() => validateSearchRequest({ conversationId: handle, followUp: followUp + '😀' }), /4096 UTF-8 bytes/);
  assert.throws(() => validateSearchRequest({ query: '\u0000'.repeat(4096) }), /combined request/);
});

const sdk = process.env.PI_TEST_SDK || join(homedir(), '.local/share/qwen-r9700/pi/0.84.2/node_modules/@earendil-works/pi-coding-agent');
test('parallel first calls through the Pi loader await shared engine imports', {
  skip: !existsSync(sdk) && 'installed Pi SDK unavailable',
}, async () => {
  const { loadExtensions } = await import(pathToFileURL(join(sdk, 'dist/core/extensions/loader.js')).href);
  const root = new URL('../', import.meta.url).pathname;
  const loaded = await loadExtensions([join(root, 'index.ts')], root);
  assert.deepEqual(loaded.errors, []);
  const tools = loaded.extensions[0].tools;
  const aborted = AbortSignal.abort(new Error('Cancelled fixture call'));
  const execute = (name: string, input: unknown, signal?: AbortSignal) =>
    tools.get(name).definition.execute(name, input, signal, undefined, context());
  await Promise.all([
    assert.rejects(execute('fetch_webpage', { url: 'http://127.0.0.1:1' }), /public network destination/),
    assert.rejects(execute('web_search', { query: 'fixture' }, aborted), /Cancelled fixture call/),
    assert.rejects(execute('scholarly_search', { query: 'fixture' }, aborted), /Cancelled fixture call/),
    assert.rejects(execute('render_webpage', { url: 'https://example.com' }, aborted), /Cancelled fixture call/),
    assert.rejects(execute('lookup_web_archive', { urls: ['https://example.com'] }, aborted), /Cancelled fixture call/),
  ]);
});

test('session start advertises canonical web tools and migrates restored alias selections once', {
  skip: !existsSync(sdk) && 'installed Pi SDK unavailable',
}, async () => {
  const { loadExtensions } = await import(pathToFileURL(join(sdk, 'dist/core/extensions/loader.js')).href);
  const root = new URL('../', import.meta.url).pathname;
  const loaded = await loadExtensions([join(root, 'web-search/index.ts')], root);
  assert.deepEqual(loaded.errors, []);
  const handlers = loaded.extensions[0].handlers.get('session_start');
  assert.equal(handlers.length, 1);
  for (const restored of [
    ['read', 'bash'],
    ['read', 'search', 'fetch', 'extract'],
    ['read', 'search', 'google_ai_search', 'fetch_webpage', 'fetch', 'extract'],
    ['read', ...WEB_TOOL_NAMES],
  ]) {
    let active = [...restored];
    let changes = 0;
    loaded.runtime.getActiveTools = () => [...active];
    loaded.runtime.setActiveTools = names => { active = names; changes++; };
    await handlers[0]({ type: 'session_start' }, context());
    assert.deepEqual(active, [...new Set([...restored.map(canonicalWebToolName), ...WEB_TOOL_NAMES])]);
    assert(active.every(name => !aliases.includes(name)), 'historical aliases are replaced with canonical selections');
    const firstChanges = changes;
    await handlers[0]({ type: 'session_start' }, context());
    assert.equal(changes, firstChanges, 'canonical selections do not trigger redundant changes');
  }
});

test('installed Pi loader exposes the continuation contract and rejects bad calls before browser work', {
  skip: !existsSync(sdk) && 'installed Pi SDK unavailable',
}, async () => {
  const { loadExtensions } = await import(pathToFileURL(join(sdk, 'dist/core/extensions/loader.js')).href);
  const root = new URL('../', import.meta.url).pathname;
  const loaded = await loadExtensions([join(root, 'web-search/index.ts')], root);
  assert.deepEqual(loaded.errors, []);
  const tools = loaded.extensions[0].tools;
  assertWebToolRegistration(tools);
  const search = tools.get('google_ai_search').definition;
  assert.equal(search.parameters.additionalProperties, false);
  assert.equal(search.parameters.properties.ownerId, undefined);
  assert(search.parameters.properties.conversationId);
  assert(search.parameters.properties.closeConversation);
  assert.match(search.promptGuidelines.join(' '), /conversationId alone/);
  assert.match(search.promptGuidelines.join(' '), /fetch_webpage or extract_webpage_snippets/);
  await assert.rejects(search.execute('synthetic-owner', {
    query: 'synthetic question', ownerId: 'model-injected-owner',
  }, undefined, undefined, {}), /SEARCH_OWNER_REQUIRED/);
  await assert.rejects(search.execute('synthetic-invalid', {
    conversationId: handle, query: 'invalid mixed operation',
  }, undefined, undefined, context()), /SEARCH_INVALID_REQUEST/);

  const extract = tools.get('extract_webpage_snippets').definition;
  assert.equal(extract.parameters.properties.contextChars.type, 'integer');
  assert.equal(extract.parameters.properties.contextChars.minimum, 0);
  assert.equal(extract.parameters.properties.maxMatches.maximum, 20);
  const progress: unknown[] = [];
  for (const invalid of [
    { contextChars: -1 }, { contextChars: NaN }, { contextChars: 0.5 },
    { maxMatches: Infinity }, { maxMatches: 21 }, { contextChars: 10000, maxMatches: 20 },
  ]) {
    await assert.rejects(extract.execute('synthetic-extract', {
      url: 'http://127.0.0.1:1/not-contacted', query: 'needle', ...invalid,
    }, undefined, value => progress.push(value), {}), /contextChars|maxMatches|combined output budget/);
  }
  await assert.rejects(tools.get('fetch_webpage').definition.execute('synthetic-fetch', {
    url: '',
  }, undefined, undefined, {}), /url is required/);
  assert.equal(progress.length, 0, 'invalid extraction never starts progress or browser work');
});

const opsecGuest = process.env.OPSEC_SEARCH_GUEST || '/home/lewis/tasks/opsec/vm/search/guest';
test('installed Pi loader packages the Opsec facade and carries trusted continuation ownership', {
  skip: (!existsSync(sdk) || !existsSync(join(opsecGuest, 'extension.mjs'))) && 'installed SDK or Opsec guest source unavailable',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-search-packaged-synthetic-'));
  const root = new URL('../', import.meta.url).pathname;
  const outputPaths: string[] = [];
  const originalFetch = globalThis.fetch;
  const names = ['CHROME_PATH', 'CHROME_REMOTE_DEBUGGING_HOST', 'CHROME_REMOTE_DEBUGGING_PORT', 'CHROME_USER_DATA_DIR'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    // Rewrite only this isolated packaging fixture; installed/project files are
    // neither aliased nor changed. Nested helpers remain the actual sources.
    const source = await readFile(join(opsecGuest, 'extension.mjs'), 'utf8');
    const packaged = source.replaceAll('/opt/opsec-web-tools/tasks/searchtool/', root);
    await writeFile(join(directory, 'extension.mjs'), packaged, { mode: 0o600 });
    for (const module of ['search-client.mjs', 'search-contract.mjs']) {
      await writeFile(join(directory, module), await readFile(join(opsecGuest, module)), { mode: 0o600 });
    }
    const { loadExtensions } = await import(pathToFileURL(join(sdk, 'dist/core/extensions/loader.js')).href);
    const loaded = await loadExtensions([join(directory, 'extension.mjs')], root);
    assert.deepEqual(loaded.errors, []);
    const tools = loaded.extensions[0].tools;
    assertWebToolRegistration(tools);
    const search = tools.get('google_ai_search').definition;
    assert.match(search.description, /operator-approved search service/);
    assert.match(search.promptGuidelines.join(' '), /conversationId alone/);
    assert.equal(search.parameters.properties.ownerId, undefined);
    const requests: Record<string, unknown>[] = [];
    globalThis.fetch = async (url, init) => {
      assert.equal(url, 'http://10.203.0.1:18081/search');
      assert.equal(init?.redirect, 'error');
      const request = JSON.parse(String(init?.body));
      requests.push(request);
      const markdown = request.query === 'large synthetic answer' ? 'Synthetic original response 😀 '.repeat(3000) : 'Synthetic search answer.';
      const linksOnly = request.query === 'synthetic links-only question';
      return new Response(JSON.stringify({
        status: request.closeConversation ? 'closed' : 'complete',
        ...(linksOnly ? { resultKind: 'links_only' } : {}),
        conversationId: request.conversationId || handle,
        turnId: 'synthetic-turn', newTurnVerified: Boolean(request.followUp),
        sources: linksOnly ? 1 : 0, elapsedMs: 1, markdown: linksOnly ? '[Example](https://example.org/)' : markdown,
      }), { headers: { 'content-type': 'application/json' } });
    };
    const ctx = context('opsec-synthetic-session', '/synthetic/opsec.jsonl');
    const owner = searchOwnerId(ctx);
    const operations = [
      { query: 'synthetic initial question', ownerId: 'model-injected-foreign-owner' },
      { conversationId: handle, followUp: 'synthetic next question' },
      { conversationId: handle },
      { conversationId: handle, closeConversation: true },
      { query: 'large synthetic answer' },
      { query: 'synthetic links-only question' },
    ];
    for (const [index, input] of operations.entries()) {
      const result = await search.execute(`synthetic-opsec-${index}`, input, undefined, undefined, ctx);
      assert.equal(result.details.conversationId, handle);
      assert.equal(result.details.egress, 'normal-host-connection');
      assert.equal(result.details.status, index === 3 ? 'closed' : 'complete');
      const linksOnly = input.query === 'synthetic links-only question';
      assert.equal(result.details.resultKind, linksOnly ? 'links_only' : undefined);
      assert.equal(result.content[0].text.includes('[Web results only;'), linksOnly);
      assert.match(result.content[0].text, /conversationId: synthetic_handle_0123456789/);
      assert.match(result.content[0].text, /UNTRUSTED WEB CONTENT/);
      if (result.details.originalWebOutput) {
        const { path, bytes } = result.details.originalWebOutput;
        outputPaths.push(path);
        const fullText = '[UNTRUSTED WEB CONTENT]\n\n' + 'Synthetic original response 😀 '.repeat(3000);
        assert.equal((await stat(path)).mode & 0o777, 0o600);
        assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
        assert.equal(await readFile(path, 'utf8'), fullText);
        assert.equal(bytes, Buffer.byteLength(fullText));
        assert.equal(result.details.returnedOutputCoverage, 'preview');
        assert.equal(result.details.fullOutputPath, undefined);
        assert.equal(result.details.truncated, true);
      }
    }
    assert.equal(requests.length, operations.length);
    for (const request of requests) {
      assert.equal(request.ownerId, owner);
      assert.equal(request.sessionId, undefined);
    }
    assert.equal(requests[1].query, undefined, 'continuation never sends a fresh query');
    assert.equal(requests[2].followUp, undefined, 'pending resumption never resubmits a question');
    assert.equal(outputPaths.length, 1, 'SDK truncation and nested output-file imports are exercised');
  } finally {
    globalThis.fetch = originalFetch;
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await Promise.all(outputPaths.map(path => rm(dirname(path), { recursive: true, force: true })));
    await rm(directory, { recursive: true, force: true });
  }
});

const chromePath = process.env.CHROME_TEST_BINARY || '/usr/bin/google-chrome-stable';
test('installed host Pi tool resumes and follows up in its retained localhost conversation', {
  skip: (!existsSync(sdk) || !existsSync(chromePath)) && 'installed SDK or isolated Chrome unavailable',
  timeout: 45000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pi-search-sdk-browser-synthetic-'));
  const profile = join(directory, 'profile');
  const chrome = spawn(chromePath, ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank'], { stdio: 'ignore' });
  let startupError: Error | undefined;
  chrome.on('error', error => { startupError = error; });
  let browser: any;
  let port: number | undefined;
  const questions: string[] = [];
  let initialRequests = 0;
  const server = createServer((request, response) => {
    if (request.url === '/posted') {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => { questions.push(Buffer.concat(chunks).toString()); response.end('ok'); });
      return;
    }
    if (!request.url?.startsWith('/ai?')) { response.statusCode = 204; response.end(); return; }
    initialRequests++;
    response.setHeader('content-type', 'text/html');
    response.end(`<!doctype html><html><body>
      <header><form role="search"><textarea aria-label="Search Google"></textarea><button aria-label="Send">Fresh search</button></form></header>
      <section data-xid="aim-mars-turn-root"><div data-xid="VpUvz">Synthetic initial answer.</div></section>
      <form data-testid="follow-up-composer"><textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Send</button></form>
      <script>document.querySelector('[data-testid="follow-up-composer"]').onsubmit=event=>{
        event.preventDefault();const query=event.target.querySelector('textarea').value;
        fetch('/posted',{method:'POST',body:query});
        const turn=document.createElement('section');turn.dataset.xid='aim-mars-turn-root';turn.setAttribute('aria-busy','true');
        const answer=document.createElement('div');answer.dataset.xid='VpUvz';answer.textContent='Synthetic follow-up generating.';turn.append(answer);
        document.querySelector('[data-testid="follow-up-composer"]').before(turn);
        setTimeout(()=>{answer.textContent='Synthetic follow-up answer: '+query;turn.setAttribute('aria-busy','false')},300);
      };</script></body></html>`);
  });
  const names = ['CHROME_REMOTE_DEBUGGING_HOST', 'CHROME_REMOTE_DEBUGGING_PORT', 'AI_MODE_URL',
    'AI_MODE_TIMEOUT_MS', 'AI_MODE_MAX_WAIT_MS', 'AI_MODE_SKIP_LOGIN_CHECK', 'AI_MODE_INCLUDE_SOURCES'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  let tool: any;
  let handle: string | undefined;
  const ctx = context('host-sdk-synthetic', '/synthetic/host-sdk.jsonl');
  try {
    const started = Date.now();
    while (Date.now() - started < 15000) {
      if (startupError) throw startupError;
      if (chrome.exitCode !== null) throw new Error('isolated synthetic Chrome exited during startup');
      try {
        port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
        browser = await CDP({ target: (await CDP.Version({ port })).webSocketDebuggerUrl });
        break;
      } catch { await delay(50); }
    }
    assert(port && browser, 'isolated synthetic Chrome must become ready');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address === 'object');
    Object.assign(process.env, { CHROME_REMOTE_DEBUGGING_HOST: '127.0.0.1', CHROME_REMOTE_DEBUGGING_PORT: String(port),
      AI_MODE_URL: `http://127.0.0.1:${address.port}/ai`, AI_MODE_TIMEOUT_MS: '12000', AI_MODE_MAX_WAIT_MS: '500',
      AI_MODE_SKIP_LOGIN_CHECK: '1', AI_MODE_INCLUDE_SOURCES: '0' });
    const { loadExtensions } = await import(pathToFileURL(join(sdk, 'dist/core/extensions/loader.js')).href);
    const root = new URL('../', import.meta.url).pathname;
    const loaded = await loadExtensions([join(root, 'web-search/index.ts')], root);
    assert.deepEqual(loaded.errors, []);
    tool = loaded.extensions[0].tools.get('google_ai_search').definition;
    assertWebToolRegistration(loaded.extensions[0].tools);
    const initial = await tool.execute('synthetic-host-initial', { query: 'synthetic initial question' }, undefined, undefined, ctx);
    assert.equal(initial.details.status, 'pending');
    handle = initial.details.conversationId;
    const tab = initial.details.tabId;
    assert.equal(initialRequests, 1);
    process.env.AI_MODE_MAX_WAIT_MS = '12000';
    const resumed = await tool.execute('synthetic-host-resume', { conversationId: handle }, undefined, undefined, ctx);
    assert.equal(resumed.details.status, 'complete');
    assert.equal(resumed.details.tabId, tab);
    assert.match(resumed.content[0].text, /Synthetic initial answer/);
    const follow = await tool.execute('synthetic-host-follow', {
      conversationId: handle, followUp: 'synthetic follow-up question',
    }, undefined, undefined, ctx);
    assert.equal(follow.details.status, 'complete');
    assert.equal(follow.details.conversationId, handle);
    assert.equal(follow.details.tabId, tab);
    assert.notEqual(follow.details.turnId, resumed.details.turnId);
    assert.match(follow.content[0].text, /Synthetic follow-up answer: synthetic follow-up question/);
    assert.deepEqual(questions, ['synthetic follow-up question']);
    assert.equal(initialRequests, 1, 'follow-up did not navigate or submit a fresh search');
    await assert.rejects(tool.execute('synthetic-host-foreign', { conversationId: handle },
      undefined, undefined, context('foreign-host-session')), { code: 'CONVERSATION_OWNER_MISMATCH' });
    const cached = await tool.execute('synthetic-host-existing', { conversationId: handle }, undefined, undefined, ctx);
    assert.equal(cached.details.tabId, tab);
    assert.equal(questions.length, 1, 'completed-result read does not repeat the question');
    const closed = await tool.execute('synthetic-host-close', {
      conversationId: handle, closeConversation: true,
    }, undefined, undefined, ctx);
    assert.equal(closed.details.status, 'closed');
    assert.equal((await CDP.List({ port })).some((target: any) => target.id === tab), false);
    handle = undefined;
  } finally {
    if (handle && tool) {
      await tool.execute('synthetic-host-cleanup', { conversationId: handle, closeConversation: true },
        undefined, undefined, ctx).catch(() => {});
    }
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    if (browser) { await browser.Browser.close().catch(() => {}); await browser.close().catch(() => {}); }
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGTERM');
    await delay(100);
    await rm(directory, { recursive: true, force: true });
  }
});
