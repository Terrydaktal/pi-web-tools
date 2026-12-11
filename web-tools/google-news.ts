import { JSDOM } from "jsdom";
import { decodeWebText, type fetchPublicResource } from "./public-page.ts";
import type { RankedResult, RankedSearchOptions } from "./ranked-search.ts";
import { httpLink, limitedText } from "./web-values.ts";

type GoogleNewsOptions = Pick<RankedSearchOptions, "query" | "site" | "since" | "until" | "signal" | "timeoutMs">;
type GoogleNewsResult = RankedResult & { sourceUrl?: string };

function newsItem(item: Element, index: number): GoogleNewsResult | undefined {
  const field = (name: string) => Array.from(item.children).find(element => element.localName === name);
  const source = field("source");
  const title = limitedText(field("title")?.textContent);
  const url = httpLink(field("link")?.textContent);
  if (!title || !url) return;
  const date = Date.parse(field("pubDate")?.textContent ?? "");
  return {
    rank: index + 1,
    title,
    url,
    date: Number.isFinite(date) ? new Date(date).toISOString() : undefined,
    publisher: limitedText(source?.textContent, 120),
    sourceUrl: httpLink(source?.getAttribute("url")),
  };
}

export async function searchGoogleNews(
  { query, site, since, until, signal, timeoutMs }: GoogleNewsOptions,
  fetchResource: typeof fetchPublicResource,
): Promise<GoogleNewsResult[]> {
  const endpoint = new URL("https://news.google.com/rss/search");
  // An unchanged start and end can make the provider ignore both bounds.
  const before = until && until !== "9999-12-31"
    ? new Date(Date.parse(until) + 86_400_000).toISOString().slice(0, 10)
    : undefined;
  endpoint.searchParams.set("q", [query, site && `site:${site}`, since && `after:${since}`, before && `before:${before}`]
    .filter(Boolean).join(" "));
  const response = await fetchResource({
    url: endpoint.href, signal, timeoutMs, accept: "application/rss+xml, application/xml, text/xml",
  });
  let dom: JSDOM;
  try {
    dom = new JSDOM(decodeWebText(response.body, response.contentType), { contentType: "application/xml" });
  } catch (cause) {
    throw new Error("Google News returned an unexpected search feed.", { cause });
  }
  try {
    const doc = dom.window.document;
    if (doc.documentElement.localName !== "rss") throw new Error("Google News returned an unexpected search feed.");
    return Array.from(doc.querySelectorAll("channel > item"), newsItem).filter(hit => hit !== undefined);
  } finally {
    dom.window.close();
  }
}
