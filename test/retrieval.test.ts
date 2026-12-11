import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer, request } from "node:http";
import { Readable } from "node:stream";
import { test } from "node:test";
import { startPublicBrowserProxy } from "../web-search/browser/public-proxy.ts";
import { fetchPublicResource, PublicHttpError } from "../web-search/public-page.ts";
import { fetchWebDocument, formatDocument } from "../web-search/web-document.ts";
import { findWaybackCapture, lookupWebArchive, waybackCapture } from "../web-search/wayback.ts";

function transport(contentType: string, data: string | Buffer): typeof fetchPublicResource {
  return options => fetchPublicResource(options, {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    open: async () => Object.assign(Readable.from([Buffer.from(data)]), {
      statusCode: 200, headers: { "content-type": contentType },
    }) as any,
  });
}

test("the public document path surfaces matching YouTube player data without evaluating scripts", async () => {
  const videoId = "aBcDeFgHiJk";
  const video = JSON.stringify({
    videoDetails: { videoId, shortDescription: 'Full description, with a "quote" and {braces}.', viewCount: "57" },
  });
  const html = `<title>Fixture video</title><meta itemprop="datePublished" content="2025-07-20">
    <meta name="description" content="Short preview."><script>var ytInitialPlayerResponse = ${video}; throw Error("untrusted");</script>`;
  const fetchResource = transport("text/html", html);
  const { page } = await fetchWebDocument({ url: `https://www.youtube.com/watch?v=${videoId}` }, { fetchResource });
  assert.equal(page.markdown, "");
  assert.equal(page.metadata?.description, 'Full description, with a "quote" and {braces}.');
  assert.equal(page.metadata?.viewCount, "57");
  assert.equal(page.metadata?.publishedAt, "2025-07-20");
  assert.match(formatDocument(page), /Views: 57/);
  const other = await fetchWebDocument({ url: "https://www.youtube.com/watch?v=XXXXXXXXXXX" }, { fetchResource });
  assert.equal(other.page.metadata?.description, "Short preview.");
  assert.equal(other.page.metadata?.viewCount, undefined);
});

test("JSON and CSV preserve source text, including exact large JSON integers", async () => {
  for (const [mime, text] of [
    ["application/vnd.test+json", '{"count":9007199254740993}'],
    ["text/csv", 'id,note\r\n1,"value, two"\r\n'],
  ]) {
    const { page } = await fetchWebDocument({ url: "https://example.org/data", timeoutMs: 60_000 }, {
      fetchResource: options => {
        assert.equal(options.timeoutMs, 60_000);
        return transport(mime, text)(options);
      },
    });
    assert.equal(page.contentType, mime);
    assert.equal(page.markdown, text);
  }
});

