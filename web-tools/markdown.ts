/**
 * Markdown conversion for Google AI mode response HTML.
 *
 * Ported from ~/Dev/chatbot/google-ai-mode.js: turndown custom rules
 * (tables, bold, headings, hidden-skip, MathJax/LaTeX, sub/sup) plus the
 * post-processing normalizers.
 */

import TurndownService from 'turndown';

export const TURN_SEPARATOR_TOKEN = '@@@AIMODE-TURN-SEPARATOR@@@';

// ---------------------------------------------------------------------------
// Node-side DOM helpers (work on both in-page and turndown-parsed nodes)
// ---------------------------------------------------------------------------

function hasMathJaxClass(node: any): boolean {
  if (!node || !node.classList) return false;
  const list = node.classList;
  if (typeof list.length !== 'number') return false;
  for (let i = 0; i < list.length; i += 1) {
    const cls = list.item(i);
    if (!cls) continue;
    const lower = String(cls).toLowerCase();
    if (lower.includes('mathjax') || lower.startsWith('mjx-')) return true;
  }
  return false;
}

function isMathNode(node: any): boolean {
  if (!node || !node.nodeName) return false;
  const name = String(node.nodeName).toLowerCase();
  if (name === 'math' || name === 'mjx-container' || name === 'mjx-assistive-mml') return true;
  if (name === 'span' && hasMathJaxClass(node)) return true;
  if (node.getAttribute) {
    const dataLatex = node.getAttribute('data-latex') || node.getAttribute('data-tex');
    if (dataLatex) return true;
  }
  return false;
}

function extractLatexFromNode(node: any): string {
  if (!node) return '';
  const annotation =
    node.querySelector && node.querySelector('annotation[encoding="application/x-tex"]');
  if (annotation && annotation.textContent) {
    return String(annotation.textContent).trim();
  }
  if (node.getAttribute) {
    const dataLatex = node.getAttribute('data-latex') || node.getAttribute('data-tex');
    if (dataLatex) return String(dataLatex).trim();
    const aria = node.getAttribute('aria-label');
    if (aria && /\\.|[_^{}]/.test(aria)) return String(aria).trim();
  }
  const text = String(node.textContent || '').trim();
  if (!text) return '';
  const inline = text.match(/\\\(([\s\S]+?)\\\)/);
  if (inline) return inline[1].trim();
  const block = text.match(/\\\[([\s\S]+?)\\\]/);
  if (block) return block[1].trim();
  const dollars = text.match(/\$([\s\S]+?)\$/);
  if (dollars) return dollars[1].trim();
  if (/[_^{}]/.test(text)) return text;
  return '';
}

// ---------------------------------------------------------------------------
// Turndown service with custom rules
// ---------------------------------------------------------------------------

