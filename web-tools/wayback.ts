import { fetchPublicJson, publicDestinationHost, publicPageUrl, publicRequestTimeout } from "./public-page.ts";
import { dateOnly, record } from "./web-values.ts";
import { MAX_ARCHIVE_URLS } from "./tool-contract.ts";
import { youtubeVideoId } from "./page-metadata.ts";

export type ArchiveMode = "fallback" | "only";
export type ArchiveCapture = { originalUrl: string; captureUrl: string; capturedAt: string };

function archiveTarget(raw: string): string {
  const url = publicPageUrl(raw);
  publicDestinationHost(url);
  url.hash = "";
  return url.href;
}

export function waybackCapture(originalUrl: string, capture: string): ArchiveCapture {
  const url = publicPageUrl(capture);
  const timestamp = /^\/web\/(\d{14})(?:[a-z]+_)?\/https?:\/\//.exec(url.pathname)?.[1];
  if (url.hostname !== "web.archive.org" || url.port || !timestamp) {
    throw new Error("Wayback returned an invalid capture URL.");
  }
  url.protocol = "https:";
  const capturedAt = `${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}-${timestamp.slice(6, 8)}T` +
    `${timestamp.slice(8, 10)}:${timestamp.slice(10, 12)}:${timestamp.slice(12)}Z`;
  if (!Number.isFinite(Date.parse(capturedAt)) || new Date(capturedAt).toISOString() !== capturedAt.replace("Z", ".000Z")) {
    throw new Error("Wayback returned an invalid capture timestamp.");
  }
  return { originalUrl, captureUrl: url.href, capturedAt };
}

export async function findWaybackCapture(raw: string, options: { date?: string; signal?: AbortSignal } = {},
  fetchJson = fetchPublicJson): Promise<ArchiveCapture | undefined> {
  const originalUrl = archiveTarget(raw);
  const endpoint = new URL("https://archive.org/wayback/available");
  if (options.date !== undefined) endpoint.searchParams.set("timestamp", dateOnly(options.date, "Archive date").replaceAll("-", ""));
  const videoId = youtubeVideoId(new URL(originalUrl));
  const canonical = videoId ? `https://www.youtube.com/watch?v=${videoId}` : originalUrl;
  for (const target of new Set([originalUrl, canonical])) {
    endpoint.searchParams.set("url", target);
    const response = record(await fetchJson({ url: endpoint.href, signal: options.signal, timeoutMs: 12_000 }));
    const snapshots = record(response?.archived_snapshots);
    if (!snapshots) throw new Error("Wayback returned an unexpected availability response.");
    const closest = record(snapshots.closest);
    if (closest?.available !== true) continue;
    if (typeof closest.url !== "string" || !/^https?:\/\//i.test(closest.url)) {
      throw new Error("Wayback returned an invalid capture URL.");
    }
    return waybackCapture(originalUrl, closest.url);
  }
}

type Lookup = { originalUrl: string; status: "available"; capture: ArchiveCapture } |
  { originalUrl: string; status: "unavailable" | "error"; error?: string };

export async function lookupWebArchive(
  options: { urls: string[]; date?: string; timeoutMs?: number; signal?: AbortSignal },
  lookup = findWaybackCapture,
): Promise<Lookup[]> {
  if (!Array.isArray(options.urls) || !options.urls.length || options.urls.length > MAX_ARCHIVE_URLS) {
    throw new Error(`Supply 1–${MAX_ARCHIVE_URLS} public URLs for archive lookup.`);
  }
  const urls = [...new Set(options.urls.map(archiveTarget))];
  if (options.date !== undefined) dateOnly(options.date, "Archive date");
  const deadline = AbortSignal.timeout(publicRequestTimeout(options.timeoutMs ?? 60_000));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const results: Lookup[] = [];
  for (let start = 0; start < urls.length; start += 4) {
    options.signal?.throwIfAborted();
    const batch = await Promise.all(urls.slice(start, start + 4).map(async (originalUrl): Promise<Lookup> => {
      if (deadline.aborted) return { originalUrl, status: "error", error: "Archive lookup deadline reached." };
      try {
        const capture = await lookup(originalUrl, { date: options.date, signal });
        return capture ? { originalUrl, status: "available", capture } : { originalUrl, status: "unavailable" };
      } catch (error) {
        options.signal?.throwIfAborted();
        return { originalUrl, status: "error", error: error instanceof Error ? error.message : String(error) };
      }
    }));
    results.push(...batch);
  }
  return results;
}

export function formatArchiveLookups(results: Lookup[]): string {
  return results.map(result => {
    const url = `<${result.originalUrl}>`;
    if (result.status === "available") {
      return `- ${url} · ${result.capture.capturedAt} · <${result.capture.captureUrl}>`;
    }
    return `- ${url} · ${result.status === "error" ? result.error : "No available capture found."}`;
  }).join("\n");
}
