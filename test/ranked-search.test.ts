import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRankedResults, searchRankedWeb } from "../web-search/ranked-search.ts";
import { fetchPublicResource, PublicHttpError } from "../web-search/public-page.ts";
import { searchScholarly } from "../web-search/scholarly-search.ts";

function resource(text: string, url: string, mediaType = "application/xml") {
  return { body: Buffer.from(text), contentType: mediaType, mediaType, finalUrl: url, elapsedMs: 0 };
}

test("ranked results enforce domain and date bounds and include separately attributed source excerpts", async () => {
  const feed = `<rss><channel>
    <item><title>Similar domain</title><link>https://publisher.test.evil.example/story</link><pubDate>Tue, 07 Jan 2025 12:00:00 GMT</pubDate></item>
    <item><title>Old story</title><link>https://publisher.test/old</link><pubDate>Mon, 06 Jan 2025 12:00:00 GMT</pubDate></item>
    <item><title>Story</title><link>https://www.bing.com/news/apiclick.aspx?url=https%3A%2F%2Fnews.publisher.test%2Fstory</link>
    <pubDate>Tue, 07 Jan 2025 12:00:00 GMT</pubDate><description>Index snippet</description></item>
    <item><title>Undated story</title><link>https://publisher.test/undated</link></item>
  </channel></rss>`;
  const fetchResource: typeof fetchPublicResource = async ({ url }) => {
    const endpoint = new URL(url);
    if (endpoint.hostname === "news.google.com") return resource("<rss><channel></channel></rss>", url);
    assert.equal(endpoint.pathname, "/news/search");
    assert.equal(endpoint.searchParams.get("q"), "story site:publisher.test");
    return resource(feed, url);
  };
  const { results, ...result } = await searchRankedWeb({
    query: "story", kind: "news", site: "publisher.test", since: "2025-01-07", until: "2025-01-07", readTop: 1,
  }, {
    fetchResource,
    read: async ({ url }) => ({
      page: { url, finalUrl: url, title: "Story", markdown: "Direct evidence from the source.", usedReadability: true },
      elapsedMs: 1,
    }),
  });
  assert.equal(results.length, 1);
  assert.equal(results[0].rank, 1);
  assert.equal(results[0].providerRank, 3);
  assert.deepEqual(results[0].evidence, {
    url: "https://news.publisher.test/story", excerpt: "Direct evidence from the source.",
  });
  const text = formatRankedResults({ ...result, results });
  assert.match(text, /Index snippet/);
  assert.match(text, /Source excerpt from <https:\/\/news\.publisher\.test\/story>/);
});

test("ranked images retain both the source page and the image URL", async () => {
  const image = {
    t: "Mountain", purl: "https://photos.example/mountain", murl: "https://cdn.example/image.jpg", turl: "https://cdn.example/thumb.jpg",
  };
  const fetchResource: typeof fetchPublicResource = async ({ url }) =>
    resource(`<a class="iusc" m='${JSON.stringify(image)}'></a>`, url, "text/html");
  const { results } = await searchRankedWeb({ query: "mountain", kind: "images", site: "photos.example" }, { fetchResource });
  assert.equal(results[0].url, image.purl);
  assert.equal(results[0].imageUrl, image.murl);
  assert.equal(results[0].thumbnailUrl, image.turl);
  await assert.rejects(searchRankedWeb({ query: "mountain", kind: "images", since: "2025-01-07" }, { fetchResource }), /Date filters/);
});

test("web search rejects one-term matches and keeps independent terms outside quoted phrases", async () => {
  const feed = `<rss><channel>
    <item><title>Cache invalidation across browsers</title><link>https://example.com/cache</link></item>
    <item><title>Chromium release notes</title><link>https://example.com/chromium</link></item>
  </channel></rss>`;
  const fetchResource: typeof fetchPublicResource = async ({ url }) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.searchParams.get("q"), '"Cache invalidation" Chromium');
    if (endpoint.hostname === "www.bing.com") return resource(feed, url);
    assert.equal(endpoint.hostname, "lite.duckduckgo.com");
    return resource('<table><tr><td><a class="result-link" href="https://docs.example/caches">Chromium cache invalidation</a></td></tr></table>', url, "text/html");
  };
  const { results, provider } = await searchRankedWeb({ query: '"Cache invalidation" Chromium' }, { fetchResource });
  assert.equal(provider, "duckduckgo");
  assert.deepEqual(results.map(result => result.url), ["https://docs.example/caches"]);
});

