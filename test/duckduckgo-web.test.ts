import assert from "node:assert/strict";
import { test } from "node:test";
import { searchDuckDuckGoWeb } from "../web-search/duckduckgo-web.ts";
import type { fetchPublicResource } from "../web-search/public-page.ts";

function response(text: string, url: string) {
  return { body: Buffer.from(text), contentType: "text/html", mediaType: "text/html", finalUrl: url, elapsedMs: 0 };
}

const options = {
  query: 'service worker "background sync" site:web.dev',
  signal: new AbortController().signal,
  timeoutMs: 3000,
};

test("DuckDuckGo Lite preserves the full query and extracts ranked source metadata", async () => {
  const fetchResource: typeof fetchPublicResource = async ({ url, signal, timeoutMs }) => {
    assert.equal(new URL(url).searchParams.get("q"), options.query);
    assert.equal(signal, options.signal);
    assert.equal(timeoutMs, options.timeoutMs);
    return response(`<table>
      <tr><td><a class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fweb.dev%2Fsync%3Fv%3D1&amp;rut=opaque">Background sync</a></td></tr>
      <tr><td class="result-snippet">Sync data when connectivity returns.</td></tr>
      <tr><td><time datetime="2025-01-07">7 January</time></td></tr>
      <tr><td><a class="result-link" href="javascript:alert(1)">Unusable</a></td></tr>
      <tr><td><a class="result-link" href="https://web.dev/service-workers">Service workers</a></td></tr>
      <tr><td class="result-snippet">Service worker lifecycle.</td></tr>
      <tr><td>2 days ago <time datetime="2025-02-30">Invalid date</time></td></tr>
    </table>`, url);
  };
  assert.deepEqual(await searchDuckDuckGoWeb(options, fetchResource), [
    {
      rank: 1, title: "Background sync", url: "https://web.dev/sync?v=1",
      snippet: "Sync data when connectivity returns.", date: "2025-01-07T00:00:00.000Z",
    },
    {
      rank: 3, title: "Service workers", url: "https://web.dev/service-workers",
      snippet: "Service worker lifecycle.", date: undefined,
    },
  ]);
});

test("DuckDuckGo Lite distinguishes a verification page from a no-results page", async () => {
  const fetchChallenge: typeof fetchPublicResource = async ({ url }) =>
    response('<form id="challenge-form" action="//duckduckgo.com/anomaly.js"></form>', url);
  const fetchEmpty: typeof fetchPublicResource = async ({ url }) =>
    response('<div class="no-results">No results found.</div>', url);
  const fetchUnexpected: typeof fetchPublicResource = async ({ url }) =>
    response('<html><body>Temporary provider failure</body></html>', url);

  await assert.rejects(searchDuckDuckGoWeb(options, fetchChallenge), /requires verification/);
  assert.deepEqual(await searchDuckDuckGoWeb(options, fetchEmpty), []);
  await assert.rejects(searchDuckDuckGoWeb(options, fetchUnexpected), /unrecognized web search page/);
});