export function buildTurndown(): TurndownService {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
  });

  // Custom Table Rules
  turndown.addRule('tableCell', {
    filter: ['th', 'td'],
    replacement: function (content: string, node: any) {
      return ' ' + content.trim().replace(/\n/g, '<br>') + ' |';
    },
  });
  turndown.addRule('tableRow', {
    filter: 'tr',
    replacement: function (content: string, node: any) {
      let borderCells = '';
      const alignMap: Record<string, string> = { left: ':---', right: '---:', center: ':---:' };
      const parent = node.parentNode;
      const isHeader =
        parent.nodeName === 'THEAD' ||
        ((parent.nodeName === 'TABLE' || parent.nodeName === 'TBODY') &&
          parent.rows &&
          parent.rows[0] === node &&
          Array.from(node.children).every((c: any) => c.nodeName === 'TH'));

      if (isHeader) {
        borderCells = '|';
        for (let i = 0; i < node.children.length; i++) {
          const cell = node.children[i];
          const align = String(cell.getAttribute('align') || '').toLowerCase();
          const border = alignMap[align] || '---';
          borderCells += ` ${border} |`;
        }
        borderCells += '\n';
      }
      return '|' + content + '\n' + borderCells;
    },
  });
  turndown.addRule('tableSection', {
    filter: ['thead', 'tbody', 'tfoot'],
    replacement: function (content: string) {
      return content;
    },
  });
  turndown.addRule('table', {
    filter: 'table',
    replacement: function (content: string) {
      return '\n\n' + content + '\n\n';
    },
  });

  turndown.addRule('bold', {
    filter: ['strong', 'b'],
    replacement: function (content: string) {
      const cleaned = content.replace(/\s+/g, ' ').trim();
      return cleaned ? `**${cleaned}**` : '';
    },
  });

  turndown.addRule('heading', {
    filter: function (node: any) {
      if (!node || !node.nodeName) return false;
      const name = String(node.nodeName).toLowerCase();
      if (name.length === 2 && name[0] === 'h' && name[1] >= '1' && name[1] <= '6') return true;
      return node.getAttribute && node.getAttribute('role') === 'heading';
    },
    replacement: function (content: string) {
      const cleaned = content.replace(/\s+/g, ' ').trim();
      if (!cleaned) return '';
      return `\n\n**${cleaned}**\n\n`;
    },
  });

  // Rule to skip MathML annotations and hidden accessibility elements
  turndown.addRule('skipHidden', {
    filter: function (node: any) {
      const style = node.getAttribute('style') || '';
      if (isMathNode(node)) return false;
      return (
        node.getAttribute('aria-hidden') === 'true' ||
        style.includes('opacity: 0') ||
        style.includes('display: none') ||
        node.classList.contains('visually-hidden')
      );
    },
    replacement: function () {
      return '';
    },
  });

  // Rule for MathJax containers to extract LaTeX
  turndown.addRule('mathJax', {
    filter: function (node: any) {
      if (!node || !node.nodeName) return false;
      const name = String(node.nodeName).toLowerCase();
      if (name === 'mjx-container' || name === 'mjx-assistive-mml') return true;
      if (name === 'span' && hasMathJaxClass(node)) return true;
      return false;
    },
    replacement: function (content: string, node: any) {
      const latex = extractLatexFromNode(node);
      if (latex) return `$${latex}$`;
      return content;
    },
  });

  // Rule for MathML to LaTeX extraction
  turndown.addRule('mathML', {
    filter: function (node: any) {
      return node.nodeName === 'MATH';
    },
    replacement: function (_content: string, node: any) {
      const annotation = node.querySelector('annotation[encoding="application/x-tex"]');
      if (annotation) {
        return '$' + String(annotation.textContent).trim() + '$';
      }
      return String(node.textContent).trim();
    },
  });

  // Rule for subscripts
  turndown.addRule('subscript', {
    filter: ['sub', 'msub'],
    replacement: function (content: string) {
      return '~' + content + '~';
    },
  });

  // Rule for superscripts
  turndown.addRule('superscript', {
    filter: ['sup', 'msup'],
    replacement: function (content: string) {
      return '^' + content + '^';
    },
  });

  // Remove media and marker elements that don't translate to useful
  // Markdown. In turndown 7.x the built-in image rule is checked before
  // `remove`, so override it via `addRule` (unshifted to the front of the
  // rule array); the rest have no built-in rules and `remove` suffices.
  turndown.addRule('removeImg', {
    filter: 'img',
    replacement: () => '',
  });
  turndown.remove(['script', 'style', 'noscript', 'picture', 'figure']);

  return turndown;
}

// ---------------------------------------------------------------------------
// Post-processing normalizers
// ---------------------------------------------------------------------------

function normalizeInlineMath(markdown: string): string {
  if (!markdown) return markdown;
  return markdown.replace(/\$([\s\S]*?)\$/g, (_match, inner: string) => {
    const cleaned = inner.replace(/\s*\n+\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
    return `$${cleaned}$`;
  });
}

function stripMarkdownImages(markdown: string): string {
  if (!markdown) return markdown;
  return markdown
    .replace(/!\[[^\]]*]\([^)]+\)\s*/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeListIndentation(markdown: string): string {
  if (!markdown) return markdown;
  const lines = markdown.split('\n');
  const listRe = /^(\s+)([-*]|\d+\.)\s+/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(listRe);
    if (!match) continue;
    const indent = match[1].length;
    if (indent > 0 && indent < 4) {
      lines[i] = line.trimStart();
    }
  }
  return lines.join('\n');
}

