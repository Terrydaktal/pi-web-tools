/**
 * Pi extension: web tools backed by the chromium-chatbot browser profile.
 *
 * - `google_ai_search`: sends a query to Google AI mode and returns the response as
 *   Markdown, including cited sources.
 * - `fetch_webpage`: fetches a URL and returns the page's main content as Markdown
 *   (Readability + turndown; handles JavaScript-rendered pages).
 * - `extract_webpage_snippets`: fetches a URL and returns the sections around a keyword or
 *   phrase (snippeting).
 *
 * All tools run against the logged-in browser profile and auto-launch the
 * browser if it is not running.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  truncateHead,
  formatSize,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runAimodeQuery, fetchPageHtml, disposeAimodeConversations } from "./aimode.ts";
import { extractMainContent, extractWindows, validateExtractLimits } from "./webpage.ts";
import { saveFullOutput } from "./output-files.ts";
import { canonicalWebToolName, WEB_TOOL_NAMES, searchOwnerId, validateSearchRequest, type SearchRequest } from "./tool-contract.ts";

export type SearchToolInput = SearchRequest;

export type FetchToolInput = {
  url: string;
};

export type ExtractToolInput = {
  url: string;
  query: string;
  contextChars?: number;
  maxMatches?: number;
};

/** Normalize a user-supplied URL: add https:// when no scheme is present. */
function normalizeUrl(raw: string): string {
  const url = raw.trim();
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`;
}

const registeredWebSearch = new WeakSet<object>();

export default function registerWebSearch(pi: ExtensionAPI) {
  if (pi && typeof pi === "object") {
    if (registeredWebSearch.has(pi)) return;
    registeredWebSearch.add(pi);
  }
  // Advertise canonical names, including when restoring old tool selections.
  pi.on("session_start", () => {
    const active = pi.getActiveTools();
    const canonical = [...new Set([...active.map(canonicalWebToolName), ...WEB_TOOL_NAMES])];
    if (canonical.length !== active.length || canonical.some((name, index) => name !== active[index])) {
      pi.setActiveTools(canonical);
    }
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    await disposeAimodeConversations(searchOwnerId(ctx));
  });

  pi.registerTool({
    name: "google_ai_search",
    label: "Google AI Search",
    description:
      "Search Google AI mode. A completed turn returns a generated answer or web results only. query starts a new Google conversation. The returned conversationId belongs to this Pi chat and can be used for later follow-ups, pending resumption, or explicit closure. Completed conversations remain available for 30 minutes of inactivity, subject to the 32-conversation limit.",
    promptSnippet: "Search Google AI mode and return the response",
    promptGuidelines: [
      "Use google_ai_search when you need current web information, facts, news, or research that Google AI mode can answer.",
      "Write rich, directive queries (e.g. 'find insider comments, leaks, and prediction-market data that hint at X') — AI mode responds better to them than to bare questions.",
      "Use query to start a search. To ask a second question in the same call, add followUp. To ask later, pass the latest conversationId and followUp. After a generated answer, followUp normally continues in the same tab.",
      "When Google returns only web results, the tool closes that conversation and retries the question verbatim once in a fresh tab. A freshConversation result means the previous Google conversation history was unavailable to the new tab. Use the returned conversationId.",
      "If the retry also returns only web results, resultKind is links_only. Read relevant URLs with fetch_webpage or extract_webpage_snippets before using the pages as evidence. You can retrieve or close that result by handle. A followUp on it starts a fresh tab with exactly the text you supply, so include any context the question needs.",
      "Generated answers can also include a Sources section with links to the original pages.",
      "If status is pending, resume with conversationId alone. Do not repeat query or resubmit followUp, and do not present partial text as complete.",
      "Missing, expired, closed, busy, or foreign conversation handles are explicit errors. Do not conceal lost continuity by starting another search. Close an unused conversation with conversationId and closeConversation:true.",
    ],
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "New search query, up to 8192 UTF-8 bytes. Omit when using conversationId." })),
      followUp: Type.Optional(
        Type.String({
          description:
            "Second or later question, up to 4096 UTF-8 bytes. Supply query for a paired search or conversationId to ask later. Include needed context after a links_only result because the question opens in a fresh tab.",
        })
      ),
      conversationId: Type.Optional(Type.String({ description: "Opaque conversationId returned by this tool in this Pi chat; never guess a handle." })),
      closeConversation: Type.Optional(Type.Boolean({ description: "Close the owned conversation. Supply conversationId only, with no question." })),
    }, { additionalProperties: false }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const request = validateSearchRequest(params);
      const ownerId = searchOwnerId(ctx);

      onUpdate?.({
        content: [{ type: "text", text: request.closeConversation ? "Closing Google conversation" :
          request.conversationId ? "Continuing Google conversation" : "Searching Google AI mode" }],
      });

      const result = await runAimodeQuery({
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

      // Truncate large responses to protect the LLM context; the full
      // Markdown is saved to a temp file and referenced.
      const truncation = truncateHead(result.markdown, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let output = truncation.content;
      let fullOutputPath: string | undefined;
      if (truncation.truncated) {
        const tempFile = await saveFullOutput("search", result.markdown);
        fullOutputPath = tempFile;
        output += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines`;
        output += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
        output += ` Full response saved to: ${tempFile}]`;
      }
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
          truncated: truncation.truncated,
          fullOutputPath,
        },
      };
    },
  });

  pi.registerTool({
    name: "fetch_webpage",
    label: "Fetch Webpage",
    description:
      "Fetch a web page and return its main content as Markdown. Uses the logged-in browser profile and handles JavaScript-rendered pages. Navigation chrome (nav, footers, sidebars) is stripped via Readability.",
    promptSnippet: "Fetch a web page's main content as Markdown",
    promptGuidelines: [
      "Use fetch_webpage to read the full content of a specific URL, e.g. a source returned by google_ai_search.",
      "For long pages, consider extract_webpage_snippets to pull only the relevant part.",
    ],
    parameters: Type.Object({
      url: Type.String({
        description: "The URL to fetch",
      }),
    }),
    async execute(toolCallId, params, signal, onUpdate, _ctx) {
      const url = (params.url || "").trim();
      if (!url) {
        throw new Error("url is required");
      }
      const targetUrl = normalizeUrl(url);

      onUpdate?.({
        content: [{ type: "text", text: `Fetching: ${targetUrl}` }],
      });

      const page = await fetchPageHtml({
        url: targetUrl,
        signal,
        onProgress: (phase, detail) => {
          onUpdate?.({
            content: [
              { type: "text", text: detail ? `${phase} (${detail})` : phase },
            ],
          });
        },
      });

      const main = extractMainContent(page.html);
      const header = `# ${main.title || targetUrl}\n\n`;
      const fullText = header + main.markdown;

      const truncation = truncateHead(fullText, {
        maxLines: DEFAULT_MAX_LINES,
        maxBytes: DEFAULT_MAX_BYTES,
      });

      let output = truncation.content;
      let fullOutputPath: string | undefined;
      if (truncation.truncated) {
        const tempFile = await saveFullOutput("fetch", fullText);
        fullOutputPath = tempFile;
        output += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines`;
        output += ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`;
        output += ` Full content saved to: ${tempFile}]`;
      }

      return {
        content: [{ type: "text", text: output }],
        details: {
          url: targetUrl,
          finalUrl: page.finalUrl,
          title: main.title,
          usedReadability: main.usedReadability,
          elapsedMs: page.elapsedMs,
          truncated: truncation.truncated,
          fullOutputPath,
        },
      };
    },
  });

  pi.registerTool({
    name: "extract_webpage_snippets",
    label: "Extract Webpage Snippets",
    description:
      "Fetch a web page and return the sections around a keyword or phrase (snippeting). Useful for pulling the relevant part of a long page without reading the whole thing.",
    promptSnippet: "Extract the relevant part of a web page around a keyword",
    promptGuidelines: [
      "Use extract_webpage_snippets to pull the part of a page that discusses a specific keyword or phrase.",
      "Increase contextChars for more surrounding text; increase maxMatches for more occurrences.",
    ],
    parameters: Type.Object({
      url: Type.String({
        description: "The URL to fetch",
      }),
      query: Type.String({
        description: "The keyword or phrase to find on the page",
      }),
      contextChars: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 10000,
          description:
            "Characters before and after each match (default 400, integer 0–10000); total requested snippet budget must fit 50000 characters.",
        })
      ),
      maxMatches: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 20,
          description: "Maximum matches (default 5, integer 1–20); large context/match combinations are rejected.",
        })
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, _ctx) {
      const url = (params.url || "").trim();
      const query = (params.query || "").trim();
      if (!url) {
        throw new Error("url is required");
      }
      if (!query) {
        throw new Error("query is required");
      }
      const targetUrl = normalizeUrl(url);
      const contextChars = params.contextChars ?? 400;
      const maxMatches = params.maxMatches ?? 5;
      validateExtractLimits(query, contextChars, maxMatches);

      onUpdate?.({
        content: [
          { type: "text", text: `Extracting "${query}" from: ${targetUrl}` },
        ],
      });

      const page = await fetchPageHtml({
        url: targetUrl,
        signal,
        onProgress: (phase, detail) => {
          onUpdate?.({
            content: [
              { type: "text", text: detail ? `${phase} (${detail})` : phase },
            ],
          });
        },
      });

      const main = extractMainContent(page.html);
      const windows = extractWindows(main.markdown, query, contextChars, maxMatches);

      if (windows.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `No matches for "${query}" on ${targetUrl}.`,
            },
          ],
          details: { url: targetUrl, matches: 0 },
        };
      }

      let output = `Found ${windows.length} match(es) for "${query}" on ${targetUrl}:\n\n`;
      for (const w of windows) {
        output += `--- Match ${w.index} (chars ${w.start}-${w.end}) ---\n`;
        output += w.text.trim() + "\n\n";
      }

      const truncation = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
      const fullOutputPath = truncation.truncated ? await saveFullOutput("extract", output) : undefined;
      return {
        content: [{ type: "text", text: truncation.content + (fullOutputPath ?
          `\n\n[Output truncated. Full snippets saved to: ${fullOutputPath}]` : "") }],
        details: { url: targetUrl, matches: windows.length, truncated: truncation.truncated, fullOutputPath },
      };
    },
  });
}
