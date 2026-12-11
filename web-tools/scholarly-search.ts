import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { decodeWebText, fetchPublicJson, fetchPublicResource, PublicHttpError, publicRequestTimeout } from "./public-page.ts";
import { unpaywallAccess } from "./scholarly-access.ts";
import { openLibrary } from "./scholarly-books.ts";
import { httpLink, limitedText, list, record } from "./web-values.ts";
import { SCHOLAR_PROVIDERS } from "./tool-contract.ts";

export type ScholarProvider = typeof SCHOLAR_PROVIDERS[number];
type ScholarOptions = { query: string; provider?: ScholarProvider; limit?: number; timeoutMs?: number; signal?: AbortSignal };
export type Paper = {
  title: string;
  url: string;
  authors?: string[];
  abstract?: string;
  published?: string;
  journal?: string;
  doi?: string;
  pdfUrl?: string;
  arxivId?: string;
  pmid?: string;
  kind?: "book";
  openLibraryId?: string;
  access?: { label: string; url?: string };
};

export type ProviderRequest = { query: string; limit: number; signal: AbortSignal; timeoutMs: number };
const defaultTransport = { json: fetchPublicJson, resource: fetchPublicResource };
export type ScholarTransport = typeof defaultTransport;
let nextArxivRequest = 0;
const arxivFieldQuery = /\b(?:all|ti|au|abs|co|jr|cat|rn|id):/i;
const crossrefBookTypes = new Set(["book", "edited-book", "monograph", "reference-book"]);

function doiFromQuery(query?: string) {
  return /^(?:https?:\/\/doi\.org\/)?(10\.\d{4,9}\/\S+)$/i.exec(query ?? "")?.[1];
}

function childText(element: Element, selector: string, max?: number) {
  return limitedText(element.querySelector(selector)?.textContent?.replace(/\s+/g, " "), max);
}

function names(input: unknown, name: (author: Record<string, unknown>) => unknown): string[] {
  return list(input).slice(0, 20).flatMap(item => {
    const author = record(item);
    const result = author && limitedText(name(author), 120);
    return result ? [result] : [];
  });
}

function dateParts(value: unknown): string | undefined {
  const parts = list(list(record(value)?.["date-parts"])[0]);
  const [year, month, day] = parts;
  if (typeof year !== "number" || !Number.isSafeInteger(year)) return;
  const tail = [month, day].filter(part => typeof part === "number" && Number.isSafeInteger(part));
  return [String(year), ...tail.map(part => String(part).padStart(2, "0"))].join("-");
}

function cleanAbstract(value: unknown) {
  return typeof value === "string" ? limitedText(JSDOM.fragment(value).textContent?.replace(/\s+/g, " "), 2000) : undefined;
}

async function xml(url: URL, { signal, timeoutMs }: ProviderRequest, transport: typeof defaultTransport) {
  const page = await transport.resource({ url: url.href, signal, timeoutMs, accept: "application/atom+xml, application/xml, text/xml" });
  return new JSDOM(decodeWebText(page.body, page.contentType), { contentType: "application/xml" });
}

