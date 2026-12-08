#!/usr/bin/env node
/**
 * Standalone CLI for google_ai_search / fetch_webpage / extract_webpage_snippets.
 *
 * Usage:
 *   node bin/ai-mode-search.ts google_ai_search --query "your question"
 *   node bin/ai-mode-search.ts fetch_webpage --url "https://example.com"
 *   node bin/ai-mode-search.ts extract_webpage_snippets --url "https://example.com" --query "keyword"
 *
 * Common flags:
 *       --host <host>         Debug host (default: CHROME_REMOTE_DEBUGGING_HOST or 127.0.0.1)
 *       --port <port>         Debug port (default: CHROME_REMOTE_DEBUGGING_PORT or 9233)
 *       --timeout <ms>        Search inactivity / page wait (AI search: 180000; webpage tools: 120000)
 *       --no-launch           Do not auto-launch the browser if the port is closed
 *       --help                Show this help
 *
 * google_ai_search flags:
 *   -q, --query <text>        Search query (required)
 *       --follow-up <text>    Ask a follow-up question in the same session
 *       --no-sources          Skip the "### Sources" section
 *       --skip-login-check    Skip the signed-in check
 *
 * extract_webpage_snippets flags:
 *       --query <text>        Keyword/phrase to find (required)
 *       --context <chars>     Context before/after each match (default 400)
 *       --max <n>             Max matches (default 5)
 */

import { ConversationError, runAimodeQuery, fetchPageHtml } from "../web-search/aimode.ts";
import { extractMainContent, extractWindows, validateExtractLimits } from "../web-search/webpage.ts";
import { canonicalWebToolName, validateSearchRequest } from "../web-search/tool-contract.ts";
import { randomUUID } from "node:crypto";

function printUsage() {
  console.log(`Standalone web tools (google_ai_search / fetch_webpage / extract_webpage_snippets).

Usage:
  node bin/ai-mode-search.ts google_ai_search --query "your question"
  node bin/ai-mode-search.ts fetch_webpage --url "https://example.com"
  node bin/ai-mode-search.ts extract_webpage_snippets --url "https://example.com" --query "keyword"

Compatibility aliases: search, fetch, extract.

Common flags:
      --host <host>         Debug host (default: CHROME_REMOTE_DEBUGGING_HOST or 127.0.0.1)
      --port <port>         Debug port (default: CHROME_REMOTE_DEBUGGING_PORT or 9233)
      --timeout <ms>        Search inactivity / page wait (AI search: 180000; webpage tools: 120000)
      --no-launch           Do not auto-launch the browser if the port is closed
      --help                Show this help

google_ai_search flags:
  -q, --query <text>        Search query (required)
      --follow-up <text>    Ask a follow-up question in the same session
      --no-sources          Skip the "### Sources" section
      --skip-login-check    Skip the signed-in check
                           CLI conversations close on exit; use Pi for later follow-ups.

extract_webpage_snippets flags:
      --query <text>        Keyword/phrase to find (required)
      --context <chars>     Context before/after each match (default 400)
      --max <n>             Max matches (default 5)
                           Integers: context 0–10000, max 1–20; combined budget 50000 chars.`);
}

interface Opts {
  command?: string;
  query?: string;
  url?: string;
  host?: string;
  port?: number;
  timeoutMs?: number;
  includeSources?: boolean;
  skipLoginCheck?: boolean;
  followUp?: string;
  launchIfMissing?: boolean;
  contextChars?: number;
  maxMatches?: number;
  help?: boolean;
}

function parseArgs(argv: string[]): Opts {
  const opts: Opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "search":
      case "fetch":
      case "extract":
      case "google_ai_search":
      case "fetch_webpage":
      case "extract_webpage_snippets":
        if (!opts.command) opts.command = canonicalWebToolName(arg);
        break;
      case "-q":
      case "--query":
        opts.query = argv[++i];
        break;
      case "--url":
        opts.url = argv[++i];
        break;
      case "--host":
        opts.host = argv[++i];
        break;
      case "--port":
        opts.port = Number(argv[++i]);
        break;
      case "--timeout":
        opts.timeoutMs = Number(argv[++i]);
        break;
      case "--no-sources":
        opts.includeSources = false;
        break;
      case "--follow-up":
        opts.followUp = argv[++i];
        break;
      case "--skip-login-check":
        opts.skipLoginCheck = true;
        break;
      case "--no-launch":
        opts.launchIfMissing = false;
        break;
      case "--context":
        opts.contextChars = Number(argv[++i]);
        break;
      case "--max":
        opts.maxMatches = Number(argv[++i]);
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
    process.stdout.write(result.markdown + "\n");
    const label = result.status === "pending" ? "incomplete" : result.resultKind === "links_only" ? "web results only" : "done";
    console.error(
      `[${label}] ${result.sources} sources, ${(result.elapsedMs / 1000).toFixed(1)}s total; ` +
      (cleanup.cleanupConfirmed ? "one-shot conversation closed" : "handle released; browser tab closure could not be confirmed")
    );
    process.exit(0);
  }

  if (opts.command === "fetch_webpage") {
    if (!opts.url) {
      console.error("fetch_webpage requires --url");
      process.exit(1);
    }
    const targetUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(opts.url)
      ? opts.url
      : `https://${opts.url}`;
    const page = await fetchPageHtml({
      url: targetUrl,
      signal: controller.signal,
      host: opts.host,
      port: opts.port,
      timeoutMs: opts.timeoutMs,
      launchIfMissing: opts.launchIfMissing,
      onProgress: progress,
    });
    const main = extractMainContent(page.html);
    process.stdout.write(`# ${main.title || targetUrl}\n\n${main.markdown}\n`);
    console.error(
      `[done] readability=${main.usedReadability}, ${(page.elapsedMs / 1000).toFixed(1)}s total`
    );
    process.exit(0);
  }

  if (opts.command === "extract_webpage_snippets") {
    if (!opts.url) {
      console.error("extract_webpage_snippets requires --url");
      process.exit(1);
    }
    if (!opts.query) {
      console.error("extract_webpage_snippets requires --query");
      process.exit(1);
    }
    const targetUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(opts.url)
      ? opts.url
      : `https://${opts.url}`;
    const contextChars = opts.contextChars ?? 400;
    const maxMatches = opts.maxMatches ?? 5;
    validateExtractLimits(opts.query, contextChars, maxMatches);
    const page = await fetchPageHtml({
      url: targetUrl,
      signal: controller.signal,
      host: opts.host,
      port: opts.port,
      timeoutMs: opts.timeoutMs,
      launchIfMissing: opts.launchIfMissing,
      onProgress: progress,
    });
    const main = extractMainContent(page.html);
    const windows = extractWindows(main.markdown, opts.query, contextChars, maxMatches);
    if (windows.length === 0) {
      console.error(`No matches for "${opts.query}" on ${targetUrl}.`);
      process.exit(0);
    }
    let output = `Found ${windows.length} match(es) for "${opts.query}" on ${targetUrl}:\n\n`;
    for (const w of windows) {
      output += `--- Match ${w.index} (chars ${w.start}-${w.end}) ---\n`;
      output += w.text.trim() + "\n\n";
    }
    process.stdout.write(output);
    process.exit(0);
  }

  console.error(`Unknown command: ${opts.command}`);
  process.exit(2);
} catch (err: any) {
  console.error(err && err.message ? err.message : String(err));
  process.exit(1);
}
