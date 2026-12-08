import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fetchPublicPage, publicPageUrl, resolvePublicPage } from "../web-search/public-page.ts";
import { extractMainContent } from "../web-search/webpage.ts";
import { MAX_PAGE_HTML_BYTES } from "../web-search/page-limits.ts";

const publicAddress = { address: "8.8.8.8", family: 4 };
const body = (chunks: Buffer[], headers: Record<string, string> = {}, statusCode = 200) =>
  Object.assign(Readable.from(chunks), { statusCode, headers: { "content-type": "text/html", ...headers } });

test("public page URLs admit HTTP(S) only and reject credentials", () => {
  assert.equal(publicPageUrl("example.org/article").href, "https://example.org/article");
  assert.equal(publicPageUrl("example.org:8443/article").hostname, "example.org");
  for (const value of ["file:///tmp/fixture", "data:text/plain,fixture", "ftp://example.org/file", "https://u:p@example.org/"]) {
    assert.throws(() => publicPageUrl(value), /HTTP/);
  }
});

test("resolution confines every connection address to public destinations", async () => {
  for (const address of ["127.0.0.1", "10.42.0.1", "169.254.169.254", "100.64.0.2", "192.168.1.2",
    "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "2002:7f00:1::"]) {
    await assert.rejects(resolvePublicPage(new URL("https://example.org"), async () =>
      [publicAddress, { address, family: address.includes(":") ? 6 : 4 }]), /public network destination/);
  }
  for (const url of ["http://localhost", "http://127.0.0.1", "http://[::1]", "http://0x7f000001"]) {
    await assert.rejects(resolvePublicPage(new URL(url), () => assert.fail("literal or local name reached DNS")), /public network destination/);
  }
  assert.deepEqual(await resolvePublicPage(new URL("https://example.org"), async () => [publicAddress]), [publicAddress]);
  const ipv6 = { address: "2606:4700:4700::1111", family: 6 };
  assert.deepEqual(await resolvePublicPage(new URL("https://example.org"), async () => [ipv6]), [ipv6]);
});

test("redirects use their own vetted addresses and a local next hop never opens", async () => {
  const connections: string[] = [];
  const resolve = async () => [publicAddress];
  const redirect = (location: string) => body([], { location }, 302);
  const page = await fetchPublicPage({ url: "https://example.org/start" }, {
    resolve,
    open: async (url, addresses) => {
      assert.deepEqual(addresses, [publicAddress]);
      connections.push(url.href);
      if (url.hostname === "example.org") return redirect("https://example.com/final");
      return body([Buffer.from("<main>Public document</main>")]);
    },
  });
  assert.deepEqual(connections, ["https://example.org/start", "https://example.com/final"]);
  assert.equal(page.finalUrl, "https://example.com/final");
  assert.match(page.html, /Public document/);
  let opens = 0;
  await assert.rejects(fetchPublicPage({ url: "https://example.org" }, {
    resolve, open: async () => { opens++; return redirect("http://127.0.0.1/private-fixture"); },
  }), /public network destination/);
  assert.equal(opens, 1);
});

test("public fetch bounds wire, decompressed and pre-extraction bytes", async () => {
  const url = "https://example.org";
  const response = (chunks: Buffer[], headers = {}) =>
    fetchPublicPage({ url }, { resolve: async () => [publicAddress], open: async () => body(chunks, headers) });
  const html = "<main>Compressed public text</main>";
  assert.equal((await response([gzipSync(html)], { "content-encoding": "gzip" })).html, html);
  await assert.rejects(response([Buffer.alloc(MAX_PAGE_HTML_BYTES + 1)]), /transfer limit/);
  await assert.rejects(response([gzipSync(Buffer.alloc(MAX_PAGE_HTML_BYTES + 1))], { "content-encoding": "gzip" }), /extraction limit/);
  await assert.rejects(response([Buffer.from("small")], { "content-length": String(MAX_PAGE_HTML_BYTES + 1) }), /transfer limit/);
  await assert.rejects(response([Buffer.from("small")], { "content-type": "application/octet-stream" }), /HTML response/);
  assert.throws(() => extractMainContent("λ".repeat(MAX_PAGE_HTML_BYTES / 2 + 1), url), /extraction limit/);
});

test("cancelling a stalled lookup rejects without starting the transport", async () => {
  const controller = new AbortController();
  const result = fetchPublicPage({ url: "https://example.org", signal: controller.signal }, {
    resolve: () => new Promise(() => {}),
    open: () => assert.fail("cancelled DNS request opened a connection"),
  });
  controller.abort(new Error("fixture aborted"));
  await assert.rejects(result, /fixture aborted/);
});
