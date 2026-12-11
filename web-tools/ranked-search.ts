import { JSDOM } from "jsdom";
import { decodeWebText, fetchPublicResource, publicRequestTimeout } from "./public-page.ts";
import { fetchWebDocument } from "./web-document.ts";
import { dateOnly, httpLink, limitedText, record } from "./web-values.ts";
import { SEARCH_KINDS } from "./tool-contract.ts";
import { searchDuckDuckGoWeb } from "./duckduckgo-web.ts";
import { searchGoogleNews } from "./google-news.ts";
import {
  MAX_RANKED_EXCERPT_CHARS, MAX_SOURCE_EXCERPT_CHARS, rankedEvidenceText, rankedExcerpt,
} from "./ranked-excerpts.ts";

export type SearchKind = typeof SEARCH_KINDS[number];
export type RankedSearchOptions = {
  query: string;
  kind?: SearchKind;
  site?: string;
  since?: string;
  until?: string;
  limit?: number;
  readTop?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
};

type Evidence = { url: string; excerpt: string } | { error: string };

export type RankedResult = {
  rank: number;
  providerRank?: number;
  title: string;
  url: string;
  sourceUrl?: string;
  snippet?: string;
  date?: string;
  publisher?: string;
  imageUrl?: string;
  thumbnailUrl?: string;
  evidence?: Evidence;
};

