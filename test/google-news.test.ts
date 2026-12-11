import assert from "node:assert/strict";
import { test } from "node:test";
import { searchGoogleNews } from "../web-search/google-news.ts";
import type { fetchPublicResource } from "../web-search/public-page.ts";

test("Google News sends historical bounds and keeps the article link distinct from the publisher URL", async () => {
  const article = "https://news.google.com/rss/articles/opaque?oc=5";
  const signal = new AbortController().signal;
  const fetchResource: typeof fetchPublicResource = async options => {
    const endpoint = new URL(options.url);
    assert.equal(endpoint.origin + endpoint.pathname, "https://news.google.com/rss/search");
    assert.equal(endpoint.searchParams.get("q"), "Voyager site:bbc.co.uk after:2013-09-12 before:2013-09-13");
    assert.equal(options.signal, signal);
    assert.equal(options.timeoutMs, 5000);
    const body = Buffer.from(`<rss><channel>
      <item><title>Missing link</title></item>
      <item><title>Voyager reaches interstellar space - BBC</title><link>${article}</link>
      <pubDate>Thu, 12 Sep 2013 07:00:00 GMT</pubDate><source url="https://www.bbc.co.uk">BBC</source></item>
      </channel></rss>`);
    return { body, contentType: "application/rss+xml", mediaType: "application/rss+xml", finalUrl: options.url, elapsedMs: 0 };
  };
  const results = await searchGoogleNews({
    query: "Voyager", site: "bbc.co.uk", since: "2013-09-12", until: "2013-09-12", signal, timeoutMs: 5000,
  }, fetchResource);
  assert.deepEqual(results, [{
    rank: 2, title: "Voyager reaches interstellar space - BBC", url: article, date: "2013-09-12T07:00:00.000Z",
    publisher: "BBC", sourceUrl: "https://www.bbc.co.uk/",
  }]);
});
