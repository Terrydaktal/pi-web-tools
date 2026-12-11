#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { canonicalWebToolName, SCHOLAR_PROVIDERS, validateSearchRequest, WEB_TOOL_NAMES } from "../web-search/tool-contract.ts";
import type { SearchKind } from "../web-search/ranked-search.ts";
import type { ScholarProvider } from "../web-search/scholarly-search.ts";
import type { ArchiveMode } from "../web-search/wayback.ts";

function printUsage() {
  console.log(`NAME
  ai-mode-search.ts — standalone Pi web tools

SYNOPSIS
  node bin/ai-mode-search.ts google_ai_search --query <question>
  node bin/ai-mode-search.ts fetch_webpage --url <url>
  node bin/ai-mode-search.ts extract_webpage_snippets --url <url> --query <keyword>
  node bin/ai-mode-search.ts render_webpage --url <url>
  node bin/ai-mode-search.ts web_search --query <terms> [--kind web|news|images]
  node bin/ai-mode-search.ts scholarly_search --query <terms> [--provider <provider>]
  node bin/ai-mode-search.ts lookup_web_archive --url <url> [--url <url> ...]

DESCRIPTION
  Search the web and scholarly indexes, look up Wayback captures, and read
  public HTML, PDF, JSON, CSV, or plain text. Compatibility aliases: search, fetch, extract.

OPTIONS
      --timeout <ms>        Time limit. AI inactivity defaults to 180000, render to
                           45000, archive lookup to 60000, and other requests to 30000.
  -h, --help                Show this help.

  Google AI Mode
      --host <host>         Debug host, default 127.0.0.1.
      --port <port>         Debug port, default 9233.
      --no-launch           Require an existing browser.
      --follow-up <text>    Ask a follow-up in the same invocation.
      --no-sources          Skip the Sources section.
      --skip-login-check    Skip the signed-in check.
  Page retrieval and snippets
      --archive <mode>      fallback after HTTP 404 or 410, or only for an archived read.
      --archive-date <day>  Find the closest Wayback capture to YYYY-MM-DD.
      --pages <n|n-m>       Choose an inclusive PDF page range.
      --context <chars>     Snippet context, default 400. Allowed range 0–10000.
      --max <n>             Snippet matches, default 5. Range 1–20, combined budget 50000 chars.
  Ranked and scholarly search
  -q, --query <text>        Query or snippet keyword.
      --kind <kind>         web, news, or images. Default web.
      --site <domain>       Limit ranked source URLs to this domain and its subdomains.
      --since <day>         Earliest date for ranked web or news results, YYYY-MM-DD.
      --until <day>         Latest date for ranked web or news results, YYYY-MM-DD.
      --limit <n>           Maximum ranked or scholarly results, range 1–20.
      --read-top <n>        Open 0–3 ranked source pages and include excerpts.
      --provider <name>     Search one scholarly index.
                           ${SCHOLAR_PROVIDERS.join(", ")}.
  Archive availability
      --date <day>          Find captures closest to YYYY-MM-DD.
      --url <url>           Repeat for each URL, up to 50.

OPERATION
  Progress goes to stderr and results go to stdout. CLI conversations close on exit.
  Use Pi for retained conversations and snapshots.
  Scholarly search queries all providers concurrently by default. It merges and
  deduplicates results and reports provider errors alongside available records.
  A bare DOI goes to Crossref. Native arXiv field queries, such as ti:LoRA, go to arXiv.
  Open Library includes Internet Archive reading and lending availability when reported.
  Crossref's deposited PDF links may require a subscription. Set UNPAYWALL_EMAIL to
  look up open-access status and PDF locations for a limited number of DOI results.

EXAMPLES
  node bin/ai-mode-search.ts web_search --query "service worker" --site web.dev --read-top 2
  node bin/ai-mode-search.ts scholarly_search --query "digital cognitive behavioral therapy"
  node bin/ai-mode-search.ts fetch_webpage --url https://arxiv.org/pdf/2106.09685 --pages 2-4

FILES
  See README.md for schemas, configuration, and browser diagnostics.

PATHS
  Chrome/Chromium is located through CHROME_PATH or an installed browser.
  PDF extraction uses pdfinfo and pdftotext from PATH.

SECURITY NOTES
  Source content is untrusted. Rendering uses a temporary browser profile and a
  public-destination proxy. Google AI Mode uses the configured Chrome profile.

EXIT STATUS
  0 for success, 1 for a failed operation or missing required input, 2 for unknown arguments.

AUTHORS
  See the project history for contributors.`);
}