async function crossref({ query, limit, signal, timeoutMs }: ProviderRequest, transport: typeof defaultTransport): Promise<Paper[]> {
  const endpoint = new URL("https://api.crossref.org/works");
  const doi = doiFromQuery(query);
  if (doi) endpoint.pathname += `/${encodeURIComponent(doi)}`;
  else {
    endpoint.searchParams.set("query.bibliographic", query);
    endpoint.searchParams.set("rows", String(limit));
    endpoint.searchParams.set("select", "title,URL,DOI,author,published,container-title,abstract,link,type");
  }
  let response;
  try {
    response = record(await transport.json({ url: endpoint.href, signal, timeoutMs }));
  } catch (error) {
    if (doi && error instanceof PublicHttpError && error.statusCode === 404) return [];
    throw error;
  }
  const message = record(response?.message);
  if (!message || (!doi && !Array.isArray(message.items))) throw new Error("Crossref returned an unexpected response.");
  return (doi ? [message] : list(message.items)).flatMap(value => {
    const item = record(value);
    const title = limitedText(list(item?.title)[0]);
    const doi = limitedText(item?.DOI);
    const url = httpLink(item?.URL) ?? (doi ? httpLink(`https://doi.org/${doi}`) : undefined);
    if (!title || !url) return [];
    const pdfUrl = list(item?.link).map(link => record(link)).filter(link =>
      typeof link?.["content-type"] === "string" && /^application\/pdf(?:\s*;|$)/i.test(link["content-type"]),
    ).map(link => httpLink(link?.URL)).find(Boolean);
    return [{
      title, url, doi, published: dateParts(item?.published), journal: limitedText(list(item?.["container-title"])[0]),
      authors: names(item?.author, author => [author.given, author.family].filter(Boolean).join(" ") || author.name),
      abstract: cleanAbstract(item?.abstract), pdfUrl,
      kind: typeof item?.type === "string" && crossrefBookTypes.has(item.type) ? "book" : undefined,
    }];
  });
}

async function arxiv(request: ProviderRequest, transport: typeof defaultTransport): Promise<Paper[]> {
  const { query, limit, signal } = request;
  const endpoint = new URL("https://export.arxiv.org/api/query");
  const terms = query.match(/"[^"]+"|[^\s"]+/g) ?? [];
  if (!terms.length) return [];
  // Bind each term to all: so plain text cannot fall through to a one-token match.
  const arxivQuery = arxivFieldQuery.test(query) ? query : terms.map(term => {
    const text = term.replace(/^"|"$/g, "").replaceAll("\\", "\\\\");
    return `all:"${text}"`;
  }).join(" AND ");
  endpoint.searchParams.set("search_query", arxivQuery);
  endpoint.searchParams.set("max_results", String(limit));
  const now = performance.now();
  const start = Math.max(now, nextArxivRequest);
  nextArxivRequest = start + 3000;
  if (start > now) await delay(start - now, undefined, { signal });
  const dom = await xml(endpoint, request, transport);
  try {
    const doc = dom.window.document;
    if (doc.documentElement.localName !== "feed") throw new Error("arXiv returned an unexpected response.");
    return Array.from(doc.querySelectorAll("entry")).flatMap(entry => {
      const title = childText(entry, "title");
      const url = httpLink(childText(entry, "id"));
      if (title === "Error") throw new Error(`arXiv query failed: ${childText(entry, "summary") ?? "unknown error"}`);
      if (!title || !url) return [];
      return [{
        title, url, arxivId: new URL(url).pathname.replace(/^\/abs\//, ""),
        authors: Array.from(entry.querySelectorAll("author > name")).slice(0, 20)
          .map(name => limitedText(name.textContent, 120)).filter((name): name is string => Boolean(name)),
        published: childText(entry, "published"), abstract: childText(entry, "summary", 2000),
        pdfUrl: httpLink(entry.querySelector('link[title="pdf"]')?.getAttribute("href")),
      }];
    });
  } finally { dom.window.close(); }
}

