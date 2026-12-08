import { lookup } from "node:dns/promises";
import { request as requestHttp, type IncomingMessage } from "node:http";
import { request as requestHttps } from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { bounded } from "./page-loading.ts";
import { MAX_PAGE_HTML_BYTES } from "./page-limits.ts";

type Address = { address: string; family: number };
type Options = {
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

export async function resolvePublicPage(url: URL, resolve: Resolve = systemResolve): Promise<Address[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") ||
      (!hostname.includes(".") && !isIP(hostname))) {
    throw new Error("Public webpage fetch requires a public network destination.");
  }
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await resolve(hostname);
  if (!addresses.length || addresses.some(({ address, family }) => family !== isIP(address) || !publicAddress(address))) {
    throw new Error("Public webpage fetch requires a public network destination.");
  }
  return addresses;
}

type Open = (url: URL, addresses: Address[], signal: AbortSignal) => Promise<IncomingMessage>;
const openPublicPage: Open = (url, addresses, signal) => new Promise((resolve, reject) => {
  const send = url.protocol === "https:" ? requestHttps : requestHttp;
  const request = send(url, {
    signal, agent: false,
    headers: { accept: "text/html, application/xhtml+xml", "accept-encoding": "gzip, deflate, br" },
    // Use the checked addresses for the actual connection while retaining the
    // original Host header, TLS hostname and certificate verification.
    lookup(_hostname, options, callback) {
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    },
  }, resolve);
  request.once("error", reject);
  request.end();
});

async function* countedBody(response: IncomingMessage) {
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_PAGE_HTML_BYTES) throw new Error("Webpage response exceeds the 2 MiB transfer limit.");
    yield chunk;
  }
}

async function readHtml(response: IncomingMessage): Promise<string> {
  if (!/^\s*(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(response.headers["content-type"] ?? "")) {
    throw new Error("Public webpage fetch requires an HTML response.");
  }
  if (Number(response.headers["content-length"]) > MAX_PAGE_HTML_BYTES) {
    throw new Error("Webpage response exceeds the 2 MiB transfer limit.");
  }
  const input = Readable.from(countedBody(response));
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
  const decoder = encoding === "br" ? createBrotliDecompress()
    : encoding === "gzip" ? createGunzip()
      : encoding === "deflate" ? createInflate() : undefined;
  if (!decoder && encoding && encoding !== "identity") throw new Error("Unsupported webpage content encoding.");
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
      if (bytes > MAX_PAGE_HTML_BYTES) throw new Error("Webpage HTML exceeds the 2 MiB extraction limit.");
      chunks.push(chunk);
    }
  } finally {
    input.destroy();
    decoder?.destroy();
  }
  const charset = response.headers["content-type"]?.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ?? "utf-8";
  let textDecoder: TextDecoder;
  try { textDecoder = new TextDecoder(charset); }
  catch { textDecoder = new TextDecoder("utf-8"); }
  return textDecoder.decode(Buffer.concat(chunks, bytes));
}

/** Retrieve a public HTML document with no browser profile, cookies, or persistent connections. */
export async function fetchPublicPage({ url, signal, timeoutMs = 30_000, onProgress }: Options,
  { resolve = systemResolve, open = openPublicPage }: { resolve?: Resolve; open?: Open } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new Error("Webpage timeout must be 1–120000 ms.");
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const started = performance.now();
  const visited = new Set<string>();
  let current = publicPageUrl(url);
  for (;;) {
    combined.throwIfAborted();
    current.hash = "";
    if (visited.has(current.href) || visited.size >= 8) throw new Error("Webpage redirect limit reached.");
    visited.add(current.href);
    const addresses = await bounded(resolvePublicPage(current, resolve), timeoutMs, combined);
    onProgress?.("Fetching public webpage", current.hostname);
    const response = await open(current, addresses, combined);
    try {
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
        if (!response.headers.location) throw new Error("Webpage redirect is missing its destination.");
        current = publicPageUrl(response.headers.location, current);
        continue;
      }
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`Public webpage request returned HTTP ${response.statusCode ?? "unknown"}.`);
      }
      const html = await readHtml(response);
      combined.throwIfAborted();
      return { html, finalUrl: current.href, elapsedMs: Math.round(performance.now() - started) };
    } finally {
      response.destroy();
    }
  }
}
