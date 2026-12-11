import { lookup } from "node:dns/promises";
import { request as requestHttp, type IncomingMessage } from "node:http";
import { request as requestHttps } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { bounded } from "./page-loading.ts";
import { MAX_PAGE_HTML_BYTES } from "./page-limits.ts";

type Address = { address: string; family: number };
export type PublicRequestOptions = {
  url: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (phase: string, detail?: string) => void;
};

const ipv4Restricted = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) {
  ipv4Restricted.addSubnet(network, prefix);
}
const ipv6GlobalUnicast = new BlockList();
ipv6GlobalUnicast.addSubnet("2000::", 3, "ipv6");
const ipv6Restricted = new BlockList();
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  ipv6Restricted.addSubnet(network, prefix, "ipv6");
}

function publicAddress(address: string) {
  const family = isIP(address);
  if (family === 4) return !ipv4Restricted.check(address);
  return family === 6 && ipv6GlobalUnicast.check(address, "ipv6") && !ipv6Restricted.check(address, "ipv6");
}

export function publicPageUrl(raw: string, base?: URL): URL {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 4096) throw new Error("Supply a valid public HTTP(S) URL.");
  const value = raw.trim();
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !/^[^/:]+:\d+(?:[/?#]|$)/.test(value);
  let url: URL;
  try {
    url = new URL(base || withScheme ? value : `https://${value}`, base);
  } catch {
    throw new Error("Supply a valid public HTTP(S) URL.");
  }
  if (!["https:", "http:"].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error("Public webpage URLs must use HTTP or HTTPS without credentials.");
  }
  return url;
}

type Resolve = (hostname: string) => Promise<Address[]>;
const systemResolve: Resolve = hostname => lookup(hostname, { all: true });

export function publicDestinationHost(url: URL) {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = isIP(hostname);
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") ||
      (family ? !publicAddress(hostname) : !hostname.includes("."))) {
    throw new Error("Public webpage fetch requires a public network destination.");
  }
  return hostname;
}

export async function resolvePublicPage(url: URL, resolve: Resolve = systemResolve): Promise<Address[]> {
  const hostname = publicDestinationHost(url);
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await resolve(hostname);
  if (!addresses.length || addresses.some(({ address, family }) => family !== isIP(address) || !publicAddress(address))) {
    throw new Error("Public webpage fetch requires a public network destination.");
  }
  return addresses;
}

// Keep the checked addresses on the actual socket connection.
export function pinnedLookup(addresses: Address[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

type Open = (url: URL, addresses: Address[], signal: AbortSignal, headers: Record<string, string>) => Promise<IncomingMessage>;
type Transport = { resolve?: Resolve; open?: Open };
const openPublicPage: Open = (url, addresses, signal, headers) => new Promise((resolve, reject) => {
  const send = url.protocol === "https:" ? requestHttps : requestHttp;
  const request = send(url, {
    signal, agent: false,
    headers: { "user-agent": "pi-web-search/0.2", "accept-encoding": "gzip, deflate, br", ...headers },
    lookup: pinnedLookup(addresses),
  }, resolve);
  request.once("error", reject);
  request.end();
});

async function* countedBody(response: IncomingMessage, maxBytes: number) {
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error(`Webpage response exceeds the ${maxBytes / (1024 * 1024)} MiB transfer limit.`);
    yield chunk;
  }
}

async function readBody(response: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if (Number(response.headers["content-length"]) > maxBytes) {
    throw new Error(`Webpage response exceeds the ${maxBytes / (1024 * 1024)} MiB transfer limit.`);
  }
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
  const decoder = encoding === "br" ? createBrotliDecompress()
    : encoding === "gzip" ? createGunzip()
      : encoding === "deflate" ? createInflate() : undefined;
  if (!decoder && encoding && encoding !== "identity") throw new Error("Unsupported webpage content encoding.");
  const input = Readable.from(countedBody(response, maxBytes));
  if (decoder) {
    input.once("error", error => decoder.destroy(error));
    input.pipe(decoder);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const inputChunk of decoder ?? input) {
      const chunk = Buffer.isBuffer(inputChunk) ? inputChunk : Buffer.from(inputChunk);
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error(`Webpage body exceeds the ${maxBytes / (1024 * 1024)} MiB extraction limit.`);
      chunks.push(chunk);
    }
  } finally {
    input.destroy();
    decoder?.destroy();
  }
  return Buffer.concat(chunks, bytes);
}