test("scoped news submits site and date operators and verifies dates and publisher domains", async () => {
  const item = (day: string, publisher: string, id: string) =>
    `<item><title>Space telescope coverage ${id}</title><link>https://news.google.com/rss/articles/${id}</link>
      <pubDate>2013-12-${day}T12:00:00Z</pubDate><source url="${publisher}">Publisher</source></item>`;
  const feed = `<rss><channel>${item("15", "https://publisher.test/", "outside")}
    ${item("14", "https://publisher.test.other.example/", "wrong-publisher")}
    ${item("14", "https://publisher.test/", "correct")}</channel></rss>`;
  const result = await searchRankedWeb({
    kind: "news", query: "space telescope", site: "www.publisher.test",
    since: "2013-12-14", until: "2013-12-14", readTop: 1,
  }, {
    fetchResource: async ({ url }) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.hostname, "news.google.com");
      assert.equal(endpoint.searchParams.get("q"), "space telescope site:publisher.test after:2013-12-14 before:2013-12-15");
      return resource(feed, url);
    },
    read: async ({ url }) => ({
      page: { url, finalUrl: url, usedReadability: true, title: "Google News", markdown: "Google intermediary text" },
      elapsedMs: 0,
    }),
  });
  assert.equal(result.provider, "google-news");
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].rank, 1);
  assert.equal(result.results[0].providerRank, 3);
  assert.equal(result.results[0].sourceUrl, "https://publisher.test/");
  const text = formatRankedResults(result);
  assert.match(text, /Article via Google News/);
  assert.match(text, /Google News did not redirect to the publisher's article/);
  assert.doesNotMatch(text, /Google intermediary text/);
});

test("images fall back to Openverse after unrelated Bing results", async () => {
  const bing = { t: "ASCII drawing tutorials", purl: "https://photos.example/tutorial", murl: "https://cdn.example/tutorial.jpg" };
  const fallback = { title: "Lake District reservoir", foreign_landing_url: "https://photos.example/reservoir", url: "https://cdn.example/reservoir.jpg" };
  const result = await searchRankedWeb({ query: "Lake District reservoir", kind: "images" }, {
    fetchResource: async ({ url }) => {
      if (new URL(url).hostname === "www.bing.com") {
        return resource(`<a class="iusc" m='${JSON.stringify(bing)}'></a>`, url, "text/html");
      }
      assert.equal(new URL(url).hostname, "api.openverse.org");
      return resource(JSON.stringify({ results: [fallback] }), url, "application/json");
    },
  });
  assert.equal(result.provider, "openverse");
  assert.equal(result.results[0].imageUrl, fallback.url);
});

test("image search keeps a matching subject in a short caption and ranks stronger overlaps first", async () => {
  const titles = [
    "Avery Morgan",
    "Restoration symposium greenhouse",
    "Avery Morgan at the greenhouse restoration symposium",
    "Avery portrait",
  ];
  const result = await searchRankedWeb({
    query: "Avery Morgan restoration symposium greenhouse photograph", kind: "images", limit: 2,
  }, {
    fetchResource: async ({ url }) => {
      if (new URL(url).hostname === "api.openverse.org") return resource('{"results":[]}', url, "application/json");
      const page = titles.map((t, index) => {
        const image = { t, purl: `https://photos.example/${index}`, murl: `https://cdn.example/${index}.jpg` };
        return `<a class="iusc" m='${JSON.stringify(image)}'></a>`;
      }).join("");
      return resource(page, url, "text/html");
    },
  });
  assert.deepEqual(result.results.map(({ title, providerRank }) => [title, providerRank]), [[titles[2], 3], [titles[0], 1]]);
});

test("weak image hits give Openverse a chance to return stronger matches", async () => {
  const bing = { t: "Avery Morgan", purl: "https://photos.example/portrait", murl: "https://cdn.example/portrait.jpg" };
  const fallback = {
    title: "Avery Morgan at the greenhouse restoration symposium",
    foreign_landing_url: "https://photos.example/symposium", url: "https://cdn.example/symposium.jpg",
  };
  const result = await searchRankedWeb({
    query: "Avery Morgan restoration symposium greenhouse", kind: "images", limit: 1,
  }, {
    fetchResource: async ({ url }) => new URL(url).hostname === "www.bing.com"
      ? resource(`<a class="iusc" m='${JSON.stringify(bing)}'></a>`, url, "text/html")
      : resource(JSON.stringify({ results: [fallback] }), url, "application/json"),
  });
  assert.equal(result.provider, "openverse");
  assert.equal(result.results[0].imageUrl, fallback.url);
});

