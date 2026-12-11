import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRankedResults, searchRankedWeb } from "../web-search/ranked-search.ts";
import type { fetchPublicResource } from "../web-search/public-page.ts";
import { htmlDocument } from "../web-search/web-document.ts";

const fetchResource: typeof fetchPublicResource = async ({ url }) => {
  const entries = [1, 2, 3, 4].map(i =>
    `<item><title>Arboretum autumn colors ${i}</title><link>https://index.example/${i}</link><description>Index snippet ${i}</description></item>`,
  );
  const body = Buffer.from(`<rss><channel>${entries.join("")}</channel></rss>`);
  return { body, finalUrl: url, contentType: "application/xml", mediaType: "application/xml", elapsedMs: 0 };
};

test("readTop uses relevant source prose and keeps its redirect attribution", async () => {
  const unrelated = (i: number) =>
    `<p>Entry ${i} catalogs the collection by year and source. The term colors refers to a display legend.</p>`;
  const html = `<!doctype html><html><head><title>Collections</title>
      <meta name="description" content="Catalog metadata for autumn colors."></head>
    <body><main><article>
      <p>We use cookies to personalize your experience.</p>
      <table class="infobox"><tr><th>Display type</th><td>Infobox display value</td></tr></table>
      ${Array.from({ length: 42 }, (_, i) => unrelated(i)).join("")}
      <h2>Seasonal research</h2>
      <p>At the arboretum, the researchers measured autumn colors across six species.
      The same observers returned each week to compare their notes.</p>
      <h2>References</h2>
      <p>Reference directory entry for autumn colors.</p>
    </article></main></body></html>`;
  const result = await searchRankedWeb({ query: "autumn colors", readTop: 1 }, {
    fetchResource,
    read: async ({ url }) => ({
      page: await htmlDocument(url, { finalUrl: "https://archive.example/collections", html }),
      elapsedMs: 0,
    }),
  });
  const [first, second] = result.results;
  assert.equal(first.url, "https://index.example/1");
  assert.equal(first.snippet, "Index snippet 1");
  assert.equal(second.evidence, undefined);
  assert.ok(first.evidence && "excerpt" in first.evidence);
  assert.equal(first.evidence.url, "https://archive.example/collections");
  assert.match(first.evidence.excerpt, /measured autumn colors across six species/);
  assert.match(first.evidence.excerpt, /returned each week to compare their notes/);
  assert.doesNotMatch(first.evidence.excerpt, /metadata|infobox|cookies|reference directory/i);
  assert.match(formatRankedResults(result), /Source excerpt from <https:\/\/archive\.example\/collections>/);
});

test("readTop shares an output budget across sources and preserves surrogate pairs at the cap", async () => {
  const readUrls: string[] = [];
  const text = `${"x".repeat(1598)}🌳${"y".repeat(599)}🌿${"z".repeat(4000)}`;
  const result = await searchRankedWeb({ query: "arboretum", readTop: 3 }, {
    fetchResource,
    read: async ({ url }) => {
      readUrls.push(url);
      return {
        page: { url, finalUrl: url, title: "", markdown: text, contentType: "text/plain", usedReadability: false },
        elapsedMs: 0,
      };
    },
  });
  assert.deepEqual(readUrls, ["https://index.example/1", "https://index.example/2", "https://index.example/3"]);
  assert.deepEqual(result.results.map(hit => hit.rank), [1, 2, 3, 4]);
  const excerpts = result.results.flatMap(hit => hit.evidence && "excerpt" in hit.evidence ? [hit.evidence.excerpt] : []);
  assert.equal(excerpts.length, 3);
  assert.ok(excerpts.reduce((sum, excerpt) => sum + excerpt.length, 0) <= 4800);
  for (const excerpt of excerpts) {
    assert.ok(excerpt.length >= 1599 && excerpt.length <= 2200);
    assert.ok(excerpt.isWellFormed());
    assert.ok(excerpt.endsWith("…"));
  }
  assert.equal(result.results[3].evidence, undefined);

  const one = await searchRankedWeb({ query: "arboretum", readTop: 1 }, {
    fetchResource,
    read: async ({ url }) => ({
      page: { url, finalUrl: url, title: "", markdown: text, contentType: "text/plain", usedReadability: false },
      elapsedMs: 0,
    }),
  });
  const evidence = one.results[0].evidence;
  assert.ok(evidence && "excerpt" in evidence);
  assert.equal(evidence.excerpt.length, 2200);
});
