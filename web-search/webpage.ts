/**
 * Webpage content extraction and snippeting.
 *
 * - `extractMainContent`: runs Mozilla's Readability over a document HTML
 *   string (via JSDOM) to isolate the main content, then converts it to
 *   Markdown with the shared turndown setup. Falls back to cleaned page content
 *   when Readability finds nothing or selects only a small widget.
 * - `extractWindows`: finds matches for a keyword/phrase in a text and
 *   returns context windows around them (merging overlaps) — "grep with
 *   context" for webpages.
 */

import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';
import { buildTurndown } from './markdown.ts';
import { randomUUID } from 'node:crypto';
import { assertPageHtmlSize } from './page-limits.ts';

// Silence benign jsdom CSS parser errors (e.g. modern @layer/@container rules)
// so they do not print directly to stderr and corrupt Pi's terminal UI.
const quietVirtualConsole = new VirtualConsole();
quietVirtualConsole.on('jsdomError', () => {});

// ---------------------------------------------------------------------------
// Main content extraction
// ---------------------------------------------------------------------------

export interface MainContent {
  /** Best-known title (Readability's, else the document's). */
  title: string;
  /** Main content as HTML. */
  contentHtml: string;
  /** Main content as plain text. */
  text: string;
  /** Main content as Markdown. */
  markdown: string;
  /** True when Readability isolated content; false when we used broader page content. */
  usedReadability: boolean;
}

export interface PageSnapshot {
  url: string;
  finalUrl: string;
  title: string;
  markdown: string;
  usedReadability: boolean;
}

/** Keep only rendered text, scoped to the Pi session that fetched it. */
export class PageSnapshots {
  private entries = new Map<string, { owner: string; page: PageSnapshot; size: number; expiresAt: number; timer: ReturnType<typeof setTimeout> }>();
  private bytes = 0;

  retain(owner: string, page: PageSnapshot): string | undefined {
    const size = [page.url, page.finalUrl, page.title, page.markdown].reduce((total, s) => total + Buffer.byteLength(s), 0);
    if (size > 2 * 1024 * 1024) return undefined;
    while (this.entries.size >= 16 || this.bytes + size > 8 * 1024 * 1024) {
      this.remove(this.entries.keys().next().value!);
    }
    const id = randomUUID();
    const lifetime = 30 * 60_000;
    const expiresAt = Date.now() + lifetime;
    const timer = setTimeout(() => this.remove(id), lifetime);
    timer.unref();
    this.entries.set(id, { owner, page, size, expiresAt, timer });
    this.bytes += size;
    return id;
  }

  read(owner: string, id: string): PageSnapshot {
    const entry = this.entries.get(id);
    if (!entry || entry.owner !== owner || entry.expiresAt <= Date.now()) {
      throw new Error('Page snapshot unavailable in this session. Supply the URL to fetch a new version.');
    }
    return entry.page;
  }

  clearOwner(owner: string) {
    for (const [id, entry] of this.entries) if (entry.owner === owner) this.remove(id);
  }

  private remove(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.bytes -= entry.size;
    this.entries.delete(id);
  }
}

export function extractMainContent(html: string, finalUrl?: string): MainContent {
  assertPageHtmlSize(html);
  const dom = new JSDOM(html, { url: finalUrl, virtualConsole: quietVirtualConsole });
  const doc = dom.window.document;
  // Resolve before cloning so Readability and the cleaned-page fallback both retain the browser's link targets.
  if (finalUrl) for (const link of doc.querySelectorAll<HTMLAnchorElement>('a[href]')) link.setAttribute('href', link.href);
  const fallbackDoc = doc.cloneNode(true) as Document;
  const fallbackRoot = fallbackDoc.querySelector('main, [role="main"]') || fallbackDoc.body || fallbackDoc.documentElement;
  // Compare against readable page content, not scripts or a large navigation
  // menu. Keep article headers, which often contain the title and introduction.
  for (const el of fallbackRoot.querySelectorAll(
    'script, style, noscript, template, nav, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [hidden], [aria-hidden="true"]'
  )) el.remove();
  for (const el of fallbackRoot.querySelectorAll('header, footer')) {
    if (!el.closest('article')) el.remove();
  }
  const fallbackText = (fallbackRoot.textContent || '').trim();
  const pageLength = fallbackText.replace(/\s+/g, ' ').length;

  let title = doc.title || '';
  let contentHtml = '';
  let text = '';
  let usedReadability = false;

  try {
    // Readability mutates the document it is given, so pass a clone.
    const article = new Readability(doc.cloneNode(true) as any).parse();
    if (article && article.content) {
      const articleText = (article.textContent || '').trim();
      // Landing pages are not always articles. Readability can select an
      // activity widget and discard nearly all the actual sections. Prefer
      // broader content when it kept less than a fifth of a substantial page.
      const onlySmallFragment = pageLength > 2000 && articleText.replace(/\s+/g, ' ').length < pageLength * 0.2;
      if (!onlySmallFragment) {
        title = article.title || title;
        contentHtml = article.content;
        text = articleText;
        usedReadability = true;
      }
    }
  } catch {
    // Fall through to the cleaned-page fallback.
  }

  if (!usedReadability) {
    contentHtml = fallbackRoot.innerHTML;
    text = fallbackText;
  }

  const turndown = buildTurndown();
  const markdown = turndown.turndown(contentHtml).trim();

  return { title, contentHtml, text, markdown, usedReadability };
}