async function semanticScholar({ query, limit, signal, timeoutMs }: ProviderRequest, transport: typeof defaultTransport): Promise<Paper[]> {
  const endpoint = new URL("https://api.semanticscholar.org/graph/v1/paper/search");
  endpoint.searchParams.set("query", query);
  endpoint.searchParams.set("limit", String(limit));
  endpoint.searchParams.set("fields", "title,url,abstract,authors,publicationDate,year,venue,externalIds,openAccessPdf,publicationTypes");
  const apiKey = process.env.SEMANTIC_SCHOLAR_API_KEY;
  let response;
  try {
    response = record(await transport.json({ url: endpoint.href, signal, timeoutMs, headers: apiKey ? { "x-api-key": apiKey } : undefined }));
  } catch (error) {
    if (error instanceof PublicHttpError && error.statusCode === 429) {
      throw new Error(apiKey ? "Semantic Scholar rate limit reached." :
        "Semantic Scholar rate limit reached. An optional SEMANTIC_SCHOLAR_API_KEY uses the authenticated quota.", { cause: error });
    }
    throw error;
  }
  if (!Array.isArray(response?.data) && response?.total !== 0) throw new Error("Semantic Scholar returned an unexpected response.");
  return list(response?.data).flatMap(value => {
    const item = record(value);
    const title = limitedText(item?.title);
    const url = httpLink(item?.url);
    if (!title || !url) return [];
    const ids = record(item?.externalIds);
    const pdfUrl = httpLink(record(item?.openAccessPdf)?.url);
    return [{
      title, url, authors: names(item?.authors, author => author.name), abstract: limitedText(item?.abstract, 2000),
      published: limitedText(item?.publicationDate) ?? (typeof item?.year === "number" ? String(item.year) : undefined),
      journal: limitedText(item?.venue), doi: limitedText(ids?.DOI), arxivId: limitedText(ids?.ArXiv), pmid: limitedText(ids?.PubMed),
      pdfUrl, access: pdfUrl ? { label: "Open access via Semantic Scholar", url: pdfUrl } : undefined,
      kind: list(item?.publicationTypes).includes("Book") ? "book" : undefined,
    }];
  });
}

async function pubmed(request: ProviderRequest, transport: typeof defaultTransport): Promise<Paper[]> {
  const { query, limit, signal, timeoutMs } = request;
  const endpoint = new URL("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi");
  endpoint.search = new URLSearchParams({ db: "pubmed", retmode: "json", retmax: String(limit), sort: "relevance", term: query }).toString();
  const response = record(await transport.json({ url: endpoint.href, signal, timeoutMs }));
  const search = record(response?.esearchresult);
  if (!Array.isArray(search?.idlist)) throw new Error("PubMed returned an unexpected search response.");
  const ids = list(search.idlist).filter((id): id is string => typeof id === "string" && /^\d+$/.test(id)).slice(0, limit);
  if (!ids.length) return [];
  endpoint.pathname = "/entrez/eutils/efetch.fcgi";
  endpoint.search = new URLSearchParams({ db: "pubmed", retmode: "xml", id: ids.join(",") }).toString();
  const dom = await xml(endpoint, request, transport);
  try {
    const doc = dom.window.document;
    if (doc.documentElement.localName !== "PubmedArticleSet") throw new Error("PubMed returned an unexpected article response.");
    const articles = new Map<string, Paper>();
    for (const article of doc.querySelectorAll("PubmedArticle")) {
      const pmid = childText(article, "MedlineCitation > PMID");
      const title = childText(article, "ArticleTitle");
      if (!pmid || !/^\d+$/.test(pmid) || !title) continue;
      const date = article.querySelector("ArticleDate, JournalIssue > PubDate");
      const published = date && (childText(date, "MedlineDate") ??
        ["Year", "Month", "Day"].map(field => childText(date, field)).filter(Boolean).join(" "));
      const abstract = Array.from(article.querySelectorAll("Abstract > AbstractText"), node => {
        const text = node.textContent?.replace(/\s+/g, " ").trim();
        const label = node.getAttribute("Label");
        return label && text ? `${label}: ${text}` : text;
      }).filter(Boolean).join("\n\n");
      articles.set(pmid, {
        title, pmid, url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
        published: published || undefined, journal: childText(article, "Article > Journal > Title"),
        doi: childText(article, 'ArticleId[IdType="doi"]'), abstract: limitedText(abstract, 2000),
        authors: Array.from(article.querySelectorAll("AuthorList > Author")).slice(0, 20).flatMap(author => {
          const name = childText(author, "CollectiveName") ??
            ["ForeName", "LastName"].map(field => childText(author, field)).filter(Boolean).join(" ");
          return name ? [name] : [];
        }),
      });
    }
    return ids.flatMap(id => articles.get(id) ?? []);
  } finally { dom.window.close(); }
}

