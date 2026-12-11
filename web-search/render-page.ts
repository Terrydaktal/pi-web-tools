import { fetchPageHtml } from "./aimode.ts";
import { launchPublicBrowser } from "./browser/browser-launcher.cjs";
import { startPublicBrowserProxy } from "./browser/public-proxy.ts";
import { publicDestinationHost, publicPageUrl, publicRequestTimeout, type PublicRequestOptions } from "./public-page.ts";
import { htmlDocument } from "./web-document.ts";

export async function renderPublicDocument(options: PublicRequestOptions) {
  const url = publicPageUrl(options.url);
  publicDestinationHost(url);
  const timeoutMs = publicRequestTimeout(options.timeoutMs ?? 45_000);
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const started = performance.now();
  const proxy = await startPublicBrowserProxy(signal);
  let browser: Awaited<ReturnType<typeof launchPublicBrowser>> | undefined;
  try {
    options.onProgress?.("Starting temporary browser");
    browser = await launchPublicBrowser({ proxyPort: proxy.port, signal: proxy.signal });
    const document = await fetchPageHtml({
      url: url.href, host: "127.0.0.1", port: browser.port, timeoutMs,
      launchIfMissing: false, denyDownloads: true, signal: proxy.signal, onProgress: options.onProgress,
    });
    publicDestinationHost(publicPageUrl(document.finalUrl));
    const page = await htmlDocument(url.href, document);
    proxy.signal.throwIfAborted();
    return { page, elapsedMs: Math.round(performance.now() - started) };
  } finally {
    try { await browser?.close(); }
    finally { await proxy.close(); }
  }
}