// ---------------------------------------------------------------------------
// Snippeting (context windows)
// ---------------------------------------------------------------------------

export interface SnippetWindow {
  /** 1-based match number. */
  index: number;
  /** Character offset of the window start in the source text. */
  start: number;
  /** Character offset of the window end in the source text. */
  end: number;
  /** Window content. */
  text: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const EXTRACT_MAX_OUTPUT_CHARS = 50_000;

/** Validate before fetching a page, and again before scanning its contents.
 * Limits and offsets use JavaScript UTF-16 code units. The two extra units per
 * match reserve room to retain complete surrogate pairs at both window edges.
 */
export function validateExtractLimits(query: string, contextChars: number, maxMatches: number): void {
  if (typeof query !== 'string' || !query.length) {
    throw new TypeError('extract query must be a nonempty string');
  }
  if (!Number.isInteger(contextChars) || contextChars < 0 || contextChars > 10_000) {
    throw new RangeError('contextChars must be an integer from 0 to 10000');
  }
  if (!Number.isInteger(maxMatches) || maxMatches < 1 || maxMatches > 20) {
    throw new RangeError('maxMatches must be an integer from 1 to 20');
  }
  if (maxMatches * (query.length + 2 * contextChars + 2) > EXTRACT_MAX_OUTPUT_CHARS) {
    throw new RangeError('extract query and context limits exceed the 50000-character combined output budget; reduce contextChars or maxMatches');
  }
}

function completeCharacterStart(text: string, offset: number): number {
  return offset > 0 && offset < text.length &&
    text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff &&
    text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff
    ? offset - 1 : offset;
}

function completeCharacterEnd(text: string, offset: number): number {
  return offset > 0 && offset < text.length &&
    text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff &&
    text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff
    ? offset + 1 : offset;
}

export function extractWindows(
  text: string,
  query: string,
  contextChars: number,
  maxMatches: number
): SnippetWindow[] {
  return findSnippetMatches(text, query, contextChars, maxMatches).windows;
}

export function findSnippetMatches(text: string, query: string, contextChars: number, maxMatches: number) {
  validateExtractLimits(query, contextChars, maxMatches);

  const escaped = escapeRegExp(query);
  let re: RegExp;
  try {
    // Prefer word-boundary matching; fall back to plain substring.
    re = new RegExp(`\\b${escaped}\\b`, 'gi');
    let hasMatch = re.test(text);
    re.lastIndex = 0;
    if (!hasMatch) {
      re = new RegExp(escaped, 'gi');
    }
  } catch {
    re = new RegExp(escaped, 'gi');
  }

  const matches: { start: number; end: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && matches.length < maxMatches) {
    matches.push({ start: m.index, end: m.index + m[0].length });
    if (m.index === re.lastIndex) re.lastIndex++; // guard against zero-length matches
  }

  // Build context windows, merging overlapping ones.
  const windows: SnippetWindow[] = [];
  let prevEnd = -1;
  for (let i = 0; i < matches.length; i += 1) {
    const start = completeCharacterStart(text, Math.max(0, matches[i].start - contextChars));
    const end = completeCharacterEnd(text, Math.min(text.length, matches[i].end + contextChars));
    if (start <= prevEnd) {
      const prev = windows[windows.length - 1];
      prev.end = end;
      prev.text = text.slice(prev.start, end);
      prevEnd = end;
    } else {
      windows.push({ index: i + 1, start, end, text: text.slice(start, end) });
      prevEnd = end;
    }
  }

  return { windows, matches: matches.length, moreMatches: m !== null };
}

export function renderSnippets(result: ReturnType<typeof findSnippetMatches>, query: string, url: string): string {
  if (!result.matches) return `No matches for "${query}" on ${url}.`;
  const count = `${result.matches} match(es) in ${result.windows.length} window(s)`;
  const notice = result.moreMatches ? ' Additional matches exceed maxMatches.' : '';
  const sections = result.windows.map((w, i) => `--- Window ${i + 1} (chars ${w.start}-${w.end}) ---\n${w.text}`);
  return `Found ${count} for "${query}" on ${url}.${notice}\n\n${sections.join('\n\n')}`;
}