export function decodeWebText(body: Buffer, contentType: string): string {
  const charset = contentType.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
  let textDecoder: TextDecoder;
  try { textDecoder = new TextDecoder(charset); }
  catch { textDecoder = new TextDecoder("utf-8"); }
  return textDecoder.decode(body);
}

export class PublicHttpError extends Error {
  readonly statusCode: number | undefined;

  constructor(statusCode: number | undefined) {
    super(`Public webpage request returned HTTP ${statusCode ?? "unknown"}.`);
    this.statusCode = statusCode;
  }
}

export function publicRequestTimeout(timeoutMs = 30_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new Error("Webpage timeout must be 1–120000 ms.");
  return timeoutMs;
}

type ResourceOptions = PublicRequestOptions & {
  accept?: string;
  headers?: Record<string, string>;
  checkUrl?: (url: URL) => void;
  bodyLimit?: (mediaType: string) => number;
};

/** Fetch a bounded public response over a fresh DNS-vetted connection on each hop. */
export async function fetchPublicResource(
  { url, signal, timeoutMs = 30_000, onProgress, accept = "*/*", headers, checkUrl, bodyLimit }: ResourceOptions,
  { resolve = systemResolve, open = openPublicPage }: Transport = {},
) {
  publicRequestTimeout(timeoutMs);
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const started = performance.now();
  const visited = new Set<string>();
  let current = publicPageUrl(url);
  const origin = current.origin;
  for (;;) {
    combined.throwIfAborted();
    current.hash = "";
    checkUrl?.(current);
    if (visited.has(current.href) || visited.size >= 8) throw new Error("Webpage redirect limit reached.");
    visited.add(current.href);
    const addresses = await bounded(resolvePublicPage(current, resolve), timeoutMs, combined);
    onProgress?.("Fetching public webpage", current.hostname);
    const response = await open(current, addresses, combined, {
      accept, ...(current.origin === origin ? headers : undefined),
    });
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
        if (!response.headers.location) throw new Error("Webpage redirect is missing its destination.");
        current = publicPageUrl(response.headers.location, current);
        continue;
      }
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        throw new PublicHttpError(response.statusCode);
      }
      const contentType = response.headers["content-type"] ?? "";
      const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
      const body = await readBody(response, bodyLimit?.(mediaType) ?? MAX_PAGE_HTML_BYTES);
      combined.throwIfAborted();
      return { body, contentType, mediaType, finalUrl: current.href, elapsedMs: Math.round(performance.now() - started) };
    } finally {
      response.destroy();
    }
  }
}

export function isHtmlMediaType(mediaType: string) {
  return mediaType === "text/html" || mediaType === "application/xhtml+xml";
}

export function isJsonMediaType(mediaType: string) {
  return mediaType === "application/json" || mediaType === "text/json" || mediaType.endsWith("+json");
}

export async function fetchPublicJson(options: ResourceOptions): Promise<unknown> {
  const response = await fetchPublicResource({
    ...options, accept: "application/json",
    bodyLimit(mediaType) {
      if (!isJsonMediaType(mediaType)) throw new Error("Expected a JSON response from the provider.");
      return MAX_PAGE_HTML_BYTES;
    },
  });
  return JSON.parse(decodeWebText(response.body, response.contentType));
}

/** Retrieve a public HTML document without a browser profile or cookies. */
export async function fetchPublicPage(options: PublicRequestOptions, transport?: Transport) {
  const response = await fetchPublicResource({
    ...options, accept: "text/html, application/xhtml+xml",
    bodyLimit(mediaType) {
      if (!isHtmlMediaType(mediaType)) throw new Error("Public webpage fetch requires an HTML response.");
      return MAX_PAGE_HTML_BYTES;
    },
  }, transport);
  return {
    html: decodeWebText(response.body, response.contentType),
    finalUrl: response.finalUrl,
    elapsedMs: response.elapsedMs,
  };
}