test("empty image searches name all providers that completed and distinguish a provider error", async () => {
  for (const failed of [false, true]) {
    const result = await searchRankedWeb({ query: "greenhouse", kind: "images" }, {
      fetchResource: async ({ url }) => {
        if (new URL(url).hostname === "www.bing.com") {
          const decoy = { t: "Avery portrait", purl: "https://photos.example/portrait", murl: "https://cdn.example/portrait.jpg" };
          return resource(`<a class="iusc" m='${JSON.stringify(decoy)}'></a>`, url, "text/html");
        }
        if (failed) throw new PublicHttpError(429);
        return resource('{"results":[]}', url, "application/json");
      },
    });
    assert.deepEqual(result.results, []);
    assert.deepEqual(result.emptyProviders, failed ? ["bing"] : ["bing", "openverse"]);
    const text = formatRankedResults(result);
    if (failed) {
      assert.match(text, /Bing returned no matching results/);
      assert.match(text, /openverse: .*HTTP 429/);
    } else {
      assert.match(text, /Bing and Openverse returned no matching results/);
    }
  }
});

test("scholarly providers expose publication fields, abstracts, and primary links", async () => {
  const queries: string[] = [];
  const arxivFeed = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://arxiv.org/abs/1234.56789v1</id>
    <title>A preprint</title><summary>A technical abstract.</summary><published>2025-01-07T12:00:00Z</published>
    <author><name>Test Author</name></author><link title="pdf" href="https://arxiv.org/pdf/1234.56789v1"/>
  </entry></feed>`;
  const pubmedArticle = `<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>12345</PMID><Article>
    <ArticleTitle>A clinical article</ArticleTitle><Journal><Title>Journal</Title></Journal>
    <Abstract><AbstractText Label="METHODS">A randomized test.</AbstractText></Abstract>
  </Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="doi">10.1234/example</ArticleId></ArticleIdList>
  </PubmedData></PubmedArticle></PubmedArticleSet>`;
  const transport = {
    json: async ({ url }: { url: string }) => {
      queries.push(url);
      const { hostname } = new URL(url);
      if (hostname === "api.crossref.org") return { message: {
        title: ["A DOI lookup"], DOI: "10.1234/example", URL: "https://doi.org/10.1234/example",
        published: { "date-parts": [[2025, 1]] }, abstract: "<jats:p>Publisher abstract.</jats:p>",
      } };
      if (hostname === "api.semanticscholar.org") return { data: [{
        title: "Indexed study", url: "https://www.semanticscholar.org/paper/123",
        publicationDate: "2025-01-07", externalIds: { DOI: "10.1234/example" },
        openAccessPdf: { url: "https://publisher.test/paper.pdf" },
      }] };
      return { esearchresult: { idlist: ["12345"] } };
    },
    resource: async ({ url }: { url: string }) => {
      queries.push(url);
      return resource(url.includes("export.arxiv.org") ? arxivFeed : pubmedArticle, url);
    },
  };
  const crossref = await searchScholarly({ query: "10.1234/example", provider: "crossref" }, transport);
  assert.equal(crossref.papers[0].published, "2025-01");
  assert.equal(crossref.papers[0].abstract, "Publisher abstract.");
  assert.match(queries[0], /works\/10\.1234%2Fexample/);
  const arxiv = await searchScholarly({ query: "ti:preprint", provider: "arxiv" }, transport);
  assert.equal(arxiv.papers[0].arxivId, "1234.56789v1");
  assert.equal(arxiv.papers[0].pdfUrl, "https://arxiv.org/pdf/1234.56789v1");
  const semantic = await searchScholarly({ query: "study", provider: "semantic_scholar" }, transport);
  assert.equal(semantic.papers[0].pdfUrl, "https://publisher.test/paper.pdf");
  const pubmed = await searchScholarly({ query: "clinical", provider: "pubmed" }, transport);
  assert.equal(pubmed.papers[0].pmid, "12345");
  assert.equal(pubmed.papers[0].abstract, "METHODS: A randomized test.");
  assert.equal(pubmed.papers[0].doi, "10.1234/example");
  await assert.rejects(searchScholarly({ query: "study", provider: "semantic_scholar" }, {
    ...transport, json: async () => { throw new PublicHttpError(429); },
  }), /Semantic Scholar rate limit/);
});
