import type { PageSnapshot } from "./page-snapshots.ts";
import { isHtmlMediaType } from "./public-page.ts";
import { limitedText } from "./web-values.ts";

export const MAX_SOURCE_EXCERPT_CHARS = 2200;
export const MAX_RANKED_EXCERPT_CHARS = 4800;

const markdownLink = /!?\[([^\[\]\n]*)\]\((?:\\.|[^\\()\n]|\([^()\n]*\))*\)/g;
const headingLine = /^(?:#{1,6}\s+(.+)|\*\*([^*]+)\*\*)$/;
const ancillaryHeading = /^(?:contents|external links|further reading|references|related (?:articles|stories)|see also)$/i;
const boilerplateLine = /^(?:[\s*_~-]*(?:skip to (?:main )?content|table of contents|advertisement|share this (?:page|article)|cookie settings|privacy policy|all rights reserved)[\s.!*_~-]*|(?:we|this (?:site|website)) use cookies\b.*)$/i;
const commonWords = new Set(["and", "are", "for", "from", "how", "the", "this", "was", "were", "what", "when", "where", "which", "with"]);

export function rankedEvidenceText(page: PageSnapshot): string {
  if (!isHtmlMediaType(page.contentType ?? "text/html")) return page.markdown.trim();

  let ancillary = false;
  return page.markdown.split(/\r?\n/).map(line => {
    const original = line.trim();
    if (/^\|/.test(original)) return "";
    const readable = original.replace(markdownLink, "$1").trim();
    const heading = readable.match(headingLine);
    if (heading) ancillary = ancillaryHeading.test((heading[1] ?? heading[2]).trim());
    if (!heading && readable !== original && !/[\p{L}\p{N}]/u.test(original.replace(markdownLink, ""))) return "";
    return ancillary || boilerplateLine.test(readable) ? "" : readable;
  }).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function rankedExcerpt(text: string, query: string, budget: number): string {
  if (text.length <= budget) return text;

  const terms = new Set((query.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [])
    .filter(word => word.length > 1 && !commonWords.has(word)));
  let bestScore = 0;
  let start = 0;
  const passages = terms.size ? text.matchAll(/[^\n]+(?:\n(?!\n)[^\n]+)*/g) : [];
  for (const passage of passages) {
    const matches = new Set<string>();
    let firstMatch = 0;
    for (const word of passage[0].matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
      const term = word[0].toLowerCase();
      if (!terms.has(term)) continue;
      if (!matches.size) firstMatch = word.index;
      matches.add(term);
      if (matches.size === terms.size) break;
    }
    if (matches.size <= bestScore) continue;
    bestScore = matches.size;
    // Leave some room before a deep match or a passage so its context survives.
    start = Math.max(0, passage.index + firstMatch - Math.floor(budget / 4));
    if (bestScore === terms.size) break;
  }

  start = Math.min(start, text.length - budget + 1);
  if (start > 0 && !/\s/u.test(text[start - 1])) {
    const nextSpace = text.slice(start, start + 48).search(/\s/u);
    if (nextSpace !== -1) start += nextSpace + 1;
    else if (/[\uDC00-\uDFFF]/.test(text[start])) start += 1;
  }

  const prefix = start ? "… " : "";
  const remaining = budget - prefix.length;
  const span = text.slice(start);
  if (span.length <= remaining) return prefix + span;

  const clipped = limitedText(span, remaining - 1) ?? "";
  let boundary = clipped.lastIndexOf("\n\n");
  for (const match of clipped.matchAll(/[.!?。！？](?=\s)/g)) boundary = Math.max(boundary, match.index + 1);
  const wordBoundary = Math.max(clipped.lastIndexOf(" "), clipped.lastIndexOf("\n"), clipped.lastIndexOf("\t"));
  const end = boundary >= clipped.length * 0.85 ? boundary
    : wordBoundary >= clipped.length * 0.95 ? wordBoundary : clipped.length;
  return prefix + clipped.slice(0, end).trimEnd() + "…";
}
