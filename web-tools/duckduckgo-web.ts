import { JSDOM } from "jsdom";
import { decodeWebText, fetchPublicResource, isHtmlMediaType } from "./public-page.ts";
import type { RankedResult } from "./ranked-search.ts";
import { httpLink, limitedText } from "./web-values.ts";

type DuckDuckGoWebOptions = {
  query: string;
  signal: AbortSignal;
  timeoutMs: number;
};

function resultUrl(href: string | null, base: string): string | undefined {
  const link = httpLink(href, base);
  if (!link) return;
  const url = new URL(link);
  if ((url.hostname === "duckduckgo.com" || url.hostname === "lite.duckduckgo.com") && url.pathname === "/l/") {
    return httpLink(url.searchParams.get("uddg"));
  }
  return link;
}

function resultDate(value: string | null | undefined): string | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return;
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return;
  if (new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) return;
  return date.toISOString();
}

export async function searchDuckDuckGoWeb(
  { query, signal, timeoutMs }: DuckDuckGoWebOptions,
  fetchResource = fetchPublicResource,
): Promise<RankedResult[]> {
  const endpoint = new URL("https://lite.duckduckgo.com/lite/");
  endpoint.search = `?q=${encodeURIComponent(query)}`;
  const response = await fetchResource({
    url: endpoint.href, signal, timeoutMs, accept: "text/html, application/xhtml+xml",
    checkUrl(url) {
      if (url.origin !== endpoint.origin) throw new Error("DuckDuckGo web search redirected to an unexpected origin.");
    },
  });
  signal.throwIfAborted();
  if (!isHtmlMediaType(response.mediaType)) throw new Error("DuckDuckGo returned an unexpected web search response.");
  const dom = new JSDOM(decodeWebText(response.body, response.contentType));
  try {
    const doc = dom.window.document;
    if (doc.querySelector('#challenge-form, form[action*="/anomaly.js"], iframe[src*="captcha"]')) {
      throw new Error("DuckDuckGo requires verification for this web search.");
    }

    const results: RankedResult[] = [];
    const links = doc.querySelectorAll("a.result-link");
    for (const [index, anchor] of Array.from(links).entries()) {
      const title = limitedText(anchor.textContent);
      const url = resultUrl(anchor.getAttribute("href"), response.finalUrl);
      if (!title || !url) continue;
      const titleRow = anchor.closest("tr");
      const snippetRow = titleRow?.nextElementSibling;
      const detailsRow = snippetRow?.nextElementSibling;
      const snippet = limitedText(snippetRow?.querySelector(".result-snippet")?.textContent, 1200);
      const date = resultDate(
        titleRow?.querySelector("time[datetime]")?.getAttribute("datetime") ??
        detailsRow?.querySelector("time[datetime]")?.getAttribute("datetime"),
      );
      results.push({ rank: index + 1, title, url, snippet, date });
    }
    if (results.length || doc.querySelector(".no-results, .no-results__message")) return results;
    throw new Error("DuckDuckGo returned an unrecognized web search page.");
  } finally {
    dom.window.close();
  }
}
