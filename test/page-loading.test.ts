import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import CDP from 'chrome-remote-interface';
import { fetchPageHtml, disposeAimodeConversations } from '../web-tools/aimode.ts';
import { launchPublicBrowser } from '../web-tools/browser/browser-launcher.cjs';
import { startPublicBrowserProxy } from '../web-tools/browser/public-proxy.ts';
import { createBrowserFixture } from './fixtures/browser-fixture.ts';

const fixture = createBrowserFixture();
const { assertSuperseded, browserTest, chromePath, counts, later, search } = fixture;

browserTest('temporary renderer sends loopback navigations through the public proxy', async () => {
  const signal = AbortSignal.timeout(8000);
  const proxy = await startPublicBrowserProxy(signal);
  try {
    const browser = await launchPublicBrowser({ proxyPort: proxy.port, signal, chromePath });
    try {
      await assert.rejects(fetchPageHtml({
        url: `${fixture.origin}/renderer-private-fixture`, host: '127.0.0.1', port: browser.port,
        launchIfMissing: false, timeoutMs: 4000, pollIntervalMs: 40, signal,
      }), /HTTP 403|ERR_HTTP_RESPONSE_CODE_FAILURE/);
      assert.equal(counts.get('/renderer-private-fixture'), undefined);
    } finally { await browser.close(); }
  } finally { await proxy.close(); }
});

browserTest('fetch still waits for explicit loading of numeric content', async () => {
  const page = await fetchPageHtml({ url: `${fixture.origin}/numeric-content`, port: fixture.port, timeoutMs: 4000, stableMs: 250, pollIntervalMs: 40 });
  assert.match(page.html, /id="value">456</);
  assert(page.elapsedMs >= 900);
});

browserTest('fetch accepts static language statistics and a heading beginning with Working', async () => {
  const page = await fetchPageHtml({ url: `${fixture.origin}/language-stats`, port: fixture.port, timeoutMs: 1500, stableMs: 150, pollIntervalMs: 40 });
  assert.match(page.html, /<article>Completed README content\.<\/article>/);
});

browserTest('numeric changes in an AI response still reset its completion wait', async () => {
  const result = await search('numeric-progress', { stableMs: 300 });
  assert.equal(result.status, 'complete');
  assert.equal(result.markdown, '600');
  assert(result.elapsedMs >= 1000);
});

// Leave enough time for several polls, but less than the default five-second
// minimum fallback. Success requires Google's explicit completion signals.
const confirmedWait = { maxWaitMs: 2000, stableMs: undefined, pollIntervalMs: undefined };

async function finishResponse(tabId: string) {
  const client = await CDP({ port: fixture.port, target: tabId });
  try {
    const result = await client.Runtime.evaluate({ expression: 'window.finishResponse()' });
    assert.equal(result.exceptionDetails, undefined);
  } finally { await client.close(); }
}

browserTest('a disabled Google footer holds a paused answer past text stability and confirms it on resume', async () => {
  const paused = await search('footer-paused', { maxWaitMs: 500 });
  assert.equal(paused.status, 'pending');
  assert.match(paused.markdown, /Looks finished/);
  await finishResponse(paused.tabId!);
  const done = await search(undefined, { conversationId: paused.conversationId, ...confirmedWait });
  assert.equal(done.status, 'complete');
  assert.equal(done.markdown, 'Finished with a final sentence.');
  assert.equal(done.tabId, paused.tabId);
});

browserTest('the ready footer cannot cause extraction while the final line is still invisible', async () => {
  const answer = await search('footer-reveal', confirmedWait);
  assert.equal(answer.status, 'complete');
  assert.match(answer.markdown, /The last line fades in\./);
});

for (const mode of ['stale', 'thinking', 'hidden']) {
  browserTest(`a follow-up needs its own enabled footer and a fresh ready announcement (${mode})`, async () => {
    const first = await search('footer-' + mode, confirmedWait);
    assert.equal(first.status, 'complete');
    assert.equal(first.markdown, 'Original answer.');
    const pending = await search(undefined, {
      conversationId: first.conversationId, followUp: 'What else?', maxWaitMs: 500,
      stableMs: mode === 'hidden' ? undefined : 120,
    });
    assert.equal(pending.status, 'pending');
    assert.match(pending.markdown, /Partial second answer/);
    if (mode === 'stale') {
      await finishResponse(first.tabId!);
      const done = await search(undefined, { conversationId: first.conversationId, ...confirmedWait });
      assert.equal(done.status, 'complete');
      assert.equal(done.markdown, 'Finished with a final sentence.');
      assert.equal(done.newTurnVerified, true);
    }
  });
}