const providers = { crossref, arxiv, semantic_scholar: semanticScholar, pubmed, open_library: openLibrary };
const providerNames = { arxiv: "arXiv", crossref: "Crossref", pubmed: "PubMed", semantic_scholar: "Semantic Scholar", open_library: "Open Library" };

type ProviderResult = { provider: ScholarProvider; papers: Paper[]; retried?: boolean; error?: string };
type MergedPaper = { paper: Paper; ranks: Map<ScholarProvider, number> };

function normalizedText(text: string) {
  return text.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function containsTitle(title: string, phrase: string) {
  return Boolean(phrase) && ` ${title} `.includes(` ${phrase} `);
}

function relaxedTitleQuery(query: string) {
  const quoted = /^["“]([^"”]+)["”]\s+(.+)$/u.exec(query);
  const outsideTitle = quoted?.[2] ?? query;
  if (/\b[A-Za-z][\w-]*:\S|\[[^\]]+\]|\b(?:AND|OR|NOT|ANDNOT)\b/.test(outsideTitle)) return;
  const byline = /^(.+?)\s+by\s+\p{Lu}[\p{L}\p{M}'’-]*(?:\s+\p{Lu}[\p{L}\p{M}'’-]*)*$/u.exec(query);
  const inferred = /^(.+?[\p{Ll}\p{M}])\s+\p{Lu}[\p{L}\p{M}'’-]*(?:\s+\p{Lu}[\p{L}\p{M}'’-]*)?$/u.exec(query);
  const title = quoted?.[1] ?? byline?.[1] ?? inferred?.[1];
  if (!title) return;
  const words = title.trim().split(/\s+/);
  // Plain unpunctuated input only has a likely boundary in a sentence-case title.
  if (!quoted && !byline && (words.length < 2 || words.slice(1).some(word => /^\p{Lu}/u.test(word)))) return;
  return words.join(" ") || undefined;
}

function identifiers(paper: Paper) {
  return [doiFromQuery(paper.doi)?.toLowerCase(), paper.arxivId?.toLowerCase().replace(/v\d+$/, ""), paper.pmid, paper.openLibraryId];
}

function titlesAgree(a: Paper, b: Paper) {
  const title = normalizedText(a.title);
  if (!title || title !== normalizedText(b.title)) return false;
  // Identical titles can refer to unrelated books, editions, or articles.
  const known = identifiers(b);
  if (identifiers(a).some((id, index) => id && known[index] && id !== known[index])) return false;
  const author = (name: string) => normalizedText(name.split(",")[0]).split(" ").at(-1);
  if (a.authors?.length && b.authors?.length && author(a.authors[0]) !== author(b.authors[0])) return false;
  const yearA = a.published?.match(/\b\d{4}\b/)?.[0];
  const yearB = b.published?.match(/\b\d{4}\b/)?.[0];
  return !yearA || !yearB || yearA === yearB;
}

function mergePaper(group: MergedPaper, duplicate: MergedPaper) {
  const { paper } = group;
  const newer = duplicate.paper;
  if (!paper.authors?.length) paper.authors = newer.authors;
  paper.abstract ??= newer.abstract;
  paper.published ??= newer.published;
  paper.journal ??= newer.journal;
  paper.kind ??= newer.kind;
  paper.doi ??= newer.doi;
  paper.arxivId ??= newer.arxivId;
  paper.pmid ??= newer.pmid;
  paper.openLibraryId ??= newer.openLibraryId;
  if (newer.pdfUrl && newer.access?.url === newer.pdfUrl) {
    paper.pdfUrl = newer.pdfUrl;
    paper.access = newer.access;
  } else {
    paper.pdfUrl ??= newer.pdfUrl;
    paper.access ??= newer.access;
  }
  for (const [provider, rank] of duplicate.ranks) {
    group.ranks.set(provider, Math.min(rank, group.ranks.get(provider) ?? rank));
  }
}

