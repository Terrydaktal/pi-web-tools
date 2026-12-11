import { httpLink, limitedText, list, record } from "./web-values.ts";

export type PageMetadata = {
  description?: string;
  publishedAt?: string;
  uploadedAt?: string;
  modifiedAt?: string;
  canonicalUrl?: string;
  siteName?: string;
  author?: string;
  videoId?: string;
  viewCount?: string;
};

function jsonObjectAt(text: string, start: number): Record<string, unknown> | undefined {
  if (text[start] !== "{") return;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') quoted = true;
    else if (character === "{") depth++;
    else if (character === "}" && --depth === 0) {
      try { return record(JSON.parse(text.slice(start, index + 1))); }
      catch { return undefined; }
    }
  }
}

export function youtubeVideoId(url: URL) {
  if (url.hostname !== "youtu.be" && !/(?:^|\.)youtube\.com$/.test(url.hostname)) return;
  const videoId = url.hostname === "youtu.be" ? url.pathname.split("/")[1]
    : url.searchParams.get("v") || /^\/(?:shorts|live|embed)\/([^/]+)/.exec(url.pathname)?.[1];
  if (videoId && /^[\w-]{11}$/.test(videoId)) return videoId;
}

function youtubeVideo(url: URL | undefined, doc: Document) {
  const videoId = url && youtubeVideoId(url);
  if (!videoId) return;
  for (const script of doc.scripts) {
    const text = script.textContent || "";
    const assignment = /(?:\b(?:var|let|const)\s+ytInitialPlayerResponse|window(?:\.ytInitialPlayerResponse|\[["']ytInitialPlayerResponse["']\]))\s*=\s*/.exec(text);
    if (!assignment) continue;
    const player = jsonObjectAt(text, assignment.index + assignment[0].length);
    const video = record(player?.videoDetails);
    if (video?.videoId === videoId) {
      return { video, videoId, microformat: record(record(player?.microformat)?.playerMicroformatRenderer) };
    }
  }
}

function structuredPage(doc: Document) {
  for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
    let value: unknown;
    try { value = JSON.parse(script.textContent || ""); } catch { continue; }
    const roots = Array.isArray(value) ? value : [value];
    for (const root of roots) {
      for (const candidate of [root, ...list(record(root)?.["@graph"])]) {
        const entry = record(candidate);
        const type = entry?.["@type"];
        if ((Array.isArray(type) ? type : [type]).some(type =>
          typeof type === "string" && /(?:Article|Posting|VideoObject|WebPage)$/.test(type),
        )) return entry;
      }
    }
  }
}

export function extractPageMetadata(doc: Document, sourceUrl?: string): PageMetadata | undefined {
  const tags = new Map<string, string>();
  for (const meta of doc.head.querySelectorAll<HTMLMetaElement>("meta[content]")) {
    for (const attribute of ["name", "property", "itemprop"]) {
      const key = meta.getAttribute(attribute)?.toLowerCase();
      if (key && meta.content.trim() && !tags.has(key)) tags.set(key, meta.content);
    }
  }
  const meta = (...names: string[]) => names.map(name => tags.get(name)).find(Boolean);
  const structured = structuredPage(doc);
  const youtube = youtubeVideo(sourceUrl ? new URL(sourceUrl) : undefined, doc);
  const author = record((Array.isArray(structured?.author) ? structured?.author[0] : structured?.author));
  const views = youtube?.video.viewCount ?? meta("viewcount");
  const viewCount = typeof views === "number" && Number.isSafeInteger(views) ? String(views) : limitedText(views, 32);
  const metadata: PageMetadata = {
    description: limitedText(youtube?.video.shortDescription, 8000) ?? limitedText(structured?.description, 8000) ??
      limitedText(meta("og:description", "description", "twitter:description"), 8000),
    publishedAt: limitedText(meta("datepublished", "article:published_time") ?? youtube?.microformat?.publishDate ??
      structured?.datePublished, 80),
    uploadedAt: limitedText(meta("uploaddate") ?? youtube?.microformat?.uploadDate ?? structured?.uploadDate, 80),
    modifiedAt: limitedText(meta("article:modified_time", "datemodified") ?? structured?.dateModified, 80),
    canonicalUrl: httpLink(doc.querySelector('link[rel~="canonical"]')?.getAttribute("href") ?? meta("og:url"), sourceUrl),
    siteName: limitedText(meta("og:site_name")),
    author: limitedText(youtube?.video.author ?? author?.name ?? structured?.author ?? meta("author")),
    videoId: youtube?.videoId,
    viewCount: viewCount && /^\d+$/.test(viewCount) ? viewCount : undefined,
  };
  if (Object.values(metadata).some(value => value !== undefined)) return metadata;
}
