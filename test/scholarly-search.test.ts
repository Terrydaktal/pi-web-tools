import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PublicHttpError } from "../web-search/public-page.ts";
import { formatScholarlyResults, searchScholarly, type ScholarTransport } from "../web-search/scholarly-search.ts";
import { SCHOLAR_PROVIDERS } from "../web-search/tool-contract.ts";

function unpaywallEmail(t: TestContext, email?: string) {
  const previous = process.env.UNPAYWALL_EMAIL;
  if (email) process.env.UNPAYWALL_EMAIL = email;
  else delete process.env.UNPAYWALL_EMAIL;
  t.after(() => {
    if (previous === undefined) delete process.env.UNPAYWALL_EMAIL;
    else process.env.UNPAYWALL_EMAIL = previous;
  });
}

const feed = (entries = "") => `<feed xmlns="http://www.w3.org/2005/Atom">${entries}</feed>`;
const xmlResponse = (url: string, text: string) => ({
  body: Buffer.from(text), contentType: "application/atom+xml", mediaType: "application/atom+xml", finalUrl: url, elapsedMs: 0,
});

test("the default search combines five indexes, merges identifiers and titles, and preserves distinct books", async t => {
  unpaywallEmail(t);
  const contacted = new Set<string>();
  const transport: ScholarTransport = {
    json: async ({ url }) => {
      const endpoint = new URL(url);
      contacted.add(endpoint.hostname);
      switch (endpoint.hostname) {
        case "api.crossref.org":
          assert.ok(endpoint.searchParams.get("select")?.split(",").includes("link"));
          return { message: { items: [
            { title: ["Indexing study"], DOI: "10.1234/MERGED", link: [
              { URL: "https://publisher.test/article.html", "content-type": "text/html" },
              { URL: "https://publisher.test/article.pdf", "content-type": "application/pdf" },
            ] },
            { title: ["Abbreviated Title!"], DOI: "10.1234/titled", author: [{ given: "A.", family: "Doe" }] },
          ] } };
        case "api.semanticscholar.org":
          return { data: [
            { title: "An indexing preprint", url: "https://www.semanticscholar.org/paper/1", externalIds: { DOI: "10.1234/merged", ArXiv: "2512.12345v2" }, abstract: "Merged abstract" },
            { title: "Abbreviated title", url: "https://www.semanticscholar.org/paper/2", authors: [{ name: "Alex Doe" }] },
          ] };
        case "eutils.ncbi.nlm.nih.gov":
          return { esearchresult: { idlist: [] } };
        case "openlibrary.org":
          return { docs: [
            { title: "Distinct Monograph", key: "/works/OL1W", author_name: ["First Author"], first_publish_year: 1995, ebook_access: "no_ebook" },
            { title: "Distinct Monograph", key: "/works/OL2W", author_name: ["Other Author"], first_publish_year: 2001, ebook_access: "borrowable" },
          ] };
        default:
          assert.fail(`Unexpected JSON request to ${endpoint.hostname}`);
      }
    },
    resource: async ({ url }) => {
      const { hostname, searchParams } = new URL(url);
      assert.equal(hostname, "export.arxiv.org");
      assert.equal(searchParams.get("search_query"), 'all:"Distinct" AND all:"Monograph"');
      contacted.add(hostname);
      return xmlResponse(url, feed("<entry><id>https://arxiv.org/abs/2512.12345v3</id><title>Different preprint title</title></entry>"));
    },
  };
  const result = await searchScholarly({ query: "Distinct Monograph", limit: 4 }, transport);
  assert.equal(contacted.size, 5);
  assert.deepEqual(result.queriedProviders, [...SCHOLAR_PROVIDERS]);
  assert.deepEqual(result.emptyProviders, ["pubmed"]);
  assert.deepEqual(result.providerErrors, []);
  assert.deepEqual(result.papers.map(paper => paper.title), ["Distinct Monograph", "Distinct Monograph", "Indexing study", "Abbreviated Title!"]);
  assert.deepEqual(result.papers[2].sources.sort(), ["arxiv", "crossref", "semantic_scholar"]);
  assert.equal(result.papers[2].abstract, "Merged abstract");
  assert.equal(result.papers[2].pdfUrl, "https://publisher.test/article.pdf");
  assert.deepEqual(result.papers[3].sources, ["crossref", "semantic_scholar"]);
  const formatted = formatScholarlyResults(result);
  assert.match(formatted, /PubMed returned no matching records/);
  assert.match(formatted, /PDF <https:\/\/publisher\.test\/article\.pdf>/);
  assert.match(formatted, /Book · Indexed by Open Library/);
});

