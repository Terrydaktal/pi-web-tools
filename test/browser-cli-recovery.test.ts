import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import CDP from 'chrome-remote-interface';
import { disposeAimodeConversations } from '../web-search/aimode.ts';
import { createBrowserFixture } from './fixtures/browser-fixture.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = createBrowserFixture();
const { assertSuperseded, browserTest, counts, search } = fixture;

async function withBrokenProfile(fn: () => Promise<void>) {
  const target = await CDP.New({ port: fixture.port, url: 'about:blank' });
  const client = await CDP({ port: fixture.port, target: target.id });
  const browser = await CDP({ target: fixture.browserWebSocket });
  const before = await browser.Target.getBrowserContexts();
  try {
    await client.Network.setCookie({ name: 'broken_ai_session', value: '1', url: fixture.origin });
    await fn();
    const cookies = await client.Network.getCookies({ urls: [fixture.origin] });
    assert(cookies.cookies.some((cookie: any) => cookie.name === 'broken_ai_session' && cookie.value === '1'), 'the regular profile must be preserved');
    await disposeAimodeConversations('browser-fixture-owner');
    assert.deepEqual(await browser.Target.getBrowserContexts(), before, 'temporary contexts must be disposed when the retained conversation is closed');
  } finally {
    await client.Network.deleteCookies({ name: 'broken_ai_session', url: fixture.origin });
    await client.close();
    await CDP.Close({ port: fixture.port, id: target.id });
    await browser.close();
  }
}

browserTest('a confirmed profile-specific failure recovers once in an isolated context', () => withBrokenProfile(async () => {
  const result = await search('session-recovery');
  assert.equal(result.status, 'complete');
  assert.equal(result.browserSession, 'temporary');
  assert.match(result.markdown, /signed-out Google session/);
  assert.match(result.markdown, /Recovered without changing/);
  assert.equal(counts.get('/ai?q=session-recovery'), 2);
}));

browserTest('a pending isolated recovery resumes its existing generation and disposes its context', () => withBrokenProfile(async () => {
  const pending = await search('session-resume', { maxWaitMs: 2600 });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.browserSession, 'temporary');
  const done = await search(undefined as any, { conversationId: pending.conversationId });
  assert.equal(done.status, 'complete');
  assert.equal(done.browserSession, 'temporary');
  assert.match(done.markdown, /completed in its original tab/);
  assert.equal(counts.get('/ai?q=session-resume'), 2, 'resume must not submit another search');
}));

browserTest('a resumed fresh retry preserves its links-only budget across signed-out recovery', () => withBrokenProfile(async () => {
  const pending = await search('session-links-resume', { maxWaitMs: 650 });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.freshConversation, true);
  assert.equal(pending.browserSession, undefined);
  assert.equal(counts.get('/ai?q=session-links-resume'), 2);
  const client = await CDP({ port: fixture.port, target: pending.tabId });
  try {
    const { exceptionDetails } = await client.Runtime.evaluate({ expression: 'document.body.replaceChildren(document.querySelector("template").content.cloneNode(true))' });
    assert.equal(exceptionDetails, undefined);
  } finally { await client.close(); }
  const recovered = await search(undefined, { conversationId: pending.conversationId });
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.browserSession, 'temporary');
  assert.equal(recovered.resultKind, 'links_only');
  assert.equal(recovered.freshConversation, true);
  assert.match(recovered.markdown, /recovered\.example/);
  assert.doesNotMatch(recovered.markdown, /first\.example/);
  assert.notEqual(recovered.conversationId, pending.conversationId);
  assert.notEqual(recovered.tabId, pending.tabId);
  await assertSuperseded(pending);
  const cached = await search(undefined, { conversationId: recovered.conversationId });
  assert.equal(cached.markdown, recovered.markdown);
  assert.equal(counts.get('/ai?q=session-links-resume'), 3);
}));

browserTest('isolated-session recovery can be disabled', async () => {
  const saved = process.env.AI_MODE_FRESH_SESSION_FALLBACK;
  process.env.AI_MODE_FRESH_SESSION_FALLBACK = '0';
  const before = counts.get('/ai?q=google-error') || 0;
  try {
    await assert.rejects(search('google-error'), /Something went wrong and an AI response wasn't generated/);
    assert.equal(counts.get('/ai?q=google-error'), before + 1);
  } finally {
    if (saved === undefined) delete process.env.AI_MODE_FRESH_SESSION_FALLBACK;
    else process.env.AI_MODE_FRESH_SESSION_FALLBACK = saved;
  }
});

browserTest('one-shot CLI labels web results and closes its tab after success and rejected paired submission', async () => {
  const pageIds = async () => new Set((await CDP.List({ port: fixture.port })).filter((tab: any) => tab.type === 'page').map((tab: any) => tab.id));
  const initialTabs = await pageIds();
  const runCli = (args: string[]) => promisify(execFile)(process.execPath, [
    join(root, 'bin/ai-mode-search.ts'), 'google_ai_search', '--port', String(fixture.port),
    '--no-launch', '--skip-login-check', '--no-sources', ...args,
  ], {
    env: { ...process.env, AI_MODE_URL: `${fixture.origin}/ai`, CHROME_REMOTE_DEBUGGING_HOST: '127.0.0.1',
      CHROME_REMOTE_DEBUGGING_PORT: '1' },
    timeout: 20000,
  });
  const done = await runCli(['--query', 'links-only-cli']);
  assert.match(done.stdout, /Web results only/i);
  assert.match(done.stdout, /Example snippet number 10\./);
  assert.match(done.stderr, /\[web results only\]/i);
  assert.match(done.stderr, /closed/i);
  assert.equal(counts.get('/ai?q=links-only-cli'), 2);
  assert.deepEqual(await pageIds(), initialTabs);

  await assert.rejects(runCli(['--query', 'unavailable-cli', '--follow-up', 'Explain the sources.']), (error: any) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /follow-up/i);
    assert.match(error.stderr, /closed|released/i);
    return true;
  });
  assert.equal(counts.get('/ai?q=unavailable-cli'), 1);
  assert.deepEqual(await pageIds(), initialTabs);
}, 45000);

browserTest('cleanup remains bounded even if the tab-close endpoint stops responding', async () => {
  const first = await search('short');
  const original = CDP.Close;
  const start = Date.now();
  try {
    CDP.Close = (() => new Promise(() => {})) as typeof CDP.Close;
    const closed = await search(undefined as any, { conversationId: first.conversationId, closeConversation: true });
    assert.equal(closed.status, 'closed');
    assert.equal(closed.cleanupConfirmed, false);
    assert.match(closed.markdown, /closure could not be confirmed/);
    assert(Date.now() - start < 3000);
  } finally {
    CDP.Close = original;
    await original({ port: fixture.port, id: first.tabId });
  }
});