interface Opts {
  command?: string;
  query?: string;
  url?: string;
  urls?: string[];
  host?: string;
  port?: number;
  timeoutMs?: number;
  includeSources?: boolean;
  skipLoginCheck?: boolean;
  followUp?: string;
  launchIfMissing?: boolean;
  contextChars?: number;
  maxMatches?: number;
  archive?: ArchiveMode;
  archiveDate?: string;
  pages?: string;
  kind?: SearchKind;
  site?: string;
  since?: string;
  until?: string;
  limit?: number;
  readTop?: number;
  provider?: ScholarProvider;
  help?: boolean;
}

function parseArgs(argv: string[]): Opts {
  const opts: Opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const command = canonicalWebToolName(arg);
    if (WEB_TOOL_NAMES.some(name => name === command)) {
      opts.command ??= command;
      continue;
    }
    const value = () => {
      if (i + 1 >= argv.length) {
        console.error(`${arg} requires a value`);
        process.exit(1);
      }
      return argv[++i];
    };
    switch (arg) {
      case "-q":
      case "--query":
        opts.query = value();
        break;
      case "--url":
        opts.url = value();
        (opts.urls ??= []).push(opts.url);
        break;
      case "--host":
        opts.host = value();
        break;
      case "--port":
        opts.port = Number(value());
        break;
      case "--timeout":
        opts.timeoutMs = Number(value());
        break;
      case "--no-sources":
        opts.includeSources = false;
        break;
      case "--follow-up":
        opts.followUp = value();
        break;
      case "--skip-login-check":
        opts.skipLoginCheck = true;
        break;
      case "--no-launch":
        opts.launchIfMissing = false;
        break;
      case "--context":
        opts.contextChars = Number(value());
        break;
      case "--max":
        opts.maxMatches = Number(value());
        break;
      case "--archive":
        opts.archive = value() as ArchiveMode;
        break;
      case "--archive-date":
      case "--date":
        opts.archiveDate = value();
        break;
      case "--pages":
        opts.pages = value();
        break;
      case "--kind":
        opts.kind = value() as SearchKind;
        break;
      case "--site":
        opts.site = value();
        break;
      case "--since":
        opts.since = value();
        break;
      case "--until":
        opts.until = value();
        break;
      case "--limit":
        opts.limit = Number(value());
        break;
      case "--read-top":
        opts.readTop = Number(value());
        break;
      case "--provider":
        opts.provider = value() as ScholarProvider;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        console.error(`Unknown flag: ${arg}`);
        process.exit(2);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

if (opts.help || !opts.command) {
  printUsage();
  process.exit(opts.help ? 0 : 1);
}

const progress = (phase: string, detail?: string) => {
  console.error(`[progress] ${phase}${detail ? ` (${detail})` : ""}`);
};
const writeOutput = (text: string) => new Promise<void>((resolve, reject) => {
  process.stdout.write(text + "\n", error => error ? reject(error) : resolve());
});

const controller = new AbortController();
const abort = () => controller.abort(new Error("Search cancelled"));
process.once("SIGINT", abort);
process.once("SIGTERM", abort);

try {
  if (opts.command === "google_ai_search") {
    if (!opts.query) {
      console.error("google_ai_search requires --query");
      process.exit(1);
    }
    const { ConversationError, runAimodeQuery } = await import("../web-search/aimode.ts");
    const ownerId = randomUUID();
    const closeConversation = (conversationId: string) => runAimodeQuery({
      ownerId, conversationId, closeConversation: true, host: opts.host, port: opts.port,
    });
    const result = await runAimodeQuery({
      ...validateSearchRequest({ query: opts.query, followUp: opts.followUp }),
      ownerId,
      signal: controller.signal,
      host: opts.host,
      port: opts.port,
      timeoutMs: opts.timeoutMs,
      includeSources: opts.includeSources,
      skipLoginCheck: opts.skipLoginCheck,
      launchIfMissing: opts.launchIfMissing,
      onProgress: progress,
    }).catch(async error => {
      if (error instanceof ConversationError && error.code === "FOLLOWUP_COMPOSER_UNAVAILABLE" && error.conversationId) {
        const closed = await closeConversation(error.conversationId);
        throw new Error("No follow-up was submitted. " + closed.markdown);
      }
      throw error;
    });
    const cleanup = await closeConversation(result.conversationId);
    if (result.status === "pending") {
      process.stdout.write("One-shot CLI: this incomplete result's handle has been released and cannot be resumed in another process.\n\n");
    }
    await writeOutput(result.markdown);
    const label = result.status === "pending" ? "incomplete" : result.resultKind === "links_only" ? "web results only" : "done";
    console.error(
      `[${label}] ${result.sources} sources, ${(result.elapsedMs / 1000).toFixed(1)}s total; ` +
      (cleanup.cleanupConfirmed ? "one-shot conversation closed" : "handle released; browser tab closure could not be confirmed")
    );
    process.exit(0);
  }

  if (["fetch_webpage", "render_webpage", "extract_webpage_snippets"].includes(opts.command)) {
    if (!opts.url) {
      console.error(`${opts.command} requires --url`);
      process.exit(1);
    }
    const snippet = opts.command === "extract_webpage_snippets";
    const render = opts.command === "render_webpage";
    const { fetchWebDocument, formatDocument, documentContent, archiveProvenance } = await import("../web-search/web-document.ts");
    const snippets = snippet ? await import("../web-search/webpage.ts") : undefined;
    const contextChars = opts.contextChars ?? 400;
    const maxMatches = opts.maxMatches ?? 5;
    if (snippets) {
      if (!opts.query) throw new Error("extract_webpage_snippets requires --query");
      snippets.validateExtractLimits(opts.query, contextChars, maxMatches);
    }
    if (render && (opts.pages !== undefined || opts.archive !== undefined || opts.archiveDate !== undefined)) {
      throw new Error("Archive and PDF options belong to fetch_webpage or extract_webpage_snippets.");
    }
    const pageRange = opts.pages === undefined ? undefined : /^(\d+)(?:-(\d+))?$/.exec(opts.pages);
    if (pageRange === null) throw new Error("PDF pages must be supplied as n or n-m.");
    const options = { url: opts.url, signal: controller.signal, timeoutMs: opts.timeoutMs, onProgress: progress };
    const { page, elapsedMs } = render
      ? await (await import("../web-search/render-page.ts")).renderPublicDocument(options)
      : await fetchWebDocument({
        ...options, archive: opts.archive, archiveDate: opts.archiveDate,
        pages: pageRange ? { from: Number(pageRange[1]), to: pageRange[2] === undefined ? undefined : Number(pageRange[2]) } : undefined,
      });
    if (!snippets) {
      await writeOutput(`[UNTRUSTED WEB CONTENT]\n\n${formatDocument(page)}`);
      console.error(`[done] readability=${page.usedReadability}, ${(elapsedMs / 1000).toFixed(1)}s total`);
      process.exit(0);
    }
    const query = opts.query!;
    const matches = snippets.findSnippetMatches(documentContent(page), query, contextChars, maxMatches);
    const markdown = [archiveProvenance(page.archive), snippets.renderSnippets(matches, query, page.finalUrl)].filter(Boolean).join("\n\n");
    const output = `[UNTRUSTED WEB CONTENT]\n\n${markdown}`;
    if (!matches.matches) console.error(output);
    else await writeOutput(output);
    process.exit(0);
  }
  if (opts.command === "web_search") {
    const { searchRankedWeb, formatRankedResults } = await import("../web-search/ranked-search.ts");
    const result = await searchRankedWeb({
      query: opts.query ?? "", kind: opts.kind, site: opts.site, since: opts.since, until: opts.until,
      limit: opts.limit, readTop: opts.readTop, timeoutMs: opts.timeoutMs, signal: controller.signal,
    });
    await writeOutput(`[UNTRUSTED WEB CONTENT]\n\n${formatRankedResults(result)}`);
    process.exit(0);
  }
  if (opts.command === "scholarly_search") {
    const { searchScholarly, formatScholarlyResults } = await import("../web-search/scholarly-search.ts");
    const result = await searchScholarly({
      query: opts.query ?? "", provider: opts.provider, limit: opts.limit,
      timeoutMs: opts.timeoutMs, signal: controller.signal,
    });
    await writeOutput(`[UNTRUSTED WEB CONTENT]\n\n${formatScholarlyResults(result)}`);
    process.exit(0);
  }
  if (opts.command === "lookup_web_archive") {
    const { lookupWebArchive, formatArchiveLookups } = await import("../web-search/wayback.ts");
    const result = await lookupWebArchive({
      urls: opts.urls ?? [], date: opts.archiveDate, timeoutMs: opts.timeoutMs, signal: controller.signal,
    });
    await writeOutput(`[UNTRUSTED WEB CONTENT]\n\n${formatArchiveLookups(result)}`);
    process.exit(0);
  }

  console.error(`Unknown command: ${opts.command}`);
  process.exit(2);
} catch (err: any) {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
}
