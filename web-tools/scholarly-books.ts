import { setTimeout as delay } from "node:timers/promises";
import type { Paper, ProviderRequest, ScholarTransport } from "./scholarly-search.ts";
import { limitedText, list, record } from "./web-values.ts";

const openLibraryOrigin = "https://openlibrary.org";
let nextOpenLibraryRequest = 0;

function bookAccess(book: Record<string, unknown>, workUrl: string): Paper["access"] {
  // The work's access applies to its most accessible edition. Match it against the
  // returned edition before linking to an item, since other editions may be restricted.
  const edition = record(list(record(book.editions)?.docs)[0]);
  const editionKey = edition?.ebook_access === book.ebook_access ? edition?.key : undefined;
  const editionUrl = typeof editionKey === "string" && /^\/books\/OL\d{1,12}M$/.test(editionKey)
    ? `${openLibraryOrigin}${editionKey}`
    : undefined;

  switch (book.ebook_access) {
    case "public": {
      const archiveId = editionUrl && list(edition?.ia).slice(0, 10).find(id =>
        typeof id === "string" && /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(id));
      const url = archiveId ? `https://archive.org/details/${archiveId}` : editionUrl ?? workUrl;
      return { label: "Public ebook listed by Open Library", url };
    }
    case "borrowable":
      return { label: "Borrow through Open Library", url: editionUrl ?? workUrl };
    case "printdisabled":
      return { label: "Print-disability access through Open Library", url: editionUrl ?? workUrl };
    case "no_ebook":
      return { label: "Catalog only" };
    default:
      return { label: "Catalog record (ebook access unknown)" };
  }
}

export async function openLibrary({ query, limit, signal, timeoutMs }: ProviderRequest, transport: ScholarTransport): Promise<Paper[]> {
  signal.throwIfAborted();
  const endpoint = new URL("/search.json", openLibraryOrigin);
  endpoint.search = new URLSearchParams({
    q: query,
    limit: String(limit),
    fields: "key,title,author_name,first_publish_year,ebook_access,editions,editions.key,editions.ebook_access,editions.ia",
  }).toString();
  // Open Library allows one request per second without a registered contact.
  let wait = nextOpenLibraryRequest - performance.now();
  while (wait > 0) {
    await delay(Math.ceil(wait), undefined, { signal });
    wait = nextOpenLibraryRequest - performance.now();
  }
  signal.throwIfAborted();
  nextOpenLibraryRequest = performance.now() + 1000;
  const result = record(await transport.json({ url: endpoint.href, signal, timeoutMs }));
  if (!Array.isArray(result?.docs)) throw new Error("Open Library returned an unexpected search response.");

  return result.docs.slice(0, limit).flatMap(value => {
    const book = record(value);
    const key = book?.key;
    const openLibraryId = typeof key === "string" ? /^(?:\/works\/)?(OL\d{1,12}W)$/.exec(key)?.[1] : undefined;
    const title = limitedText(book?.title);
    if (!book || !openLibraryId || !title) return [];
    const url = `${openLibraryOrigin}/works/${openLibraryId}`;
    const year = book.first_publish_year;
    return [{
      title, url, kind: "book", openLibraryId, access: bookAccess(book, url),
      published: typeof year === "number" && Number.isInteger(year) && year >= 1 && year <= 9999 ? String(year) : undefined,
      authors: list(book.author_name).slice(0, 20).flatMap(value => {
        const author = limitedText(value, 120);
        return author ? [author] : [];
      }),
    }];
  });
}
