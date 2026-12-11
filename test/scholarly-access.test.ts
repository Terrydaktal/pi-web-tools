import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicHttpError } from "../web-search/public-page.ts";
import { unpaywallAccess } from "../web-search/scholarly-access.ts";
import type { ScholarTransport } from "../web-search/scholarly-search.ts";

const doi = "10.1234/part?chapter#1";
const email = "researcher+tools@example.org";
const request = { query: doi, limit: 1, signal: new AbortController().signal, timeoutMs: 1000 };
const label = "Open access via Unpaywall";
const bestPdf = "https://publisher.example/best.pdf";
const repositoryPdf = "https://repository.example/article.pdf";
const landingPage = "https://publisher.example/article";

function accessWith(json: ScholarTransport["json"]) {
  return unpaywallAccess(doi, email, request, {
    json,
    resource: async () => assert.fail("Unpaywall lookup must only request metadata"),
  });
}

test("Unpaywall looks up an encoded DOI and prefers the best OA PDF", async () => {
  const result = await accessWith(async ({ url, signal, timeoutMs, checkUrl }) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, "https://api.unpaywall.org");
    assert.equal(decodeURIComponent(endpoint.pathname), `/v2/${doi}`);
    assert.deepEqual([...endpoint.searchParams], [["email", email]]);
    assert.equal(endpoint.hash, "");
    assert.equal(signal, request.signal);
    assert.equal(timeoutMs, request.timeoutMs);
    assert.ok(checkUrl);
    assert.doesNotThrow(() => checkUrl(endpoint));
    assert.throws(() => checkUrl(new URL("https://unexpected.example/v2/other")), /outside its API origin/);
    return { is_oa: true, best_oa_location: { url_for_pdf: bestPdf }, oa_locations: [{ url_for_pdf: repositoryPdf }] };
  });
  assert.deepEqual(result, { pdfUrl: bestPdf, access: { label, url: bestPdf } });
});

test("Unpaywall prefers a current repository PDF when the best location offers a landing page", async () => {
  const result = await accessWith(async () => ({
    is_oa: true,
    best_oa_location: { url_for_pdf: "http://127.0.0.1/paper.pdf", url_for_landing_page: landingPage },
    oa_locations: [null, { url_for_pdf: "javascript:alert(1)" }, { url_for_pdf: repositoryPdf }],
  }));
  assert.deepEqual(result, { pdfUrl: repositoryPdf, access: { label, url: repositoryPdf } });
});

test("Unpaywall reports a landing link when OA locations offer no usable PDF", async () => {
  const result = await accessWith(async () => ({
    is_oa: true,
    best_oa_location: { url_for_pdf: null, url_for_landing_page: landingPage },
    oa_locations_embargoed: [{ url_for_pdf: repositoryPdf }],
  }));
  assert.deepEqual(result, { access: { label, url: landingPage } });
  assert.deepEqual(await accessWith(async () => ({
    is_oa: true, oa_locations: [null, { url: landingPage }],
  })), { access: { label, url: landingPage } });
});

test("Unpaywall treats closed papers, unusable links and DOI misses as absent", async () => {
  assert.deepEqual(await accessWith(async () => ({ is_oa: false, best_oa_location: { url_for_pdf: bestPdf } })), {});
  assert.deepEqual(await accessWith(async () => ({ is_oa: true, best_oa_location: { url: "file:///paper.pdf" } })), {});
  assert.deepEqual(await accessWith(async () => { throw new PublicHttpError(404); }), {});
});

test("Unpaywall surfaces unexpected responses and provider errors", async () => {
  await assert.rejects(accessWith(async () => ({})), /Unpaywall returned an unexpected response/);
  const rateLimit = new PublicHttpError(429);
  await assert.rejects(accessWith(async () => { throw rateLimit; }), rateLimit);
});