function stripTextFragmentsFromLinks(markdown: string): string {
  if (!markdown) return markdown;
  return markdown.replace(/\(([^)\s]+)\)/g, (match: string, url: string) => {
    let cleaned = url;
    try {
      const parsed = new URL(url);
      if (parsed.hash && parsed.hash.includes(':~:text=')) {
        parsed.hash = '';
        cleaned = parsed.toString();
      }
    } catch {
      cleaned = url.replace(/#:~:text=[^)]*/g, '');
    }
    return `(${cleaned})`;
  });
}

function normalizePrepositionsBlock(markdown: string): string {
  if (!markdown) return markdown;
  const lines = markdown.split('\n');
  const labelRe = /^(\s*)[-*]\s+\*\*[^*]*prepositions[^*]*:\*\*\s*$/i;
  const listItemRe = /^(\s*)([-*]|\d+\.)\s+/;
  const stripFormatting = (text: string) =>
    text
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();

  const isPrepositionItem = (text: string) => {
    if (!text) return false;
    const cleaned = stripFormatting(text);
    if (/^\*\*[^*]+:\*\*/.test(text)) return true;
    if (/^[A-Za-z][A-Za-z'\-]*:\s/.test(cleaned)) return true;
    const words = cleaned
      .replace(/[^A-Za-z'’-]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return words.length > 0 && words.length <= 2 && cleaned.length <= 18;
  };

  const isShortToken = (text: string) => {
    const cleaned = stripFormatting(text)
      .replace(/[.,;:!?]+$/g, '')
      .trim();
    if (!cleaned) return false;
    if (/:/.test(cleaned)) return false;
    const words = cleaned.split(/\s+/).filter(Boolean);
    if (words.length > 2) return false;
    return /^[A-Za-z'’\-]+$/.test(cleaned) || /^[A-Za-z'’\-]+(\s+[A-Za-z'’\-]+)$/.test(cleaned);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const labelMatch = line.match(labelRe);
    if (!labelMatch) continue;
    const parentIndent = labelMatch[1].length;
    const segments: string[] = [];
    let j = i + 1;

    while (j < lines.length) {
      const next = lines[j];
      if (!next.trim()) {
        j += 1;
        continue;
      }
      const listMatch = next.match(listItemRe);
      if (listMatch) {
        const indent = listMatch[1].length;
        if (indent <= parentIndent) break;
        const content = next.replace(/^\s*([-*]|\d+\.)\s+/, '').trim();
        segments.push(content);
        j += 1;
        continue;
      }
      const indentMatch = next.match(/^(\s*)/);
      const indent = indentMatch ? indentMatch[1].length : 0;
      if (indent > parentIndent && segments.length) {
        const continuation = next.trim();
        segments[segments.length - 1] = `${segments[segments.length - 1]} ${continuation}`.trim();
        j += 1;
        continue;
      }
      break;
    }

    if (!segments.length) continue;
    const hasLabeledItems = segments.some((segment) => /:/.test(stripFormatting(segment)));
    const shortTokenOnly = segments.every((segment) => isShortToken(segment));
    const shouldCollapse =
      !hasLabeledItems &&
      (shortTokenOnly || segments.every((segment) => !isPrepositionItem(segment)));
    if (!shouldCollapse) continue;

    let sentence: string;
    if (shortTokenOnly) {
      const cleaned = segments
        .map((segment) => stripFormatting(segment).replace(/[.,;:!?]+$/g, '').trim());
      sentence = cleaned.join(', ');
    } else {
      sentence = segments.join(' ').replace(/\s{2,}/g, ' ').trim();
    }
    lines.splice(i, j - i, `${' '.repeat(parentIndent)}- **Prepositions:** ${sentence}`);
  }

  return lines.join('\n');
}

function normalizeHorizontalRules(markdown: string): string {
  if (!markdown) return markdown;
  let out = markdown;
  out = out.replace(/([^\n])\s*---\s*(\n|$)/g, '$1\n\n---\n\n');
  out = out.replace(/\n{3,}/g, '\n\n');
  return out;
}

function ensureSectionSpacing(markdown: string): string {
  if (!markdown) return markdown;
  const lines = markdown.split('\n');
  const sectionRe = /^\*\*[A-H]\)\s/;
  for (let i = 1; i < lines.length; i += 1) {
    if (!sectionRe.test(lines[i].trim())) continue;
    if (lines[i - 1].trim() !== '') {
      lines.splice(i, 0, '');
      i += 1;
    }
  }
  return lines.join('\n');
}

function splitInlineSectionHeading(markdown: string): string {
  if (!markdown) return markdown;
  return markdown.replace(
    /(^|\n)(\*\*[A-H]\)[^*]+\*\*)(\S)/g,
    (_match: string, lead: string, heading: string, rest: string) => `${lead}${heading}\n\n${rest}`
  );
}

function expandInlineLabeledLists(markdown: string): string {
  if (!markdown) return markdown;
  const lines = markdown.split('\n');
  const labelLineRe = /^(\s*)[-*]\s+\*\*([^*]+):\*\*\s*(.+)$/;
  const listLabels = ['prepositions', 'example sentences', 'examples'];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = line.match(labelLineRe);
    if (!match) continue;
    const indent = match[1];
    const label = match[2].trim();
    let rest = match[3].trim();
    if (!rest) continue;

    const labelLower = label.toLowerCase();
    if (!listLabels.some((name) => labelLower.includes(name))) continue;
    if (/^not applicable/i.test(rest)) continue;
    if (/^\d+\./.test(rest)) continue;

    rest = rest.replace(/^_+|_+$/g, '').replace(/^\*+|\*+$/g, '').trim();
    const parts = rest
      .split(/[,;]|\s+and\s+/i)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length < 2) continue;

    const nested = parts.map((part) => `${indent}    - ${part}`);
    lines.splice(i, 1, `${indent}- **${label}:**`, ...nested);
    i += nested.length;
  }

  return lines.join('\n');
}

function indentNestedLists(markdown: string): string {
  if (!markdown) return markdown;
  const lines = markdown.split('\n');
  const parentBulletRe = /^[-*]\s+\*\*[^*]+:\*\*\s*$/;
  const labelCaptureRe = /^[-*]\s+\*\*([^*]+):\*\*/;
  const listItemRe = /^([-*]|\d+\.)\s+/;
  const boundaryLabels = [
    'definition',
    'definitions',
    'source',
    'sources',
    'word type',
    'word class',
    'prepositions',
    'example sentences',
    'examples',
    'synonyms',
    'antonyms',
    'comment',
    'commentary',
    'creative writing',
    'score',
    'phonetic',
    'ipa',
    'etymology',
    'summary',
    'usage',
  ];
  let nesting = false;
  let parentIndent = 0;
  let childIndent = 4;

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    const indentMatch = line.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1].length : 0;
    const trimmed = line.trim();
    const isListItem = listItemRe.test(trimmed);

    if (nesting) {
      if (trimmed === '') {
        lines[i] = line;
        continue;
      }
      if (isListItem) {
        if (indent <= parentIndent) {
          const labelMatch = trimmed.match(labelCaptureRe);
          if (labelMatch) {
            const labelLower = labelMatch[1].toLowerCase();
            if (boundaryLabels.some((label) => labelLower.includes(label))) {
              nesting = false;
            }
          }
        }
        if (nesting) {
          if (indent <= parentIndent || indent < childIndent) {
            line = `${' '.repeat(childIndent)}${line.trimStart()}`;
          }
          lines[i] = line;
          continue;
        }
      }
      nesting = false;
    }

    if (parentBulletRe.test(trimmed)) {
      nesting = true;
      parentIndent = indent;
      childIndent = parentIndent + 4;
    }

    lines[i] = line;
  }

  return lines.join('\n');
}

export function normalizeMarkdownOutput(markdown: string): string {
  let out = markdown || '';
  out = out.replace(/\u00a0/g, ' ');
  out = stripMarkdownImages(out);
  out = expandInlineLabeledLists(out);
  out = normalizePrepositionsBlock(out);
  out = indentNestedLists(out);
  out = normalizeListIndentation(out);
  out = splitInlineSectionHeading(out);
  out = ensureSectionSpacing(out);
  out = stripTextFragmentsFromLinks(out);
  out = normalizeHorizontalRules(out);
  out = normalizeInlineMath(out);
  return out.trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function applyTurnSeparators(markdown: string): string {
  if (!markdown) return markdown;
  const token = TURN_SEPARATOR_TOKEN;
  const re = new RegExp(`\\s*${escapeRegExp(token)}\\s*`, 'g');
  return markdown.replace(re, `\n\n${token}\n\n`);
}
