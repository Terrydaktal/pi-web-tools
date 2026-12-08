export const MAX_PAGE_HTML_BYTES = 2 * 1024 * 1024;

export function assertPageHtmlSize(html: string) {
  if (html.length > MAX_PAGE_HTML_BYTES || Buffer.byteLength(html) > MAX_PAGE_HTML_BYTES) {
    throw new Error("Webpage HTML exceeds the 2 MiB extraction limit.");
  }
}