function searchDomain(value: string) {
  if (typeof value !== "string" || !value.trim() || /[\s/:?#@*]/.test(value.trim())) {
    throw new Error("site must be a domain such as example.org.");
  }
  const url = httpLink(`https://${value.trim()}`);
  const hostname = url ? new URL(url).hostname.replace(/^www\.|\.$/g, "") : "";
  if (!hostname.includes(".") || !/^[a-z0-9.-]+$/.test(hostname)) throw new Error("site must be a domain such as example.org.");
  return hostname;
}

function matchesDomain(url: string, domain: string): boolean {
  const hostname = new URL(url).hostname.replace(/^www\.|\.$/g, "");
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function feedResult(item: Element, index: number): RankedResult | undefined {
  const field = (name: string) => Array.from(item.children).find(element => element.localName === name)?.textContent ?? "";
  let url = httpLink(field("link"));
  if (url) {
    const link = new URL(url);
    if (link.hostname === "www.bing.com" && link.pathname === "/news/apiclick.aspx") {
      url = httpLink(link.searchParams.get("url"));
    }
  }
  const title = limitedText(field("title"));
  if (!title || !url) return;
  const date = Date.parse(field("pubDate"));
  return {
    rank: index + 1, title, url,
    snippet: limitedText(JSDOM.fragment(field("description")).textContent, 1200),
    publisher: limitedText(field("Source"), 120),
    date: Number.isFinite(date) ? new Date(date).toISOString() : undefined,
  };
}

function imageResult(element: Element, index: number): RankedResult | undefined {
  let media;
  try { media = record(JSON.parse(element.getAttribute("m") ?? "")); } catch { return; }
  const url = httpLink(media?.purl);
  const imageUrl = httpLink(media?.murl);
  if (!url || !imageUrl) return;
  return {
    rank: index + 1, url, imageUrl, thumbnailUrl: httpLink(media?.turl),
    title: limitedText(media?.t) ?? new URL(url).hostname,
    snippet: limitedText(media?.desc, 600),
  };
}

function parseBingResults(text: string, kind: SearchKind) {
  const dom = new JSDOM(text, { contentType: kind === "images" ? "text/html" : "application/xml" });
  try {
    const doc = dom.window.document;
    if (kind === "images") {
      if (doc.querySelector('#b_captcha, iframe[src*="captcha"]')) throw new Error("Bing requires verification for this image search.");
      return Array.from(doc.querySelectorAll("a.iusc[m]"), imageResult);
    }
    if (doc.documentElement.localName !== "rss") throw new Error("Bing returned an unexpected search feed.");
    return Array.from(doc.querySelectorAll("channel > item"), feedResult);
  } finally { dom.window.close(); }
}

type SearchProvider = "bing" | "duckduckgo" | "google-news" | "openverse";
type SearchResource = typeof fetchPublicResource;

const stopWords = new Set("a an and are as at be by can could did do does for from had has have how i in is it its me of on or should that the their they this to was were what when where which who why will with would you your".split(" "));
const imageWords = new Set("find show photo photos photograph photographs picture pictures image images pic pics portrait portraits".split(" "));

function words(text: string) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function queryMatch(query: string, images: boolean) {
  const text = query.replace(/(?:^|\s)(?:-\S+|[\w-]+:(?:"[^"]+"|\S+))/g, " ");
  const phrases = [...text.matchAll(/"([^"]+)"/g)].map(([, phrase]) => words(phrase).join(" ")).filter(Boolean);
  const meaningful = (term: string) => term.length > 1 && !stopWords.has(term) && (!images || !imageWords.has(term));
  const terms = [...new Set(words(text.replace(/"[^"]+"/g, " ")).filter(meaningful))];
  const strongMinimum = Math.ceil(terms.length * 2 / 3);
  const imageMinimum = Math.min(terms.length, Math.max(2, Math.ceil(terms.length / 2)));
  const subjectTerms = terms.slice(0, 2);
  const subject = images && subjectTerms.length === 2 ? subjectTerms.join(" ") : undefined;
  return (hit: RankedResult) => {
    if (!images && terms.length < 2 && !phrases.length) return { score: 0, strong: true };
    const fields = [hit.title, hit.snippet ?? "", new URL(hit.url).pathname];
    const fieldWords = fields.map(words);
    if (!phrases.every(phrase => fieldWords.some(field => ` ${field.join(" ")} `.includes(` ${phrase} `)))) return;
    const tokens = new Set(fieldWords.flat());
    const hasTerm = (term: string) => tokens.has(term) || tokens.has(`${term}s`) ||
      (term.length > 3 && term.endsWith("s") && tokens.has(term.slice(0, -1)));
    const matches = terms.filter(hasTerm).length;
    const strong = matches >= strongMinimum;
    if (!images) return strong ? { score: matches, strong } : undefined;
    // Long image queries often add context absent from an otherwise useful caption.
    const subjectMatch = subject !== undefined && fieldWords.some(
      field => ` ${field.filter(meaningful).join(" ")} `.includes(` ${subject} `),
    );
    if (!strong && !subjectMatch && (matches < imageMinimum || !subjectTerms.some(hasTerm))) return;
    return { score: matches + Number(subjectMatch), strong };
  };
}

async function searchOpenverse(query: string, signal: AbortSignal, timeoutMs: number, fetchResource: SearchResource) {
  const endpoint = new URL("https://api.openverse.org/v1/images/");
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("page_size", "20");
  const response = await fetchResource({ url: endpoint.href, signal, timeoutMs, accept: "application/json" });
  const items = record(JSON.parse(decodeWebText(response.body, response.contentType)))?.results;
  if (!Array.isArray(items)) throw new Error("Openverse returned an unexpected image response.");
  return items.flatMap((item, index): RankedResult[] => {
    const image = record(item);
    const title = limitedText(image?.title);
    const url = httpLink(image?.foreign_landing_url);
    const imageUrl = httpLink(image?.url);
    if (!title || !url || !imageUrl) return [];
    return [{ rank: index + 1, title, url, imageUrl, thumbnailUrl: httpLink(image?.thumbnail),
      snippet: limitedText(image?.description, 600) }];
  });
}

export async function searchRankedWeb(options: RankedSearchOptions,
  { fetchResource = fetchPublicResource, read = fetchWebDocument } = {}) {
  const query = options.query?.trim();
  if (!query || Buffer.byteLength(query) > 2048) throw new Error("Search query must be 1–2048 UTF-8 bytes.");
  const kind = options.kind ?? "web";
  if (!SEARCH_KINDS.includes(kind)) throw new Error('kind must be "web", "news", or "images".');
  const site = options.site === undefined ? undefined : searchDomain(options.site);
  const since = options.since === undefined ? undefined : dateOnly(options.since, "since");
  const until = options.until === undefined ? undefined : dateOnly(options.until, "until");
  if (since && until && since > until) throw new Error("since must be on or before until.");
  if (kind === "images" && (since || until)) throw new Error("Date filters are available for web and news results.");
  const limit = options.limit ?? 10;
  const readTop = options.readTop ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error("Search limit must be 1–20.");
  if (!Number.isSafeInteger(readTop) || readTop < 0 || readTop > 3) throw new Error("readTop must be 0–3.");

  const path = kind === "web" ? "/search" : `/${kind}/search`;
  const endpoint = new URL(path, "https://www.bing.com");
  const scopedQuery = site ? `${query} site:${site}` : query;
  endpoint.searchParams.set("q", scopedQuery);
  endpoint.searchParams.set("count", String(Math.max(10, limit)));
  if (kind !== "images") endpoint.searchParams.set("format", "rss");
  const timeoutMs = publicRequestTimeout(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const searchBing = async () => {
    const response = await fetchResource({
      url: endpoint.href, signal, timeoutMs, accept: kind === "images" ? "text/html" : "application/rss+xml, application/xml, text/xml",
    });
    return parseBingResults(decodeWebText(response.body, response.contentType), kind);
  };
  const scope = { query, site, since, until, signal, timeoutMs };
  const attempts: { provider: SearchProvider; search: () => Promise<(RankedResult | undefined)[]> }[] = [
    { provider: "bing", search: searchBing },
  ];
  if (kind === "news" && (site || since || until)) {
    attempts.unshift({ provider: "google-news", search: () => searchGoogleNews(scope, fetchResource) });
  } else if (kind === "web") {
    const alternate = { provider: "duckduckgo" as const,
      search: () => searchDuckDuckGoWeb({ ...scope, query: scopedQuery }, fetchResource) };
    if (site || since || until) attempts.unshift(alternate);
    else attempts.push(alternate);
  } else if (kind === "images") {
    attempts.push({ provider: "openverse", search: () => searchOpenverse(query, signal, timeoutMs, fetchResource) });
  }

  const images = kind === "images";
  const relevant = queryMatch(query, images);
  let selected: { provider: SearchProvider; results: RankedResult[]; strongCount: number; bestScore: number } | undefined;
  const failures: string[] = [];
  const emptyProviders: SearchProvider[] = [];
  for (const { provider, search } of attempts) {
    if (signal.aborted) break;
    let candidates;
    try { candidates = await search(); }
    catch (error) {
      options.signal?.throwIfAborted();
      failures.push(`${provider}: ${limitedText(error instanceof Error ? error.message : String(error), 300) ?? "Search failed."}`);
      continue;
    }
    const seen = new Set<string>();
    const matches: { hit: RankedResult; score: number; strong: boolean }[] = [];
    for (const hit of candidates) {
      if (!hit || (site && !matchesDomain(hit.sourceUrl ?? hit.url, site))) continue;
      const date = hit.date?.slice(0, 10);
      if ((since && (!date || date < since)) || (until && (!date || date > until))) continue;
      const match = kind === "news" && provider === "bing" ? { score: 0, strong: true } : relevant(hit);
      if (!match) continue;
      const identity = hit.imageUrl ?? hit.url;
      if (seen.has(identity)) continue;
      seen.add(identity);
      matches.push({ hit, ...match });
      if (!images && matches.length === limit) break;
    }
    if (images) matches.sort((a, b) => b.score - a.score);
    const top = matches.slice(0, limit);
    const results = top.map(({ hit }, index) => ({ ...hit, providerRank: hit.rank, rank: index + 1 }));
    const strongCount = top.filter(match => match.strong).length;
    const bestScore = top[0]?.score ?? 0;
    if (!results.length) emptyProviders.push(provider);
    const imageQuality = images && selected ? strongCount - selected.strongCount || bestScore - selected.bestScore : 0;
    if (!selected || (imageQuality || results.length - selected.results.length) > 0) {
      selected = { provider, results, strongCount, bestScore };
    }
    if ((images ? strongCount : results.length) >= Math.min(limit, 3) || (provider === "google-news" && results.length)) break;
  }
  options.signal?.throwIfAborted();
  if (!selected) throw new Error(failures.join("; ") || "Search timed out.");
  const { provider, results } = selected;
  const sourceReads = await Promise.all(results.slice(0, readTop).map(async hit => {
    try {
      const { page } = await read({ url: hit.url, signal });
      if (provider === "google-news" && matchesDomain(page.finalUrl, "news.google.com")) {
        throw new Error("Google News did not redirect to the publisher's article.");
      }
      if (site && !matchesDomain(page.finalUrl, site)) throw new Error("Source redirected outside the requested domain.");
      const text = rankedEvidenceText(page);
      return text ? { hit, url: page.finalUrl, text } : { hit, error: "Source yielded no extractable text." };
    } catch (error) {
      options.signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      return { hit, error: limitedText(message, 300) ?? "Source read failed." };
    }
  }));
  options.signal?.throwIfAborted();
  let sourcesLeft = sourceReads.filter(source => source.text !== undefined).length;
  let remaining = MAX_RANKED_EXCERPT_CHARS;
  for (const source of sourceReads) {
    if (source.text === undefined) {
      source.hit.evidence = { error: source.error };
      continue;
    }
    const budget = Math.min(MAX_SOURCE_EXCERPT_CHARS, Math.floor(remaining / sourcesLeft));
    const excerpt = rankedExcerpt(source.text, query, budget);
    source.hit.evidence = { url: source.url, excerpt };
    remaining -= excerpt.length;
    sourcesLeft--;
  }
  return {
    provider, kind, results,
    emptyProviders: !results.length ? emptyProviders : undefined,
    providerErrors: !results.length && failures.length ? failures : undefined,
  };
}

export function formatRankedResults(result: Awaited<ReturnType<typeof searchRankedWeb>>): string {
  const providerNames = { bing: "Bing", duckduckgo: "DuckDuckGo", "google-news": "Google News", openverse: "Openverse" };
  const header = result.provider === "google-news" ? "## Google News results" : `## ${providerNames[result.provider]} ${result.kind} results`;
  if (!result.results.length) {
    const empty = new Intl.ListFormat("en").format((result.emptyProviders ?? []).map(provider => providerNames[provider]));
    const outcome = empty ? `${empty} returned no matching results.` : "No returned results matched the query and filters.";
    return [header, outcome, ...(result.providerErrors ?? [])].join("\n\n");
  }
  const items = result.results.map(hit => {
    const date = [hit.publisher, hit.date?.slice(0, 10)].filter(Boolean).join(" · ");
    const images = hit.imageUrl ? `Image <${hit.imageUrl}>${hit.thumbnailUrl ? ` · Thumbnail <${hit.thumbnailUrl}>` : ""}` : "";
    const evidence = hit.evidence && ("excerpt" in hit.evidence
      ? `Source excerpt from <${hit.evidence.url}>\n\n${hit.evidence.excerpt}`
      : `Source read: ${hit.evidence.error}`);
    const link = hit.sourceUrl ? `Article via Google News <${hit.url}>\nPublisher <${hit.sourceUrl}>` : `<${hit.url}>`;
    return [`### ${hit.rank}. ${hit.title}\n\n${link}`, date, hit.snippet, images, evidence].filter(Boolean).join("\n\n");
  });
  return [header, ...items].join("\n\n");
}
