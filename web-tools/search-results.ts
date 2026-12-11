import { JSDOM } from 'jsdom';
import { TURN_SEPARATOR_TOKEN } from './markdown.ts';

const resultHeading = /^here are (?:the )?top web results for exploring this topic[:.]?$/i;
const siteCount = /^\d+ sites?$/i;
const publisherLine = /^[^·\n]+\s*·\s*https?:\/\/[^\s]+$/i;

/** Classify the verified turn before appending its optional Sources section. */
export function isLinksOnlyResponse(markdown: string, html: string): boolean {
  const lines = markdown.replaceAll(TURN_SEPARATOR_TOKEN, '\n').split(/\n+/).map(line => line.trim()).filter(Boolean);
  const headingIndex = siteCount.test(lines[0] || '') ? 1 : 0;
  const heading = (lines[headingIndex] || '').replace(/^#{1,6}\s+/, '').replace(/^\*\*(.+)\*\*$/, '$1');
  const headed = resultHeading.test(heading);

  // Google renders a publisher and display URL followed by one excerpt per
  // card. The excerpt is third-party prose, sometimes hundreds of characters.
  if (headed && publisherLine.test(lines[headingIndex + 1] || '')) {
    let index = headingIndex + 1;
    while (index < lines.length && publisherLine.test(lines[index])) {
      index++;
      if (index < lines.length && !publisherLine.test(lines[index])) index++;
    }
    if (index === lines.length) return true;
  }

  // The other layout consists entirely of result anchors. Leave the turn as
  // an answer when there is any synthesis outside those links, even if that
  // synthesis is very short or most of the turn consists of citations.
  if (!/<a\s/i.test(html)) return false;
  const fragment = JSDOM.fragment(html);
  const links = Array.from(fragment.querySelectorAll('a[href]'));
  if (!links.length || links.some(link => !/^https?:\/\//i.test(link.getAttribute('href') || ''))) return false;
  if (links.length === 1 && !links[0].closest('li') && !headed) return false;
  for (const link of links) link.remove();
  const remaining = (fragment.textContent || '').replaceAll(TURN_SEPARATOR_TOKEN, '').replace(/\s+/g, ' ').trim();
  if (!remaining || siteCount.test(remaining)) return true;
  return resultHeading.test(remaining.replace(/^\d+ sites?\s*/i, ''));
}