function mergeResults(query: string, outcomes: ProviderResult[], limit: number, relaxedPhrase: string) {
  const groups: MergedPaper[] = [];
  const retried = new Set(outcomes.filter(outcome => outcome.retried).map(outcome => outcome.provider));
  const ordered = [...outcomes.filter(outcome => !outcome.retried), ...outcomes.filter(outcome => outcome.retried)];
  for (const { provider, papers } of ordered) {
    for (const [rank, paper] of papers.entries()) {
      const ids = identifiers(paper);
      const identified = groups.filter(group => identifiers(group.paper).some((id, index) => id && id === ids[index]));
      const sameTitle = identified.length ? [] : groups.filter(group => titlesAgree(group.paper, paper));
      const group = identified[0] ?? (sameTitle.length === 1 ? sameTitle[0] : undefined);
      const hit = { paper: { ...paper }, ranks: new Map([[provider, rank]]) };
      if (!group) groups.push(hit);
      else {
        mergePaper(group, hit);
        for (const duplicate of identified.slice(1)) {
          mergePaper(group, duplicate);
          groups.splice(groups.indexOf(duplicate), 1);
        }
      }
    }
  }
  const title = normalizedText(query);
  const ranked = groups.map(({ paper, ranks }) => {
    const paperTitle = normalizedText(paper.title);
    const titleMatch = paperTitle === title ? 3 : containsTitle(paperTitle, title) ? 2 :
      retried.size && containsTitle(paperTitle, relaxedPhrase) ? 1 : 0;
    const score = [...ranks.values()].reduce((score, rank) => score + 1 / (10 + rank), 0);
    const sources = [...ranks.keys()];
    return { ...paper, sources, relaxed: sources.every(provider => retried.has(provider)), titleMatch, score };
  });
  if (outcomes.length > 1) ranked.sort((a, b) => b.titleMatch - a.titleMatch || Number(a.relaxed) - Number(b.relaxed) || b.score - a.score);
  return ranked.slice(0, limit).map(({ titleMatch, score, ...paper }) => paper);
}

