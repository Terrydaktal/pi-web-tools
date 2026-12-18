import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { PageMonitor, waitForContent } from '../web-tools/page-loading.ts';

const searchPage = 'https://www.bing.com/search?q=library+hours';
const relatedSearches = 'https://www.bing.com/asyncBOPMRS';
const results = 'https://www.bing.com/results';

function monitorMainFrame(client: EventEmitter) {
  const monitor = new PageMonitor(client);
  client.emit('Page.frameNavigated', { frame: { id: 'main' } });
  return monitor;
}

function request(client: EventEmitter, type: string, url: string, fields: Record<string, unknown> = {}) {
  client.emit('Network.requestWillBeSent', {
    requestId: 'request', frameId: 'main', documentURL: searchPage, type, request: { url }, ...fields,
  });
}

test('Bing related searches are optional only for XHR and Fetch on its search results page', t => {
  const client = new EventEmitter();
  const monitor = monitorMainFrame(client);
  t.after(() => monitor.dispose());

  for (const [type, url, documentURL, pending] of [
    ['XHR', relatedSearches, searchPage, 0],
    ['Fetch', relatedSearches + '?page=2', 'https://www.bing.com/search/?q=library#results', 0],
    ['XHR', relatedSearches, 'https://www.bing.com/maps', 1],
    ['XHR', relatedSearches, 'https://www.bing.com/search/library', 1],
    ['XHR', relatedSearches, 'https://www.bing.com/searching', 1],
    ['Fetch', relatedSearches, 'https://www.bing.com.example/search', 1],
    ['Fetch', relatedSearches, undefined, 1],
    ['XHR', 'https://www.bing.com.example/asyncBOPMRS', searchPage, 1],
    ['XHR', 'http://www.bing.com/asyncBOPMRS', searchPage, 1],
    ['XHR', relatedSearches + '/details', searchPage, 1],
    ['XHR', results + '?next=/asyncBOPMRS', searchPage, 1],
    ['Document', relatedSearches, searchPage, 1],
    ['Script', relatedSearches, searchPage, 1],
    ['Stylesheet', relatedSearches, searchPage, 1],
  ] as const) {
    request(client, type, url, { documentURL });
    assert.equal(monitor.pendingRequests, pending, `${type} ${url} requested by ${documentURL}`);
    client.emit('Network.loadingFinished', { requestId: 'request' });
  }
});

test('redirects between required results and optional related searches reclassify the same request ID', t => {
  const client = new EventEmitter();
  const monitor = monitorMainFrame(client);
  t.after(() => monitor.dispose());

  request(client, 'Fetch', results);
  assert.equal(monitor.pendingRequests, 1);
  request(client, 'Fetch', relatedSearches, { redirectResponse: { url: results, status: 302 } });
  assert.equal(monitor.pendingRequests, 0);
  request(client, 'Fetch', results, { redirectResponse: { url: relatedSearches, status: 302 } });
  assert.equal(monitor.pendingRequests, 1);
  client.emit('Network.loadingFinished', { requestId: 'request' });
  assert.equal(monitor.pendingRequests, 0);
});

test('fetch waits for delayed results and returns them while the related-search XHR stays open', async t => {
  const client = new EventEmitter();
  const monitor = monitorMainFrame(client);
  t.after(() => monitor.dispose());
  request(client, 'XHR', relatedSearches, { requestId: 'optional' });
  request(client, 'Fetch', results, { requestId: 'required' });

  let polls = 0;
  Object.assign(client, { Runtime: { evaluate: async () => {
    // Deliver the content-bearing response after the already readable page was sampled twice.
    polls++;
    if (polls === 3) client.emit('Network.loadingFinished', { requestId: 'required' });
    return { result: { value: {
      url: searchPage, hasBody: true, readyState: 'complete', busy: false, busyText: '', issue: null,
      text: polls < 3 ? 'Library branch directory' : 'Library branch directory: Sunday hours 10 am to 4 pm',
      answerCount: 0,
    } } };
  } } });

  const snapshot = await waitForContent(monitor, { timeoutMs: 500, stableMs: 0, pollIntervalMs: 5 });
  assert.equal(snapshot.text, 'Library branch directory: Sunday hours 10 am to 4 pm');
});

test('explicit AI completion requires consecutive matching samples without busy UI, errors or pending content', async t => {
  const client = new EventEmitter();
  const monitor = monitorMainFrame(client);
  t.after(() => monitor.dispose());
  const answer = {
    url: 'https://www.google.com/search?udm=50', readyState: 'complete', hasBody: true,
    turnId: 'turn', text: '42', answerCount: 1, busy: false, busyText: '', issue: null,
    readyFooterId: 'actions', readyAnnouncementId: 'ready',
  };
  const samples = [
    { ...answer, text: '4' }, answer,
    { ...answer, busy: true }, answer,
    { ...answer, issue: { kind: 'error', detail: 'Temporary error' } }, answer,
    { ...answer, readyFooterId: 'replaced' }, answer,
    { ...answer, readyAnnouncementId: 'replaced' }, answer,
  ];
  let polls = 0;
  monitor.snapshot = async () => {
    const index = polls++;
    if (index === samples.length) request(client, 'Fetch', answer.url, { documentURL: answer.url });
    if (index === samples.length + 2) client.emit('Network.loadingFinished', { requestId: 'request' });
    return samples[index] ?? answer;
  };
  const result = await waitForContent(monitor, { selectors: ['[data-xid="VpUvz"]'], timeoutMs: 1000, stableMs: 5000, pollIntervalMs: 5 });
  assert.equal(result.text, '42');
  assert.equal(polls, samples.length + 4, 'two in-flight samples and two idle confirmations');
});
