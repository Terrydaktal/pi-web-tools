import assert from "node:assert/strict";
import { test } from "node:test";
import { openLibrary } from "../web-search/scholarly-books.ts";
import type { ScholarTransport } from "../web-search/scholarly-search.ts";

test("Open Library links public items only when the returned edition is public", async () => {
  const query = 'title:"Fonetyka i fonologia"';
  const signal = new AbortController().signal;
  const catalog = "https://openlibrary.org";
  const editions = (...docs: unknown[]) => ({ docs });
  const transport: ScholarTransport = {
    json: async (options) => {
      const endpoint = new URL(options.url);
      assert.equal(endpoint.origin, catalog);
      assert.equal(endpoint.pathname, "/search.json");
      assert.equal(endpoint.searchParams.get("q"), query);
      assert.equal(endpoint.searchParams.get("limit"), "8");
      assert.equal(options.signal, signal);
      return { docs: [
        {
          key: "/works/OL1W", title: " Fonetyka i fonologia języka polskiego ", ebook_access: "no_ebook",
          first_publish_year: 1980, author_name: [" Bożena Wierzchowska ", null], ia: ["discard_this"],
        },
        {
          key: "OL2W", title: "Public edition", ebook_access: "public", first_publish_year: 1813,
          editions: editions({ key: "/books/OL21M", ebook_access: "public", ia: ["../../incorrect", "valid_public-item"] }),
        },
        {
          key: "/works/OL3W", title: "Restricted edition of a public work", ebook_access: "public",
          ia: ["restricted-item"],
          editions: editions({ key: "/books/OL31M", ebook_access: "borrowable", ia: ["restricted-item"] }),
        },
        {
          key: "/works/OL4W", title: " Lending catalog ", ebook_access: "borrowable",
          editions: editions({ key: "/books/OL41M", ebook_access: "borrowable", ia: ["borrowable-item"] }),
        },
        {
          key: "/works/OL5W", title: "Accessible edition", ebook_access: "printdisabled",
          editions: editions({ key: "/books/OL51M", ebook_access: "printdisabled", ia: ["restricted-item"] }),
        },
        {
          key: "/works/OL6W", title: "Unknown access", ebook_access: "unclassified", first_publish_year: 10000,
          author_name: Array(22).fill("a".repeat(200)),
        },
        { key: "//example.org/works/OL7W", title: "Invalid work key" },
        { key: "/works/OL8W", title: " " },
        { key: "/works/OL9W", title: "Beyond provider limit" },
      ] };
    },
    resource: async () => { throw new Error("Open Library search needs one JSON request"); },
  };

  const books = await openLibrary({ query, limit: 8, signal, timeoutMs: 1000 }, transport);
  assert.deepEqual(books.map(book => book.openLibraryId), ["OL1W", "OL2W", "OL3W", "OL4W", "OL5W", "OL6W"]);
  assert.deepEqual(books[0], {
    kind: "book", openLibraryId: "OL1W", title: "Fonetyka i fonologia języka polskiego", url: `${catalog}/works/OL1W`,
    authors: ["Bożena Wierzchowska"], published: "1980", access: { label: "Catalog only" },
  });
  assert.equal(books[1].access?.url, "https://archive.org/details/valid_public-item");
  assert.equal(books[2].access?.url, `${catalog}/works/OL3W`);
  assert.equal(books[3].access?.url, `${catalog}/books/OL41M`);
  assert.equal(books[4].access?.url, `${catalog}/books/OL51M`);
  assert.match(books[5].access?.label ?? "", /unknown/);
  assert.equal(books[5].published, undefined);
  assert.equal(books[5].authors?.length, 20);
  assert.equal(books[5].authors?.[0].length, 120);
  assert.ok(books.every(book => !book.pdfUrl));
});
