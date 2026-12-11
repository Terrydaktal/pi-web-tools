import { createServer, request as requestHttp, type IncomingHttpHeaders } from "node:http";
import { connect, type Socket } from "node:net";
import { bounded } from "../page-loading.ts";
import { pinnedLookup, publicDestinationHost, publicPageUrl, resolvePublicPage } from "../public-page.ts";

const MAX_BROWSER_TRAFFIC = 64 * 1024 * 1024;
const hopHeaders = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate",
  "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

function forwardedHeaders(headers: IncomingHttpHeaders) {
  const forwarded = { ...headers };
  for (const key of [...hopHeaders, ...(headers.connection?.split(",") ?? [])]) delete forwarded[key.trim().toLowerCase()];
  return forwarded;
}

/** Tunnel browser traffic through the same destination checks as the HTTP fetcher. */
export async function startPublicBrowserProxy(requestSignal: AbortSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([requestSignal, controller.signal]);
  const sockets = new Set<Socket>();
  let bytes = 0;
  const count = (data: Buffer) => {
    bytes += data.length;
    if (bytes > MAX_BROWSER_TRAFFIC && !signal.aborted) {
      controller.abort(new Error("Browser requests exceeded the 64 MiB traffic limit."));
    }
  };
  const resolve = (url: URL) => bounded(resolvePublicPage(url), 10_000, signal);
  const server = createServer(async (incoming, outgoing) => {
    incoming.once("error", () => outgoing.destroy());
    try {
      if (!incoming.url?.startsWith("http://")) throw new Error("Expected an absolute HTTP proxy URL.");
      const url = publicPageUrl(incoming.url);
      const addresses = await resolve(url);
      if (incoming.destroyed || outgoing.destroyed) return;
      const request = requestHttp(url, {
        agent: false, method: incoming.method, signal, lookup: pinnedLookup(addresses),
        headers: { ...forwardedHeaders(incoming.headers), host: url.host },
      }, response => {
        outgoing.writeHead(response.statusCode ?? 502, forwardedHeaders(response.headers));
        response.on("error", () => outgoing.destroy());
        response.on("data", count);
        response.pipe(outgoing);
      });
      request.on("error", () => {
        if (outgoing.headersSent) outgoing.destroy();
        else outgoing.writeHead(502).end();
      });
      outgoing.once("close", () => request.destroy());
      incoming.on("data", count);
      incoming.pipe(request);
    } catch {
      if (!outgoing.destroyed) outgoing.writeHead(403).end();
    }
  });
  server.maxConnections = 128;
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("connect", async (request, client, head) => {
    const reject = () => client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    client.on("error", () => client.destroy());
    try {
      if (!request.url || !/^(?:\[[^\]]+\]|[^:/?#@]+):\d+$/.test(request.url)) return reject();
      const url = publicPageUrl(`https://${request.url}`);
      const addresses = await resolve(url);
      if (client.destroyed) return;
      const upstream = connect({
        host: publicDestinationHost(url), port: Number(url.port || "443"),
        lookup: pinnedLookup(addresses), autoSelectFamily: true,
      });
      client.once("close", () => upstream.destroy());
      let joined = false;
      upstream.once("error", () => joined ? client.destroy() : reject());
      upstream.once("close", () => client.destroy());
      upstream.once("connect", () => {
        if (client.destroyed) return upstream.destroy();
        joined = true;
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        count(head);
        if (head.length) upstream.write(head);
        upstream.on("data", count);
        client.on("data", count);
        upstream.pipe(client);
        client.pipe(upstream);
      });
    } catch { if (!client.destroyed) reject(); }
  });
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const port = (server.address() as { port: number }).port;
  const disconnect = () => { for (const socket of sockets) socket.destroy(); };
  signal.addEventListener("abort", disconnect, { once: true });
  return {
    port, signal,
    async close() {
      signal.removeEventListener("abort", disconnect);
      disconnect();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
