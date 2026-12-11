import { MAX_PAGE_HTML_BYTES } from "./page-limits.ts";
import type { PageSnapshot } from "./page-snapshots.ts";
import { extractPdf, MAX_PDF_BYTES, validatePdfRange, type PdfRange } from "./pdf.ts";
import {
  decodeWebText, fetchPublicResource, isHtmlMediaType, isJsonMediaType, PublicHttpError,
  publicPageUrl, publicRequestTimeout, type PublicRequestOptions,
} from "./public-page.ts";
import { findWaybackCapture, waybackCapture, type ArchiveCapture, type ArchiveMode } from "./wayback.ts";
import { dateOnly } from "./web-values.ts";
import { lazyEngine } from "./lazy-engine.ts";

export type DocumentOptions = PublicRequestOptions & {
  archive?: ArchiveMode;
  archiveDate?: string;
  pages?: PdfRange;
};

const documentAccept = "text/html, application/xhtml+xml, application/pdf, application/json, text/csv, text/plain";
const loadWebpage = lazyEngine(() => import("./webpage.ts"));

function documentLimit(mediaType: string): number {
  if (mediaType === "application/pdf") return MAX_PDF_BYTES;
  if (isHtmlMediaType(mediaType) || isJsonMediaType(mediaType) ||
    ["text/csv", "application/csv", "text/tab-separated-values", "text/plain"].includes(mediaType)) return MAX_PAGE_HTML_BYTES;
  throw new Error(`Unsupported public document type: ${mediaType || "missing Content-Type"}. Expected HTML, PDF, JSON, CSV, or plain text.`);
}

export async function htmlDocument(url: string, loaded: { finalUrl: string; html: string; title?: string },
  contentType = "text/html", archive?: ArchiveCapture): Promise<PageSnapshot> {
  const { extractMainContent } = await loadWebpage();
  const { finalUrl, html } = loaded;
  const main = extractMainContent(html, finalUrl, archive ? url : finalUrl);
  return {
    url, finalUrl, contentType, archive, title: main.title || loaded.title || "",
    markdown: main.markdown, metadata: main.metadata, usedReadability: main.usedReadability,
  };
}

export async function fetchWebDocument(options: DocumentOptions,
  { fetchResource = fetchPublicResource, lookup = findWaybackCapture } = {}) {
  validatePdfRange(options.pages);
  if (options.archive !== undefined && options.archive !== "fallback" && options.archive !== "only") {
    throw new Error('archive must be "fallback" or "only".');
  }
  if (options.archiveDate !== undefined) {
    if (!options.archive) throw new Error("archiveDate requires an archive mode.");
    dateOnly(options.archiveDate, "Archive date");
  }
  const started = performance.now();
  const url = publicPageUrl(options.url).href;
  const timeoutMs = publicRequestTimeout(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const request = { signal, timeoutMs, accept: documentAccept, bodyLimit: documentLimit, onProgress: options.onProgress };
  let resource: Awaited<ReturnType<typeof fetchPublicResource>> | undefined;
  let liveFailure: PublicHttpError | undefined;
  let archive: ArchiveCapture | undefined;
  if (options.archive !== "only") {
    try { resource = await fetchResource({ ...request, url }); }
    catch (error) {
      if (options.archive !== "fallback" || !(error instanceof PublicHttpError) ||
        (error.statusCode !== 404 && error.statusCode !== 410)) throw error;
      liveFailure = error;
    }
  }
  if (!resource) {
    options.onProgress?.("Looking up Wayback capture");
    const capture = await lookup(url, { date: options.archiveDate, signal });
    if (!capture) {
      const message = liveFailure ? `${liveFailure.message} Wayback has no available capture.` : "Wayback has no available capture.";
      throw new Error(message, { cause: liveFailure });
    }
    resource = await fetchResource({
      ...request, url: capture.captureUrl,
      checkUrl: target => {
        if (target.protocol !== "https:") throw new Error("Wayback replay requires HTTPS.");
        waybackCapture(capture.originalUrl, target.href);
      },
    });
    archive = waybackCapture(capture.originalUrl, resource.finalUrl);
  }
  const { body, finalUrl, contentType, mediaType } = resource;
  if (options.pages && mediaType !== "application/pdf") throw new Error("Page ranges apply to PDF responses.");
  let page: PageSnapshot;
  if (isHtmlMediaType(mediaType)) {
    page = await htmlDocument(url, { finalUrl, html: decodeWebText(body, contentType) }, mediaType, archive);
  } else {
    const extracted = mediaType === "application/pdf"
      ? await extractPdf(body, options.pages, signal)
      : { title: "", markdown: decodeWebText(body, contentType) };
    page = { url, finalUrl, contentType: mediaType, archive, usedReadability: false, ...extracted };
  }
  signal.throwIfAborted();
  return { page, elapsedMs: Math.round(performance.now() - started) };
}

export function documentContent(page: PageSnapshot): string {
  const { siteName, author, publishedAt, uploadedAt, modifiedAt, viewCount, canonicalUrl, description } = page.metadata ?? {};
  const facts = [
    siteName && `Site: ${siteName}`, author && `Author: ${author}`, publishedAt && `Published: ${publishedAt}`,
    uploadedAt && uploadedAt !== publishedAt && `Uploaded: ${uploadedAt}`,
    modifiedAt && `Updated: ${modifiedAt}`, viewCount && `Views: ${viewCount}`,
    canonicalUrl && canonicalUrl !== page.finalUrl && `Canonical URL: <${canonicalUrl}>`,
  ].filter(Boolean);
  return [facts.length ? facts.join("\n") : "", description, page.markdown].filter(Boolean).join("\n\n");
}

export function archiveProvenance(archive?: ArchiveCapture): string {
  return archive ? `Wayback capture from ${archive.capturedAt}\n\nOriginal URL: <${archive.originalUrl}>\n\nCapture URL: <${archive.captureUrl}>` : "";
}

export function formatDocument(page: PageSnapshot): string {
  const pdf = page.pdfPages;
  return [
    `# ${page.title || page.finalUrl}`, archiveProvenance(page.archive),
    pdf && `PDF pages ${pdf.from}–${pdf.to} of ${pdf.total} · <${page.finalUrl}>`, documentContent(page),
  ].filter(Boolean).join("\n\n");
}