function twoPagePdf() {
  const stream = (text: string) => {
    const commands = `BT /F1 12 Tf 50 700 Td (${text}) Tj ET\n`;
    return `<< /Length ${commands.length} >>\nstream\n${commands}endstream`;
  };
  const page = (id: number) => `<< /Type /Page /Parent 2 0 R /Contents ${id} 0 R >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> >>",
    page(6), page(7), "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("Text from page one"), stream("Text from page two"),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0");
  });
  return Buffer.from(pdf + `xref\n0 8\n0000000000 65535 f \n${offsets.map(offset => `${offset} 00000 n \n`).join("")}` +
    `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`);
}

test("PDF reads preserve original page numbers and enforce page ranges", {
  skip: ["pdfinfo", "pdftotext"].some(command => spawnSync(command, ["-v"]).error?.code === "ENOENT"),
}, async () => {
  const url = "https://example.org/paper.pdf";
  const fetchResource = transport("application/pdf", twoPagePdf());
  const { page } = await fetchWebDocument({ url, pages: { from: 2 } }, { fetchResource });
  assert.deepEqual(page.pdfPages, { from: 2, to: 2, total: 2 });
  assert.equal(page.markdown, "## Page 2\n\nText from page two");
  await assert.rejects(fetchWebDocument({ url, pages: { from: 3 } }, { fetchResource }), /exceed the PDF's 2 pages/);
});

test("archive mode keeps original URL and timestamp and falls back only for HTTP 404 or 410", async () => {
  const url = "https://example.org/removed";
  const capture = waybackCapture(url, `http://web.archive.org/web/20220607111213/${url}`);
  const calls: string[] = [];
  const lookup: typeof findWaybackCapture = async (original, options) => {
    assert.equal(original, url);
    calls.push(`lookup:${options?.date ?? ""}`);
    return capture;
  };
  let status = 410;
  const fetchResource: typeof fetchPublicResource = async options => {
    calls.push(options.url);
    if (options.url === url) throw new PublicHttpError(status);
    options.checkUrl?.(new URL(capture.captureUrl));
    assert.throws(() => options.checkUrl?.(new URL(url)), /invalid capture/);
    return transport("text/html", "<title>Archived article</title><main>Preserved source text.</main>")(options);
  };
  const first = await fetchWebDocument({ url, archive: "fallback" }, { lookup, fetchResource });
  assert.deepEqual(calls.splice(0), [url, "lookup:", capture.captureUrl]);
  assert.equal(first.page.finalUrl, capture.captureUrl);
  assert.deepEqual(first.page.archive, capture);
  assert.match(formatDocument(first.page), /2022-06-07T11:12:13Z/);
  await fetchWebDocument({ url, archive: "only", archiveDate: "2022-06-07" }, { lookup, fetchResource });
  assert.deepEqual(calls.splice(0), ["lookup:2022-06-07", capture.captureUrl]);
  status = 403;
  await assert.rejects(fetchWebDocument({ url, archive: "fallback" }, { lookup, fetchResource }), /HTTP 403/);
  assert.deepEqual(calls, [url]);
});

test("archive lookup distinguishes missing snapshots from per-URL errors", async () => {
  const urls = ["https://example.org/found", "https://example.org/missing", "https://example.org/busy"];
  const results = await lookupWebArchive({ urls: [...urls, urls[0]], date: "2024-01-02" }, async (url, options) => {
    return findWaybackCapture(url, options, async ({ url: endpoint }) => {
      assert.equal(new URL(endpoint).searchParams.get("timestamp"), "20240102");
      if (url.endsWith("/busy")) throw new PublicHttpError(429);
      const closest = url.endsWith("/found") ? {
        available: true, url: `http://web.archive.org/web/20240101234500/${url}`,
      } : undefined;
      return { archived_snapshots: { closest } };
    });
  });
  assert.deepEqual(results.map(result => result.status), ["available", "unavailable", "error"]);
  assert.deepEqual(results.map(result => result.originalUrl), urls);
});

test("archive lookup retries timestamped YouTube URLs by video ID while retaining the requested URL", async () => {
  const original = "https://www.youtube.com/watch?v=aBcDeFgHiJk&t=30s";
  const canonical = "https://www.youtube.com/watch?v=aBcDeFgHiJk";
  const captureUrl = `https://web.archive.org/web/20240101234500/${canonical}`;
  const checked: Array<string | null> = [];
  const capture = await findWaybackCapture(original, {}, async ({ url }) => {
    const target = new URL(url).searchParams.get("url");
    checked.push(target);
    return target === canonical
      ? { archived_snapshots: { closest: { available: true, url: captureUrl } } }
      : { archived_snapshots: {} };
  });
  assert.deepEqual(checked, [original, canonical]);
  assert.equal(capture?.originalUrl, original);
  assert.equal(capture?.captureUrl, captureUrl);
});

test("the renderer proxy denies local HTTP requests and tunnels before opening the destination", async t => {
  let requests = 0;
  const local = createServer((_request, response) => { requests++; response.end("local fixture"); });
  await new Promise<void>(resolve => local.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => local.close(() => resolve())));
  const target = `127.0.0.1:${(local.address() as { port: number }).port}`;
  const proxy = await startPublicBrowserProxy(AbortSignal.timeout(5000));
  t.after(() => proxy.close());
  const status = (method: string, path: string) => new Promise<number | undefined>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxy.port, method, path }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on("connect", (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    req.on("error", reject);
    req.end();
  });
  assert.equal(await status("GET", `http://${target}/`), 403);
  assert.equal(await status("CONNECT", target), 403);
  assert.equal(requests, 0);
});
