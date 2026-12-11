import { PublicHttpError, publicDestinationHost } from "./public-page.ts";
import type { Paper, ProviderRequest, ScholarTransport } from "./scholarly-search.ts";
import { httpLink, list, record } from "./web-values.ts";

function publicLink(value: unknown): string | undefined {
  const url = httpLink(value);
  if (!url) return;
  try {
    publicDestinationHost(new URL(url));
    return url;
  } catch { /* Skip links to local or reserved destinations. */ }
}

export async function unpaywallAccess(doi: string, email: string, { signal, timeoutMs }: ProviderRequest,
  transport: ScholarTransport): Promise<Pick<Paper, "pdfUrl" | "access">> {
  const endpoint = new URL(`https://api.unpaywall.org/v2/${encodeURIComponent(doi)}`);
  endpoint.searchParams.set("email", email);
  let response: Record<string, unknown> | undefined;
  try {
    response = record(await transport.json({
      url: endpoint.href, signal, timeoutMs,
      checkUrl(url) {
        if (url.origin !== endpoint.origin) throw new Error("Unpaywall redirected outside its API origin.");
      },
    }));
  } catch (error) {
    if (error instanceof PublicHttpError && error.statusCode === 404) return {};
    throw error;
  }
  if (!response || typeof response.is_oa !== "boolean") throw new Error("Unpaywall returned an unexpected response.");
  if (!response.is_oa) return {};

  const label = "Open access via Unpaywall";
  let landingUrl: string | undefined;
  for (const value of [response.best_oa_location, ...list(response.oa_locations)]) {
    const location = record(value);
    const pdfUrl = publicLink(location?.url_for_pdf);
    if (pdfUrl) return { pdfUrl, access: { label, url: pdfUrl } };
    landingUrl ??= publicLink(location?.url_for_landing_page) ?? publicLink(location?.url);
  }
  return landingUrl ? { access: { label, url: landingUrl } } : {};
}