browserTest('search ignores hidden error/captcha elements and error phrases in answer text', async () => {
  const result = await search('hidden');
  assert.equal(result.status, 'complete');
  assert.match(result.markdown, /this is an answer/);
  assert.doesNotMatch(result.markdown, /clipboard|Hidden interface feedback/);
});

browserTest('valid short answers are accepted', async () => {
  const result = await search('short');
  assert.equal(result.status, 'complete');
  assert.equal(result.markdown, 'Paris.');
});

browserTest('each inline citation refers to its source across answer sections and panel order', async () => {
  const result = await search('sections-with-citations', { includeSources: true });
  assert.match(result.markdown, /First claim\s*\[1\]/);
  assert.match(result.markdown, /Second claim\s*\[2\]/);
  assert.match(result.markdown, /Same original\s*\[1\]/);
  assert.match(result.markdown, /1\. .*\/goto\?url=A\)/);
  assert.match(result.markdown, /2\. .*\/goto\?url=B\)/);
});

browserTest('removing the Google disclaimer preserves a short answer in the same container', async () => {
  const result = await search('short-with-footer');
  assert.equal(result.status, 'complete');
  assert.equal(result.markdown, 'The capital city of France is **Paris**.');
  assert.doesNotMatch(result.markdown, /AI responses|Learn more|clipboard/);
});

browserTest('slow images, child-frame documents and EventSource streams do not impose a load-event deadline', async () => {
  const result = await search('slow-load');
  assert.equal(result.status, 'complete');
  assert.match(result.markdown, /answer is ready/);
  assert(result.elapsedMs < 3000);
});

browserTest('a maximum wait returns pending, keeps the tab, and resumes without another navigation', async () => {
  const pending = await search('resume', { maxWaitMs: 450 });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.resultKind, undefined);
  assert.match(pending.markdown, /Partial response/);
  assert((await CDP.List({ port: fixture.port })).some((tab: any) => tab.id === pending.tabId));
  const done = await search(undefined as any, { conversationId: pending.conversationId });
  assert.equal(done.status, 'complete');
  assert.match(done.markdown, /Completed in the original tab/);
  assert.equal(counts.get('/ai?q=resume'), 1);
  assert((await CDP.List({ port: fixture.port })).some((tab: any) => tab.id === pending.tabId), 'completed conversations remain available for later follow-up');
  const closed = await search(undefined, { conversationId: done.conversationId, closeConversation: true });
  assert.equal(closed.resultKind, undefined);
  assert(!(await CDP.List({ port: fixture.port })).some((tab: any) => tab.id === pending.tabId));
});

browserTest('a pending follow-up resumes once and preserves the completed first answer', async () => {
  const pending = await search('followup', { followUp: 'Second question', maxWaitMs: 450 });
  assert.equal(pending.status, 'pending');
  assert.match(pending.markdown, /First complete answer/);
  const done = await search(undefined as any, { conversationId: pending.conversationId });
  assert.equal(done.status, 'complete');
  assert.equal(done.followUpMarkdown, 'Second complete answer.');
  assert.match(done.markdown, /First complete answer/);
  assert.equal(counts.get('/followup-event'), 1);
  assert.equal(counts.get('/ai?q=followup'), 1);
});

browserTest('cancelling an active search promptly closes its owned tab', async () => {
  const before = new Set((await CDP.List({ port: fixture.port })).map((tab: any) => tab.id));
  const controller = new AbortController();
  await assert.rejects(search('cancel', {
    signal: controller.signal,
    onProgress: (phase: string) => { if (phase === 'Waiting for AI mode response') later(100, () => controller.abort()); },
  }), /abort/i);
  assert.deepEqual(new Set((await CDP.List({ port: fixture.port })).map((tab: any) => tab.id)), before);
});

browserTest('fetch does not present a permanent loading placeholder as a completed article', async () => {
  await assert.rejects(fetchPageHtml({ url: `${fixture.origin}/forever`, port: fixture.port, timeoutMs: 400, stableMs: 80, pollIntervalMs: 30 }), /Page content did not settle/);
});