export async function searchScholarly(options: ScholarOptions, transport = defaultTransport) {
  const query = options.query?.trim();
  if (!query || Buffer.byteLength(query) > 2048) throw new Error("Scholarly query must be 1–2048 UTF-8 bytes.");
  const provider = options.provider ?? (doiFromQuery(query) ? "crossref" : arxivFieldQuery.test(query) ? "arxiv" : undefined);
  if (provider !== undefined && !SCHOLAR_PROVIDERS.includes(provider)) {
    throw new Error(`provider must be one of ${SCHOLAR_PROVIDERS.join(", ")}.`);
  }
  const limit = options.limit ?? 8;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error("Scholarly search limit must be 1–20.");
  const timeoutMs = publicRequestTimeout(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const request = { query, limit, signal, timeoutMs };
  const queriedProviders = provider ? [provider] : [...SCHOLAR_PROVIDERS];
  const relaxedQuery = provider === undefined ? relaxedTitleQuery(query) : undefined;
  const relaxedPhrase = relaxedQuery ? normalizedText(relaxedQuery) : "";
  const outcomes = await Promise.all(queriedProviders.map(async (provider): Promise<ProviderResult> => {
    let retried = false;
    try {
      let papers = await providers[provider](request, transport);
      if (!papers.length && relaxedQuery && relaxedPhrase && !signal.aborted) {
        retried = true;
        papers = await providers[provider]({ ...request, query: relaxedQuery }, transport);
        papers = papers.filter(paper => containsTitle(normalizedText(paper.title), relaxedPhrase));
      }
      return { provider, retried, papers: papers.slice(0, limit) };
    } catch (error) {
      options.signal?.throwIfAborted();
      if (options.provider) throw error;
      const message = deadline.aborted ? "Search timed out." :
        limitedText(error instanceof Error ? error.message : String(error), 300) ?? "Search failed.";
      return { provider, retried, papers: [], error: retried ? `Relaxed query failed. ${message}` : message };
    }
  }));
  options.signal?.throwIfAborted();
  const papers = mergeResults(query, outcomes, limit, relaxedPhrase);
  const emptyProviders = outcomes.filter(outcome => !outcome.error && !outcome.papers.length).map(outcome => outcome.provider);
  const providerErrors = outcomes.flatMap(outcome => outcome.error ? [{ provider: outcome.provider, message: outcome.error }] : []);
  const retriedProviders = outcomes.filter(outcome => outcome.retried).map(outcome => outcome.provider);
  const relaxation = relaxedQuery && retriedProviders.length ? { query: relaxedQuery, providers: retriedProviders } : undefined;

  const email = process.env.UNPAYWALL_EMAIL?.trim();
  let accessFailures = 0;
  if (email && !signal.aborted) {
    const lookups = papers.flatMap(paper => {
      const doi = doiFromQuery(paper.doi);
      return doi ? [{ paper, doi }] : [];
    }).slice(0, 3);
    const checked = await Promise.allSettled(lookups.map(async ({ paper, doi }) => {
      const access = await unpaywallAccess(doi, email, request, transport);
      Object.assign(paper, access);
    }));
    accessFailures = checked.filter(result => result.status === "rejected").length;
  }
  options.signal?.throwIfAborted();
  return { provider, papers, queriedProviders, emptyProviders, providerErrors, accessFailures, relaxation };
}

export function formatScholarlyResults(result: Awaited<ReturnType<typeof searchScholarly>>): string {
  const header = result.provider ? `## ${providerNames[result.provider]} results` : "## Scholarly search results";
  const names = (providers: ScholarProvider[]) => new Intl.ListFormat("en").format(providers.map(provider => providerNames[provider]));
  const outcomes = [
    `Searched ${names(result.queriedProviders)}.`,
    result.relaxation ? `Retried ${names(result.relaxation.providers)} with title only after no matches: “${result.relaxation.query}”.` : "",
    result.emptyProviders.length ? `${names(result.emptyProviders)} returned no matching records.` : "",
    ...result.providerErrors.map(({ provider, message }) => `${providerNames[provider]}: ${message}`),
    result.accessFailures ? `Unpaywall could not check open access for ${result.accessFailures} DOI result(s).` : "",
  ].filter(Boolean);
  if (!result.papers.length) return [header, "No matching scholarly records.", ...outcomes].join("\n\n");
  const items = result.papers.map((paper, index) => {
    const citation = [paper.authors?.join(", "), paper.journal, paper.published].filter(Boolean).join(" · ");
    const ids = [
      paper.doi && `DOI ${paper.doi}`, paper.arxivId && `arXiv ${paper.arxivId}`, paper.pmid && `PMID ${paper.pmid}`,
      paper.openLibraryId && `Open Library ${paper.openLibraryId}`,
    ].filter(Boolean).join(" · ");
    const access = paper.access && (paper.access.url && paper.access.url !== paper.pdfUrl && paper.access.url !== paper.url
      ? `${paper.access.label} <${paper.access.url}>` : paper.access.label);
    return [`### ${index + 1}. ${paper.title}\n\n<${paper.url}>`, citation, ids,
      [paper.kind === "book" ? "Book" : "", `Indexed by ${names(paper.sources)}`].filter(Boolean).join(" · "),
      paper.relaxed && "Found with the title-only retry.", paper.pdfUrl && `PDF <${paper.pdfUrl}>`, access, paper.abstract].filter(Boolean).join("\n\n");
  });
  return [header, ...outcomes, ...items].join("\n\n");
}