test("rate-limited indexes are reported alongside a result and other indexes with no matches", async t => {
  unpaywallEmail(t);
  const result = await searchScholarly({ query: "Monograph", limit: 1 }, {
    json: async ({ url }) => {
      switch (new URL(url).hostname) {
        case "api.crossref.org":
        case "api.semanticscholar.org":
          throw new PublicHttpError(429);
        case "openlibrary.org":
          return { docs: [{ title: "Monograph", key: "/works/OL3W" }] };
        default:
          return { esearchresult: { idlist: [] } };
      }
    },
    resource: async ({ url }) => xmlResponse(url, feed()),
  });
  assert.equal(result.papers.length, 1);
  assert.deepEqual(result.emptyProviders, ["arxiv", "pubmed"]);
  assert.deepEqual(result.providerErrors.map(error => error.provider), ["crossref", "semantic_scholar"]);
  const formatted = formatScholarlyResults(result);
  assert.match(formatted, /arXiv and PubMed returned no matching records/);
  assert.match(formatted, /Crossref: .*HTTP 429/);
  assert.match(formatted, /Semantic Scholar: Semantic Scholar rate limit reached/);
  assert.match(formatted, /### 1\. Monograph/);
});

test("automatic title and author searches retry empty providers once and label related records", async t => {
  unpaywallEmail(t);
  const query = "Fonetyka i fonologia Dukiewicz Sawicka";
  const queries = new Map<string, string[]>();
  const remember = (url: string, parameter: string) => {
    const { hostname, searchParams } = new URL(url);
    const sent = queries.get(hostname) ?? [];
    sent.push(searchParams.get(parameter) ?? "");
    queries.set(hostname, sent);
    return sent.length;
  };
  const transport: ScholarTransport = {
    json: async ({ url }) => {
      switch (new URL(url).hostname) {
        case "api.crossref.org":
          remember(url, "query.bibliographic");
          return { message: { items: [
            { title: ["A review of Fonetyka i fonologia"], DOI: "10.5555/review" },
            { title: ["Loose match from the original query"], DOI: "10.5555/loose" },
          ] } };
        case "api.semanticscholar.org":
          remember(url, "query");
          throw new PublicHttpError(429);
        case "eutils.ncbi.nlm.nih.gov":
          remember(url, "term");
          return { esearchresult: { idlist: [] } };
        case "openlibrary.org":
          return { docs: remember(url, "q") === 1 ? [] : [
            { title: "Fonetyka i fonologia języka polskiego", key: "/works/OL9W", author_name: ["Bożena Wierzchowska"] },
            { title: "Unrelated record", key: "/works/OL10W" },
          ] };
        default:
          assert.fail("Unexpected JSON provider");
      }
    },
    resource: async ({ url }) => {
      if (remember(url, "search_query") > 1) throw new PublicHttpError(503);
      return xmlResponse(url, feed());
    },
  };
  const result = await searchScholarly({ query, limit: 2 }, transport);
  assert.deepEqual(result.relaxation, { query: "Fonetyka i fonologia", providers: ["arxiv", "pubmed", "open_library"] });
  assert.deepEqual(queries.get("api.crossref.org"), [query]);
  assert.deepEqual(queries.get("api.semanticscholar.org"), [query]);
  assert.deepEqual(queries.get("openlibrary.org"), [query, "Fonetyka i fonologia"]);
  assert.deepEqual(queries.get("eutils.ncbi.nlm.nih.gov"), [query, "Fonetyka i fonologia"]);
  assert.equal(queries.get("export.arxiv.org")?.length, 2);
  assert.deepEqual(result.emptyProviders, ["pubmed"]);
  assert.deepEqual(result.papers.map(paper => [paper.title, paper.relaxed]), [
    ["A review of Fonetyka i fonologia", false], ["Fonetyka i fonologia języka polskiego", true],
  ]);
  const formatted = formatScholarlyResults(result);
  assert.match(formatted, /Retried arXiv, PubMed, and Open Library with title only/);
  assert.match(formatted, /arXiv: Relaxed query failed\..*503/);
  assert.match(formatted, /Bożena Wierzchowska[\s\S]*Found with the title-only retry/);

  queries.clear();
  const explicit = await searchScholarly({ query, provider: "open_library" }, transport);
  assert.deepEqual(queries.get("openlibrary.org"), [query]);
  assert.equal(explicit.relaxation, undefined);
  assert.deepEqual(explicit.emptyProviders, ["open_library"]);
});

test("a default DOI request uses exact lookup and identifies a catalog miss", async t => {
  unpaywallEmail(t);
  const result = await searchScholarly({ query: "https://doi.org/10.5555/missing" }, {
    json: async ({ url }) => {
      const endpoint = new URL(url);
      assert.equal(endpoint.hostname, "api.crossref.org");
      assert.equal(endpoint.pathname, "/works/10.5555%2Fmissing");
      throw new PublicHttpError(404);
    },
    resource: async () => assert.fail("A DOI lookup should only query Crossref"),
  });
  assert.deepEqual(result.emptyProviders, ["crossref"]);
  assert.deepEqual(result.providerErrors, []);
  assert.match(formatScholarlyResults(result), /No matching scholarly records[\s\S]*Crossref returned no matching records/);
});

test("Unpaywall enriches at most three DOI results and retains results even when a lookup fails", async t => {
  unpaywallEmail(t, "reader@example.test");
  const checked: string[] = [];
  const result = await searchScholarly({ query: "Example", provider: "crossref" }, {
    json: async ({ url }) => {
      const endpoint = new URL(url);
      if (endpoint.hostname === "api.crossref.org") return { message: { items: Array.from({ length: 4 }, (_, index) => ({
        title: [`Example ${index}`], DOI: `10.1234/${index}`,
        link: [{ URL: `https://publisher.test/${index}.pdf`, "content-type": "application/pdf" }],
      })) } };
      assert.equal(endpoint.hostname, "api.unpaywall.org");
      const doi = decodeURIComponent(endpoint.pathname.slice(4));
      checked.push(doi);
      if (doi === "10.1234/1") throw new PublicHttpError(429);
      if (doi === "10.1234/2") return { is_oa: false };
      return { is_oa: true, best_oa_location: { url_for_pdf: null }, oa_locations: [{ url_for_pdf: "https://repository.test/0.pdf" }] };
    },
    resource: async () => assert.fail("Only JSON requests are expected"),
  });
  assert.deepEqual(checked, ["10.1234/0", "10.1234/1", "10.1234/2"]);
  assert.equal(result.papers.length, 4);
  assert.equal(result.papers[0].pdfUrl, "https://repository.test/0.pdf");
  assert.equal(result.papers[1].pdfUrl, "https://publisher.test/1.pdf");
  const formatted = formatScholarlyResults(result);
  assert.match(formatted, /Open access via Unpaywall/);
  assert.match(formatted, /Unpaywall could not check open access for 1 DOI result/);
  assert.doesNotMatch(formatted, /reader@example\.test/);
});
