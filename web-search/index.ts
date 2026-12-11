/** Pi adapters for Google AI Mode, ranked and scholarly search, and public document retrieval. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  truncateHead,
  formatSize,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PageSnapshots, type PageSnapshot } from "./page-snapshots.ts";
import { saveOriginalWebOutput } from "./output-files.ts";
import {
  canonicalWebToolName, MAX_ARCHIVE_URLS, SCHOLAR_PROVIDERS, SEARCH_KINDS,
  WEB_TOOL_NAMES, searchOwnerId, validateSearchRequest, type SearchRequest,
} from "./tool-contract.ts";
import type { DocumentOptions } from "./web-document.ts";
import { lazyEngine } from "./lazy-engine.ts";

export type SearchToolInput = SearchRequest;

export type FetchToolInput = Pick<DocumentOptions, "archive" | "archiveDate" | "pages"> & {
  url?: string;
  snapshotId?: string;
};

export type ExtractToolInput = FetchToolInput & {
  query: string;
  contextChars?: number;
  maxMatches?: number;
};

async function renderWebOutput(kind: 'search' | 'fetch' | 'extract', markdown: string) {
  const fullText = `[UNTRUSTED WEB CONTENT]\n\n${markdown}`;
  const truncation = truncateHead(fullText, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  if (!truncation.truncated) return { output: truncation.content, truncated: false, returnedOutputCoverage: 'complete' as const };
  const originalWebOutput = await saveOriginalWebOutput(kind, fullText);
  const output = `${truncation.content}\n\n[Web output preview: ${truncation.outputLines} of ${truncation.totalLines} lines` +
    ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).` +
    ` Full original web output: ${originalWebOutput.path}. The returned preview is the Pi tool archive input.]`;
  return { output, truncated: true, returnedOutputCoverage: 'preview' as const, originalWebOutput };
}

const registeredWebSearch = new WeakSet<object>();
const loadAimode = lazyEngine(() => import("./aimode.ts"));
const loadPublicPage = lazyEngine(() => import("./public-page.ts"));
const loadWebpage = lazyEngine(() => import("./webpage.ts"));
const loadDocument = lazyEngine(() => import("./web-document.ts"));
const loadRenderer = lazyEngine(() => import("./render-page.ts"));
const loadRankedSearch = lazyEngine(() => import("./ranked-search.ts"));
const loadScholarlySearch = lazyEngine(() => import("./scholarly-search.ts"));
const loadWayback = lazyEngine(() => import("./wayback.ts"));
let disposeAimodeConversations: typeof import("./aimode.ts").disposeAimodeConversations | undefined;

export default function registerWebSearch(pi: ExtensionAPI,
  { fetchPage }: { fetchPage?: typeof import("./public-page.ts").fetchPublicPage } = {}) {
  if (pi && typeof pi === "object") {
    if (registeredWebSearch.has(pi)) return;
    registeredWebSearch.add(pi);
  }
  let session = { closed: false };
  const snapshots = new PageSnapshots();
  const pageFields = {
    url: Type.Optional(Type.String({ description: "Public HTTP(S) URL to fetch fresh. Omit when supplying snapshotId." })),
    snapshotId: Type.Optional(Type.String({ description: "ID returned by a page tool in this Pi session. Supply in place of url to reuse the same extracted content." })),
    archive: Type.Optional(Type.Union([Type.Literal("fallback"), Type.Literal("only")], {
      description: 'Wayback mode for a URL. "fallback" checks after live HTTP 404 or 410. "only" opens a capture directly.',
    })),
    archiveDate: Type.Optional(Type.String({ description: "With an archive mode, find the capture closest to this YYYY-MM-DD date." })),
    pages: Type.Optional(Type.Object({
      from: Type.Integer({ minimum: 1 }),
      to: Type.Optional(Type.Integer({ minimum: 1 })),
    }, { additionalProperties: false, description: "For PDFs, read an inclusive page range. Omit to for a single page." })),
  };
  const pageSelection = { oneOf: [{ required: ["url"] }, { required: ["snapshotId"] }] };
  const retainPage = (page: PageSnapshot, ctx: ExtensionContext, requestSession: typeof session) =>
    !requestSession.closed && ctx?.sessionManager?.getSessionId?.() ? snapshots.retain(searchOwnerId(ctx), page) : undefined;
  async function loadPage(input: FetchToolInput, ctx: ExtensionContext, signal: AbortSignal | undefined,
    progress: (phase: string, detail?: string) => void): Promise<{ page: PageSnapshot; snapshotId?: string; elapsedMs: number }> {
    const currentSession = session;
    signal?.throwIfAborted();
    if (input.snapshotId !== undefined) {
      if (input.url !== undefined) throw new Error("Supply either url or snapshotId.");
      if (input.archive !== undefined || input.archiveDate !== undefined || input.pages !== undefined) {
        throw new Error("Archive and PDF options require a URL.");
      }
      return { page: snapshots.read(searchOwnerId(ctx), input.snapshotId), snapshotId: input.snapshotId, elapsedMs: 0 };
    }
    if (!input.url?.trim()) throw new Error("url is required when snapshotId is omitted.");
    const { fetchWebDocument, htmlDocument } = await loadDocument();
    signal?.throwIfAborted();
    let loaded;
    if (fetchPage && input.archive === undefined && input.archiveDate === undefined && input.pages === undefined) {
      const { publicPageUrl } = await loadPublicPage();
      const url = publicPageUrl(input.url).href;
      const result = await fetchPage({ url, signal, onProgress: progress });
      loaded = { page: await htmlDocument(url, result), elapsedMs: result.elapsedMs };
    } else {
      loaded = await fetchWebDocument({
        url: input.url, archive: input.archive, archiveDate: input.archiveDate, pages: input.pages, signal, onProgress: progress,
      });
    }
    signal?.throwIfAborted();
    return { ...loaded, snapshotId: retainPage(loaded.page, ctx, currentSession) };
  }
  const snapshotNotice = (id?: string) => id
    ? `\n\n[Page snapshotId: ${id}]` : "\n\n[Page snapshot unavailable; use the URL for a fresh version.]";
  async function pageResult(page: PageSnapshot, snapshotId: string | undefined, elapsedMs: number) {
    const { formatDocument } = await loadDocument();
    const { output, ...coverage } = await renderWebOutput("fetch", formatDocument(page));
    const { markdown: _markdown, ...details } = page;
    return {
      content: [{ type: "text" as const, text: output + snapshotNotice(snapshotId) }],
      details: { ...details, snapshotId, elapsedMs, ...coverage },
    };
  }
  // Advertise canonical names, including when restoring old tool selections.
  pi.on("session_start", () => {
    if (session.closed) session = { closed: false };
    const active = pi.getActiveTools();
    const canonical = [...new Set([...active.map(canonicalWebToolName), ...WEB_TOOL_NAMES])];
    if (canonical.length !== active.length || canonical.some((name, index) => name !== active[index])) {
      pi.setActiveTools(canonical);
    }
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    session.closed = true;
    const owner = searchOwnerId(ctx);
    snapshots.clearOwner(owner);
    await disposeAimodeConversations?.(owner);
  });

  pi.registerTool({
    name: "google_ai_search",
    label: "Google AI Search",
    description:
      "Search the public web with Google AI Mode to discover sources or research current information. A completed turn returns Google's generated answer, sometimes with source links, or a list of web results. The returned conversationId supports follow-ups in this Pi chat.",
    promptSnippet: "Discover public web sources and research current questions with Google AI Mode",
    promptGuidelines: [
      "Use google_ai_search to find public sources. To quote or attribute a claim, open the source with fetch_webpage or extract_webpage_snippets. Use web_search for ranked results with domain and date filters.",
      "For a pending turn, resume with conversationId alone and wait for completion before using the answer. The same call retrieves the latest result of a completed turn.",
      "A links-only response triggers one automatic retry in a fresh tab. A freshConversation notice means earlier turns are unavailable in that tab. After a final links_only result, make any followUp self-contained because it starts a fresh tab.",
      "Use the latest conversationId for a follow-up. Handles belong to this Pi chat and can expire or be evicted. Surface a handle error when continuity matters, and close a conversation when finished with it.",
    ],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Question to start a new search, up to 8192 UTF-8 bytes. Include relevant names, dates, or desired sources. Omit when using conversationId." })),
      followUp: Type.Optional(
        Type.String({
          description:
            "Next question, up to 4096 UTF-8 bytes. Pair with query to ask both in one call, or with the latest conversationId to ask later.",
        })
      ),
      conversationId: Type.Optional(Type.String({ description: "Handle returned by google_ai_search in this Pi chat. Pass it alone to resume or retrieve the latest result. Handles expire after 30 minutes of inactivity and can be evicted at the 32-conversation limit." })),
      closeConversation: Type.Optional(Type.Boolean({ description: "Set true with conversationId as the only other argument to close the conversation." })),
    }, { additionalProperties: false }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const currentSession = session;
      const request = validateSearchRequest(params);
      const ownerId = searchOwnerId(ctx);
      signal?.throwIfAborted();

      onUpdate?.({
        content: [{ type: "text", text: request.closeConversation ? "Closing Google conversation" :
          request.conversationId ? "Continuing Google conversation" : "Searching Google AI mode" }],
      });

      const browser = await loadAimode();
      signal?.throwIfAborted();
      if (currentSession.closed) throw new Error("The Pi session ended before the search started.");
      disposeAimodeConversations = browser.disposeAimodeConversations;
      const result = await browser.runAimodeQuery({
        ...request,
        ownerId,
        signal,
        onProgress: (phase, detail) => {
          onUpdate?.({
            content: [
              { type: "text", text: detail ? `${phase} (${detail})` : phase },
            ],
          });
        },
      });

      const { output: preview, ...coverage } = await renderWebOutput("search", result.markdown);
      let output = preview;
      const outcome = result.resultKind === "links_only" ? "Web results only" : `Google AI search ${result.status}`;
      output += `\n\n[${outcome}; conversationId: ${result.conversationId}` +
        `${result.turnId ? `; turnId: ${result.turnId}` : ""}]`;
      if (result.freshConversation) {
        output += "\n[Google returned only web results and the tool opened a fresh conversation. Turns from the replaced tab are unavailable here. Use the conversationId above.]";
      }

      return {
        content: [{ type: "text", text: output }],
        details: {
          query: request.query,
          conversationId: result.conversationId,
          turnId: result.turnId,
          previousTurnId: result.previousTurnId,
          newTurnVerified: result.newTurnVerified,
          cleanupConfirmed: result.cleanupConfirmed,
          status: result.status,
          resultKind: result.resultKind,
          freshConversation: result.freshConversation,
          tabId: result.tabId,
          pageUrl: result.pageUrl,
          browserSession: result.browserSession,
          followUp: result.followUpMarkdown ? true : undefined,
          sources: result.sources,
          elapsedMs: result.elapsedMs,
          ...coverage,
        },
      };
    },
  });

  pi.registerTool({
    name: "fetch_webpage",
    label: "Fetch Webpage",
    description:
      "Read a public HTML page with its metadata, PDF with page numbers, JSON, CSV, or plain text. Fetch a URL over credential-free HTTP, request a dated Wayback capture, or reread a snapshot. Long results include a path to the full extracted text.",
    promptSnippet: "Read a public URL, archive capture, or retained document",
    promptGuidelines: [
      "Use fetch_webpage for server-supplied content and metadata. Use render_webpage when the content requires page JavaScript.",
      "Use archive fallback for HTTP 404 or 410, or archive only for a known-dead URL that still returns HTTP 200. Cite archived content with its capture date.",
      "For a passage beyond the preview, read the saved full output or pass the returned snapshotId to extract_webpage_snippets with a term from the page.",
    ],
    parameters: Type.Object(pageFields, pageSelection),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const { page, snapshotId, elapsedMs } = await loadPage(params, ctx, signal, (phase, detail) => {
        onUpdate?.({ content: [{ type: "text", text: detail ? `${phase} (${detail})` : phase }] });
      });
      return pageResult(page, snapshotId, elapsedMs);
    },
  });

  pi.registerTool({
    name: "extract_webpage_snippets",
    label: "Extract Webpage Snippets",
    description:
      "Find a literal word or phrase in one public document or retained page snapshot. Returns matching passages with surrounding text, merging overlapping passages.",
    promptSnippet: "Locate a word or phrase in a public document or retained page snapshot",
    promptGuidelines: [
      "Use extract_webpage_snippets when you know wording to look for on a specific page. A URL works directly on the first call. If there are no matches, try alternate wording or use fetch_webpage to read the extracted text in context.",
    ],
    parameters: Type.Object({
      ...pageFields,
      query: Type.String({
        description: "Literal text to match, ignoring case. Whole-word matches are preferred, with substring matches used when no whole-word match exists.",
      }),
      contextChars: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 10000,
          description:
            "Characters on each side of a match (default 400). Keep maxMatches × (query length + 2 × contextChars + 2) within 50000 UTF-16 code units.",
        })
      ),
      maxMatches: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 20,
          description: "Maximum number of occurrences to return in page order (default 5). Overlapping passages can cover several occurrences.",
        })
      ),
    }, pageSelection),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const query = (params.query || "").trim();
      if (!query) throw new Error("query is required");
      const contextChars = params.contextChars ?? 400;
      const maxMatches = params.maxMatches ?? 5;
      signal?.throwIfAborted();
      const { findSnippetMatches, renderSnippets, validateExtractLimits } = await loadWebpage();
      validateExtractLimits(query, contextChars, maxMatches);
      const { page, snapshotId } = await loadPage(params, ctx, signal, (phase, detail) => {
        onUpdate?.({ content: [{ type: "text", text: detail ? `${phase} (${detail})` : phase }] });
      });
      const { archiveProvenance, documentContent } = await loadDocument();
      const result = findSnippetMatches(documentContent(page), query, contextChars, maxMatches);
      const markdown = [archiveProvenance(page.archive), renderSnippets(result, query, page.finalUrl)].filter(Boolean).join("\n\n");
      const { output, ...coverage } = await renderWebOutput("extract", markdown);
      return {
        content: [{ type: "text", text: output + snapshotNotice(snapshotId) }],
        details: { url: page.url, finalUrl: page.finalUrl, archive: page.archive, pdfPages: page.pdfPages,
          snapshotId, matches: result.matches, windows: result.windows.length, moreMatches: result.moreMatches, ...coverage },
      };
    },
  });

  pi.registerTool({
    name: "render_webpage",
    label: "Render Webpage",
    description: "Run a public webpage's JavaScript in a temporary signed-out browser and return its readable content and metadata.",
    promptSnippet: "Read a public webpage that needs JavaScript to load its content",
    promptGuidelines: [
      "Use render_webpage when fetch_webpage misses content that only appears after scripts run.",
      "Reuse the returned snapshotId with fetch_webpage or extract_webpage_snippets to inspect the same rendered content.",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "Public HTTP(S) URL to render." }),
      timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000, description: "Total time in milliseconds. Defaults to 45000." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, { url, timeoutMs }, signal, onUpdate, ctx) {
      const currentSession = session;
      const { renderPublicDocument } = await loadRenderer();
      const { page, elapsedMs } = await renderPublicDocument({
        url, timeoutMs, signal, onProgress: (phase, detail) => {
          onUpdate?.({ content: [{ type: "text", text: detail ? `${phase} (${detail})` : phase }] });
        },
      });
      return pageResult(page, retainPage(page, ctx, currentSession), elapsedMs);
    },
  });

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Return ranked public web, news, or image results with source links. Filter by domain and, for web or news, by date. Optionally read bounded excerpts from the top three source pages.",
    promptSnippet: "Find ranked web, news, or image results with optional source excerpts",
    promptGuidelines: [
      "Use web_search for ranked sources, domain filters, news, and images. Use google_ai_search for synthesized answers to natural-language questions.",
      "Set readTop to get excerpts directly from a few source pages in the same call. Use fetch_webpage for other sources or more context.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Search terms, up to 2048 UTF-8 bytes." }),
      kind: Type.Optional(Type.Union(SEARCH_KINDS.map(kind => Type.Literal(kind)))),
      site: Type.Optional(Type.String({ description: "Limit source URLs to this domain and its subdomains." })),
      since: Type.Optional(Type.String({ description: "Inclusive earliest result date (YYYY-MM-DD) for web or news." })),
      until: Type.Optional(Type.String({ description: "Inclusive latest result date (YYYY-MM-DD) for web or news." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      readTop: Type.Optional(Type.Integer({ minimum: 0, maximum: 3, description: "Fetch this many top source pages for excerpts of up to 2,200 UTF-16 code units each and 4,800 total." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal) {
      const { searchRankedWeb, formatRankedResults } = await loadRankedSearch();
      const result = await searchRankedWeb({ ...params, signal });
      const { output, ...coverage } = await renderWebOutput("search", formatRankedResults(result));
      return { content: [{ type: "text", text: output }], details: { ...result, ...coverage } };
    },
  });

  pi.registerTool({
    name: "scholarly_search",
    label: "Scholarly Search",
    description: "Find papers and books across Crossref, arXiv, Semantic Scholar, PubMed, and Open Library. Returns merged records with publication metadata, abstracts, identifiers, and access links when available, plus provider errors.",
    promptSnippet: "Find scholarly papers, books, abstracts, and publication identifiers",
    promptGuidelines: [
      "Omit provider for broad searches. A bare DOI goes to Crossref, and native arXiv field queries such as ti:LoRA go to arXiv.",
      "Set provider to search a single index. Use PubMed for biomedical literature and Open Library for books and Internet Archive availability.",
      "Crossref PDF links come from deposited metadata and may require a subscription. When configured, Unpaywall can add open-access status and PDF links for DOI results.",
      "Open a paper's source or PDF to verify claims that need more context than the abstract.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "Paper or book title, topic, DOI, or native provider query." }),
      provider: Type.Optional(Type.Union(SCHOLAR_PROVIDERS.map(provider => Type.Literal(provider)), {
        description: "Search only this provider. Omit for automatic DOI and arXiv routing or a search across all providers.",
      })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal) {
      const { searchScholarly, formatScholarlyResults } = await loadScholarlySearch();
      const result = await searchScholarly({ ...params, signal });
      const { output, ...coverage } = await renderWebOutput("search", formatScholarlyResults(result));
      return { content: [{ type: "text", text: output }], details: { ...result, ...coverage } };
    },
  });

  pi.registerTool({
    name: "lookup_web_archive",
    label: "Look Up Web Archive",
    description: "Check Wayback capture availability for a batch of public URLs. Returns the closest available capture URL and date, or the lookup status for each URL.",
    promptSnippet: "Find dated Wayback captures for public URLs",
    promptGuidelines: [
      "Use lookup_web_archive to check a list of dead or historical URLs. Use fetch_webpage with archive mode to read the captured content.",
      "A capture date describes the archived page. Verify that the capture contains the title or passages you need.",
    ],
    parameters: Type.Object({
      urls: Type.Array(Type.String(), { minItems: 1, maxItems: MAX_ARCHIVE_URLS }),
      date: Type.Optional(Type.String({ description: "Find captures closest to this YYYY-MM-DD date." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, { urls, date }, signal) {
      const { lookupWebArchive, formatArchiveLookups } = await loadWayback();
      const results = await lookupWebArchive({ urls, date, signal });
      const { output, ...coverage } = await renderWebOutput("fetch", formatArchiveLookups(results));
      return { content: [{ type: "text", text: output }], details: { results, ...coverage } };
    },
  });
}
