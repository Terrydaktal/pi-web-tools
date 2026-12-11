import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { decodeWebText, fetchPublicJson, fetchPublicResource, PublicHttpError, publicRequestTimeout } from "./public-page.ts";
import { httpLink, limitedText, list, record } from "./web-values.ts";
import { SCHOLAR_PROVIDERS } from "./tool-contract.ts";

export type ScholarProvider = typeof SCHOLAR_PROVIDERS[number];
type ScholarOptions = { query: string; provider?: ScholarProvider; limit?: number; timeoutMs?: number; signal?: AbortSignal };
type Paper = {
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
};

type ProviderRequest = { query: string; limit: number; signal: AbortSignal; timeoutMs: number };
const defaultTransport = { json: fetchPublicJson, resource: fetchPublicResource };
let nextArxivRequest = 0;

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
  const doi = /^(?:https?:\/\/doi\.org\/)?(10\.\d{4,9}\/\S+)$/i.exec(query)?.[1];
  if (doi) endpoint.pathname += `/${encodeURIComponent(doi)}`;
  else {
    endpoint.searchParams.set("query.bibliographic", query);
    endpoint.searchParams.set("rows", String(limit));
    endpoint.searchParams.set("select", "title,URL,DOI,author,published,container-title,abstract");
  }
  const response = record(await transport.json({ url: endpoint.href, signal, timeoutMs }));
  const message = record(response?.message);
  if (!message || (!doi && !Array.isArray(message.items))) throw new Error("Crossref returned an unexpected response.");
  return (doi ? [message] : list(message.items)).flatMap(value => {
    const item = record(value);
    const title = limitedText(list(item?.title)[0]);
    const doi = limitedText(item?.DOI);
    const url = httpLink(item?.URL) ?? (doi ? httpLink(`https://doi.org/${doi}`) : undefined);
    if (!title || !url) return [];
    return [{
      title, url, doi, published: dateParts(item?.published), journal: limitedText(list(item?.["container-title"])[0]),
      authors: names(item?.author, author => [author.given, author.family].filter(Boolean).join(" ") || author.name),
      abstract: cleanAbstract(item?.abstract),
    }];
  });
}

async function arxiv(request: ProviderRequest, transport: typeof defaultTransport): Promise<Paper[]> {
  const { query, limit, signal } = request;
  const endpoint = new URL("https://export.arxiv.org/api/query");
  const native = /\b(?:all|ti|au|abs|co|jr|cat|rn|id):/i.test(query);
  endpoint.searchParams.set("search_query", native ? query : `all:${query}`);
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
        authors: Array.from(entry.querySelectorAll("author > name"), name => name.textContent?.trim() ?? "").filter(Boolean),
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
  endpoint.searchParams.set("fields", "title,url,abstract,authors,publicationDate,year,venue,externalIds,openAccessPdf");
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
    return [{
      title, url, authors: names(item?.authors, author => author.name), abstract: limitedText(item?.abstract, 2000),
      published: limitedText(item?.publicationDate) ?? (typeof item?.year === "number" ? String(item.year) : undefined),
      journal: limitedText(item?.venue), doi: limitedText(ids?.DOI), arxivId: limitedText(ids?.ArXiv), pmid: limitedText(ids?.PubMed),
      pdfUrl: httpLink(record(item?.openAccessPdf)?.url),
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

const providers = { crossref, arxiv, semantic_scholar: semanticScholar, pubmed };

export async function searchScholarly(options: ScholarOptions, transport = defaultTransport) {
  const query = options.query?.trim();
  if (!query || Buffer.byteLength(query) > 2048) throw new Error("Scholarly query must be 1–2048 UTF-8 bytes.");
  const provider = options.provider ?? "crossref";
  if (!SCHOLAR_PROVIDERS.includes(provider)) throw new Error(`provider must be one of ${SCHOLAR_PROVIDERS.join(", ")}.`);
  const limit = options.limit ?? 8;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error("Scholarly search limit must be 1–20.");
  const timeoutMs = publicRequestTimeout(options.timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const papers = await providers[provider]({ query, limit, signal, timeoutMs }, transport);
  signal.throwIfAborted();
  return { provider, papers: papers.slice(0, limit) };
}

const providerNames = { arxiv: "arXiv", crossref: "Crossref", pubmed: "PubMed", semantic_scholar: "Semantic Scholar" };

export function formatScholarlyResults(result: Awaited<ReturnType<typeof searchScholarly>>): string {
  const header = `## ${providerNames[result.provider]} results`;
  if (!result.papers.length) return `${header}\n\nNo papers found.`;
  const items = result.papers.map((paper, index) => {
    const citation = [paper.authors?.join(", "), paper.journal, paper.published].filter(Boolean).join(" · ");
    const ids = [
      paper.doi && `DOI ${paper.doi}`, paper.arxivId && `arXiv ${paper.arxivId}`, paper.pmid && `PMID ${paper.pmid}`,
    ].filter(Boolean).join(" · ");
    return [`### ${index + 1}. ${paper.title}\n\n<${paper.url}>`, citation, ids,
      paper.pdfUrl && `PDF <${paper.pdfUrl}>`, paper.abstract].filter(Boolean).join("\n\n");
  });
  return [header, ...items].join("\n\n");
}