browserTest('completed conversations accept a later follow-up without a fresh navigation', async () => {
  const first = await search('wrong-composer');
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second question' });
  assert.equal(done.status, 'complete');
  assert.equal(done.markdown, 'Verified second answer.');
  assert.equal(done.conversationId, first.conversationId);
  assert.notEqual(done.turnId, first.turnId);
  assert.equal(done.previousTurnId, first.turnId);
  assert.equal(done.newTurnVerified, true);
  assert.equal(counts.get('/wrong-fresh-search'), undefined, 'the new-search composer must never be selected');
});

async function finishBusyTurn(tabId: string) {
  const client = await CDP({ port: fixture.port, target: tabId });
  try {
    const { result } = await client.Runtime.evaluate({ expression: 'document.querySelector(\'[aria-busy="true"]\').toggleAttribute("aria-busy", false)' });
    assert.equal(result.value, false);
  } finally { await client.close(); }
}

browserTest('polling a pending initial turn that settles on links recovers the answer and its fresh handle', async () => {
  const first = await search('links-only-first-pending', { maxWaitMs: 350 });
  assert.equal(first.status, 'pending');
  assert.equal(counts.get('/ai?q=links-only-first-pending'), 1);
  await finishBusyTurn(first.tabId!);
  const recovered = await search(undefined, { conversationId: first.conversationId });
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.resultKind, 'answer');
  assert.equal(recovered.freshConversation, true);
  assert.match(recovered.markdown, /Recovered AI answer\./);
  assert.doesNotMatch(recovered.markdown, /Example snippet/);
  assert.notEqual(recovered.tabId, first.tabId);
  assert.notEqual(recovered.conversationId, first.conversationId);
  await assertSuperseded(first);
  const cached = await search(undefined, { conversationId: recovered.conversationId });
  assert.equal(cached.tabId, recovered.tabId);
  assert.equal(cached.markdown, recovered.markdown);
  assert.equal(counts.get('/ai?q=links-only-first-pending'), 2);
});

browserTest('a pending links-only retry keeps its budget on resume and starts an explicit follow-up in a fresh tab', async () => {
  const retry = await search('links-only-retry-pending', { maxWaitMs: 650, includeSources: true });
  assert.equal(retry.status, 'pending');
  assert.equal(retry.freshConversation, true);
  assert.equal(counts.get('/ai?q=links-only-retry-pending'), 2);
  await finishBusyTurn(retry.tabId!);
  const links = await search(undefined, { conversationId: retry.conversationId, includeSources: true });
  assert.equal(links.status, 'complete');
  assert.equal(links.resultKind, 'links_only');
  assert.equal(links.freshConversation, true);
  assert.equal(links.tabId, retry.tabId);
  assert.match(links.markdown, /Web results only/i);
  assert.match(links.markdown, /Example snippet number 10\./);
  assert.match(links.markdown, /### Sources[\s\S]*https:\/\/publisher10\.example\//);
  assert.equal(links.sources, 10);
  const cached = await search(undefined, { conversationId: links.conversationId });
  assert.equal(cached.markdown, links.markdown);
  assert.equal(cached.tabId, links.tabId);
  assert.equal(counts.get('/ai?q=links-only-retry-pending'), 2);

  const next = await search(undefined, { conversationId: links.conversationId, followUp: 'Compare A & B?' });
  assert.equal(next.status, 'complete');
  assert.equal(next.resultKind, 'answer');
  assert.notEqual(next.tabId, links.tabId);
  assert.notEqual(next.conversationId, links.conversationId);
  assert.equal(next.freshConversation, true);
  await assertSuperseded(links);
  assert.match(next.markdown, /Completed extension search fixture\./);
  assert.equal(next.followUpMarkdown, next.markdown);
  assert.equal(counts.get('/ai?' + new URLSearchParams({ q: 'Compare A & B?' })), 1);
});

browserTest('paired search preserves question order when the initial search exhausts its fresh retry', async () => {
  const query = 'links-only-pair';
  const followUp = 'Explain the numbered examples.';
  const result = await search(query, { followUp });
  assert.equal(result.status, 'complete');
  assert.equal(result.resultKind, 'answer');
  assert.match(result.markdown, /Example snippet number 10\.[\s\S]*## Follow-up[\s\S]*Completed extension search fixture\./);
  assert.match(result.followUpMarkdown!, /Completed extension search fixture\./);
  assert.equal(counts.get('/ai?q=links-only-pair'), 2);
  assert.equal(counts.get('/ai?' + new URLSearchParams({ q: followUp })), 1);
  const cached = await search(undefined, { conversationId: result.conversationId });
  assert.equal(cached.tabId, result.tabId);
  assert.equal(cached.markdown, result.markdown);
});

browserTest('Ask anything dispatches one same-tab follow-up using the enabled text send button', async () => {
  const first = await search('input-plate-controls');
  assert.equal(first.status, 'complete');
  assert.equal(first.resultKind, 'answer');
  const client = await CDP({ port: fixture.port, target: first.tabId });
  try {
    const question = 'Explain the sources.';
    const follow = await search(undefined, { conversationId: first.conversationId, followUp: question });
    assert.equal(follow.status, 'complete');
    assert.equal(follow.resultKind, 'answer');
    assert.equal(follow.markdown, 'Synthesized response to ' + question);
    assert.equal(follow.conversationId, first.conversationId);
    assert.equal(follow.tabId, first.tabId);
    assert.equal(follow.previousTurnId, first.turnId);
    assert.notEqual(follow.turnId, first.turnId);
    assert.equal(follow.newTurnVerified, true);
    const events = await client.Runtime.evaluate({ expression: '[submittedQuestions, unrelatedEvents, otherDispatches]', returnByValue: true });
    assert.deepEqual(events.result.value, [[question], [], []]);
    assert.equal(counts.get('/ai?q=input-plate-controls'), 1);
  } finally { await client.close(); }
});

browserTest('link lists and synthesized answers quoting the web-results label remain distinguishable', async () => {
  const links = await search('links-list');
  assert.equal(links.resultKind, 'links_only');
  assert.match(links.markdown, /https:\/\/two\.example\//);
  assert.equal(links.sources, 0);
  const citedAnswer = await search('quoted-web-results', { includeSources: true });
  assert.equal(citedAnswer.resultKind, 'answer');
  assert.equal(citedAnswer.freshConversation, undefined);
  assert.match(citedAnswer.markdown, /The new index groups documents by year/);
  assert.match(citedAnswer.markdown, /### Sources/);
  assert.doesNotMatch(citedAnswer.markdown, /Web results only/i);
  assert.equal(counts.get('/ai?q=quoted-web-results'), 1);
});

for (const query of ['unavailable-plate', 'ambiguous-plate', 'disabled-text-plate']) {
  browserTest(`a rejected follow-up retains the completed result and retries exactly once (${query})`, async () => {
    await verifyRejectedFollowUp(query);
  });
}

async function verifyRejectedFollowUp(query: string) {
  const first = await search(query);
  const conversationId = first.conversationId;
  const question = 'Compare the sources.';
  await assert.rejects(search(undefined, { conversationId, followUp: question }), (error: any) => {
    assert.equal(error.code, 'FOLLOWUP_COMPOSER_UNAVAILABLE');
    assert.equal(error.conversationId, conversationId);
    assert(error.message.includes(conversationId));
    return true;
  });
  const client = await CDP({ port: fixture.port, target: first.tabId });
  try {
    // Make precisely one input and send control available before the handle-only read.
    const repaired = await client.Runtime.evaluate({ expression: `
      document.querySelector('[data-xid="aim-mars-input-plate"]').hidden = false;
      document.querySelector('#extra-send')?.remove();
      document.querySelector('[data-xid="input-plate-send-button"]')?.removeAttribute('data-blocked');
      document.querySelector('[data-xid="aim-mars-input-plate"] textarea').value
    `, returnByValue: true });
    assert.equal(repaired.result.value, 'Saved local draft.');
    const cached = await search(undefined, { conversationId });
    assert.deepEqual(cached, { ...first, elapsedMs: cached.elapsedMs });
    const afterRead = await client.Runtime.evaluate({ expression: '[submittedQuestions, unrelatedEvents, otherDispatches]', returnByValue: true });
    assert.deepEqual(afterRead.result.value, [[], [], []]);
    const retry = await search(undefined, { conversationId, followUp: question });
    assert.equal(retry.status, 'complete');
    assert.equal(retry.conversationId, conversationId);
    assert.equal(retry.tabId, first.tabId);
    assert.equal(retry.previousTurnId, first.turnId);
    assert.equal(retry.markdown, 'Synthesized response to ' + question);
    const events = await client.Runtime.evaluate({ expression: '[submittedQuestions, unrelatedEvents, otherDispatches]', returnByValue: true });
    assert.deepEqual(events.result.value, [[question], [], []]);
    assert.equal(counts.get('/ai?q=' + query), 1);
  } finally { await client.close(); }
}

browserTest('a rejected paired follow-up exposes the handle for the completed first turn', async () => {
  let conversationId: string | undefined;
  await assert.rejects(search('unavailable-pair', { followUp: 'Explain the sources.' }), (error: any) => {
    assert.equal(error.code, 'FOLLOWUP_COMPOSER_UNAVAILABLE');
    assert.equal(typeof error.conversationId, 'string');
    conversationId = error.conversationId;
    assert(error.message.includes(conversationId));
    return true;
  });
  const cached = await search(undefined, { conversationId });
  assert.equal(cached.conversationId, conversationId);
  assert.equal(cached.status, 'complete');
  assert.equal(cached.resultKind, 'answer');
  assert.equal(cached.markdown, 'Initial generated answer.');
  assert.equal(cached.followUpMarkdown, undefined);
  assert.equal(counts.get('/ai?q=unavailable-pair'), 1);
});

browserTest('retained panel returns distinct answers and sources for repeated identical follow-ups', async () => {
  const first = await search('retained-repeat', { includeSources: true });
  assert.equal(first.status, 'complete');
  assert.match(first.markdown, /Original answer\./);
  assert.match(first.markdown, /original\.example/);
  const client = await CDP({ port: fixture.port, target: first.tabId });
  try {
    const question = 'Explain which source applies.';
    const turnIds = new Set([first.turnId]);
    let previous = first;
    for (const number of [1, 2]) {
      const reply = await search(undefined, { conversationId: first.conversationId, followUp: question, includeSources: true });
      assert.equal(reply.status, 'complete');
      assert.equal(reply.resultKind, 'answer');
      assert.equal(reply.newTurnVerified, true);
      assert.equal(reply.previousTurnId, previous.turnId);
      assert(reply.turnId && !turnIds.has(reply.turnId));
      turnIds.add(reply.turnId);
      assert.equal(reply.conversationId, first.conversationId);
      assert.equal(reply.tabId, first.tabId);
      const [answer, sources] = reply.markdown.split('### Sources');
      assert.equal(answer.trim(), 'Reply number ' + number + '.');
      assert(sources.includes('https://reply' + number + '.example/'));
      assert.doesNotMatch(sources, /original\.example/);
      if (number === 2) assert.doesNotMatch(sources, /reply1\.example/);
      assert.equal(reply.sources, 1);
      previous = reply;
    }
    const state = await client.Runtime.evaluate({ expression: '[questions, panel.isConnected, original.parentElement === panel, panel.children.length]', returnByValue: true });
    assert.deepEqual(state.result.value, [[question, question], true, true, 3]);
    assert.equal(counts.get('/ai?q=retained-repeat'), 1);
  } finally { await client.close(); }
});

browserTest('a verified links-only follow-up retries the submitted question in a fresh conversation', async () => {
  const first = await search('retained-links', { includeSources: true });
  assert.equal(first.status, 'complete');
  assert.equal(first.resultKind, 'answer');
  assert.match(first.markdown, /Original answer\./);
  assert.match(first.markdown, /### Sources[\s\S]*https:\/\/original\.example\//);
  const reply = await search(undefined, { conversationId: first.conversationId, followUp: 'Find more sources.', includeSources: true });
  assert.equal(reply.status, 'complete');
  assert.equal(reply.resultKind, 'answer');
  assert.notEqual(reply.conversationId, first.conversationId);
  assert.notEqual(reply.tabId, first.tabId);
  assert.equal(reply.freshConversation, true);
  assert.equal(reply.newTurnVerified, undefined);
  assert.equal(reply.previousTurnId, undefined);
  await assertSuperseded(first);
  assert.match(reply.markdown, /A fresh synthesis of the sources\./);
  assert.match(reply.markdown, /### Sources[\s\S]*https:\/\/fresh\.example\//);
  assert.equal(reply.followUpMarkdown, reply.markdown);
  assert.doesNotMatch(reply.markdown, /original\.example|reply1\.example/);
  assert.equal(reply.sources, 1);
  assert.equal(counts.get('/ai?q=retained-links'), 1);
  assert.equal(counts.get('/followup-event?q=Find+more+sources.'), 1);
  assert.equal(counts.get('/ai?q=Find+more+sources.'), 1);
});

browserTest('retained panel resumes by handle after the question appears before the answer', async () => {
  const first = await search('retained-resume');
  const question = 'Which example fits?';
  const pending = await search(undefined, { conversationId: first.conversationId, followUp: question, maxWaitMs: 300 });
  assert.equal(pending.status, 'pending');
  assert.doesNotMatch(pending.markdown, /Partial follow-up|Which example fits/);
  const client = await CDP({ port: fixture.port, target: first.tabId });
  try {
    const finished = await client.Runtime.evaluate({ expression: 'window.finishReply()' });
    assert.equal(finished.exceptionDetails, undefined);
    const reply = await search(undefined, { conversationId: pending.conversationId });
    assert.equal(reply.status, 'complete');
    assert.equal(reply.markdown, 'Reply number 1.');
    assert.equal(reply.tabId, first.tabId);
    assert.equal(reply.conversationId, first.conversationId);
    assert.equal(reply.previousTurnId, first.turnId);
    assert.equal(reply.newTurnVerified, true);
    const dispatched = await client.Runtime.evaluate({ expression: 'questions', returnByValue: true });
    assert.deepEqual(dispatched.result.value, [question]);
  } finally { await client.close(); }
});

for (const mode of ['wrong', 'hidden', 'old', 'split']) {
  browserTest(`retained panel requires an exact visible question and its answer in one new child (${mode})`, async () => {
    const first = await search('retained-' + mode);
    const pending = await search(undefined, { conversationId: first.conversationId, followUp: 'Which example fits?', maxWaitMs: 350 });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.newTurnVerified, undefined);
    assert.match(pending.markdown, /Original answer\./);
    assert.doesNotMatch(pending.markdown, /Reply number|Partial follow-up/);
  });
}

browserTest('mutating the previous answer cannot certify a follow-up', async () => {
  const first = await search('changed-old');
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second question' });
  assert.equal(done.status, 'complete');
  assert.equal(done.markdown, 'Verified second answer.');
  assert(done.elapsedMs >= 700);
});

browserTest('hidden response roots cannot replace the visible current answer', async () => {
  const done = await search('hidden-tail');
  assert.equal(done.markdown, 'Visible current answer.');
});

browserTest('follow-up sources belong to its verified turn', async () => {
  const first = await search('sources', { includeSources: true });
  assert.match(first.markdown, /https:\/\/first.example/);
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second question', includeSources: true });
  assert.match(done.markdown, /https:\/\/second.example/);
  assert.doesNotMatch(done.markdown, /https:\/\/first.example/);
  assert.equal(done.sources, 1);
});

browserTest('foreign handle rejection cannot close the owning chat conversation', async () => {
  const first = await search('short');
  await assert.rejects(search(undefined as any, { conversationId: first.conversationId, ownerId: 'another-owner' }), error => (error as any).code === 'CONVERSATION_OWNER_MISMATCH');
  assert((await CDP.List({ port: fixture.port })).some((tab: any) => tab.id === first.tabId));
  const own = await search(undefined as any, { conversationId: first.conversationId });
  assert.equal(own.markdown, 'Paris.');
});

browserTest('a manually closed pending tab fails explicitly instead of starting a new search', async () => {
  const pending = await search('resume', { maxWaitMs: 200 });
  const navigations = counts.get('/ai?q=resume');
  await CDP.Close({ port: fixture.port, id: pending.tabId });
  await assert.rejects(search(undefined as any, { conversationId: pending.conversationId }), error => (error as any).code === 'CONVERSATION_TAB_MISSING');
  assert.equal(counts.get('/ai?q=resume'), navigations);
});

browserTest('expired conversations fail explicitly and release their tabs', async () => {
  const first = await search('short', { conversationTtlMs: 40 });
  await delay(150);
  await assert.rejects(search(undefined as any, { conversationId: first.conversationId }), error => (error as any).code === 'CONVERSATION_EXPIRED');
  assert(!(await CDP.List({ port: fixture.port })).some((tab: any) => tab.id === first.tabId));
});

browserTest('same-question concurrent calls have separate owned handles and tabs', async () => {
  const [one, two] = await Promise.all([search('resume', { maxWaitMs: 200 }), search('resume', { maxWaitMs: 200 })]);
  assert.notEqual(one.conversationId, two.conversationId);
  assert.notEqual(one.tabId, two.tabId);
  assert.equal(one.status, 'pending'); assert.equal(two.status, 'pending');
  const done = await search(undefined as any, { conversationId: one.conversationId });
  assert.equal(done.tabId, one.tabId);
  assert((await CDP.List({ port: fixture.port })).some((tab: any) => tab.id === two.tabId));
});

browserTest('a second call cannot claim a busy handle or close its active tab', async () => {
  const pending = await search('resume', { maxWaitMs: 200 });
  let busy: Promise<any> | undefined;
  const first = search(undefined as any, { conversationId: pending.conversationId, onProgress: (phase: string) => {
    if (phase === 'Resuming existing AI mode tab') busy = assert.rejects(search(undefined as any, { conversationId: pending.conversationId }), error => (error as any).code === 'CONVERSATION_BUSY');
  } });
  while (!busy) await delay(5);
  await busy;
  assert.equal((await first).status, 'complete');
});

browserTest('cancellation during source extraction cannot return complete', async () => {
  const before = new Set((await CDP.List({ port: fixture.port })).map((tab: any) => tab.id));
  const controller = new AbortController();
  await assert.rejects(search('short', { includeSources: true, signal: controller.signal, onProgress: (phase: string) => {
    if (phase === 'Extracting sources') controller.abort();
  } }), /abort/i);
  assert.deepEqual(new Set((await CDP.List({ port: fixture.port })).map((tab: any) => tab.id)), before);
});

browserTest('concurrent starts reserve capacity before creating tabs', async () => {
  await disposeAimodeConversations();
  const [one, two] = await Promise.allSettled([search('resume', { maxWaitMs: 200, maxConversations: 1 }), search('resume', { maxWaitMs: 200, maxConversations: 1 })]);
  assert.equal([one, two].filter(value => value.status === 'fulfilled').length, 1);
  const rejected = [one, two].find(value => value.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.code, 'CONVERSATION_LIMIT');
  await disposeAimodeConversations();
});

browserTest('cancelling fetch closes its owned browser work promptly', async () => {
  const before = new Set((await CDP.List({ port: fixture.port })).map((tab: any) => tab.id));
  const controller = new AbortController();
  await assert.rejects(fetchPageHtml({ url: `${fixture.origin}/forever`, port: fixture.port, timeoutMs: 4000, signal: controller.signal,
    onProgress: (phase: string) => { if (phase === 'Waiting for page to settle') later(30, () => controller.abort()); }
  }), /abort/i);
  assert.deepEqual(new Set((await CDP.List({ port: fixture.port })).map((tab: any) => tab.id)), before);
});

browserTest('an old hidden global source panel becoming visible is not new citation evidence', async () => {
  const first = await search('hidden-reused-sources', { includeSources: true });
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second', includeSources: true });
  assert.equal(done.status, 'complete');
  assert.equal(done.sources, 0);
  assert.doesNotMatch(done.markdown, /stale.example|Stale first source/);
});

browserTest('an owned reused source panel waits for changed source contents', async () => {
  const first = await search('delayed-controlled-sources', { includeSources: true });
  const done = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second', includeSources: true });
  assert.equal(done.status, 'complete');
  assert.equal(done.sources, 1);
  assert.match(done.markdown, /current.example/);
  assert.doesNotMatch(done.markdown, /stale.example/);
  assert(done.elapsedMs >= 600);
});

browserTest('pending old-turn mutations and added answer sections are not presented as follow-up text', async () => {
  for (const query of ['old-only', 'section-only']) {
    const first = await search(query);
    const pending = await search(undefined as any, { conversationId: first.conversationId, followUp: 'Second', maxWaitMs: 300 });
    assert.equal(pending.status, 'pending');
    assert.doesNotMatch(pending.markdown, /Mutated old response|Extra old-answer section/);
    assert.match(pending.markdown, /Original complete answer/);
    await search(undefined as any, { conversationId: pending.conversationId, closeConversation: true });
  }
});
