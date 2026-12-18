# pi-web-tools

Pi extension for ranked web, news, image, and scholarly search, Google AI Mode,
public document retrieval, JavaScript rendering, and Wayback recovery.

| Tool | Use |
| --- | --- |
| `web_search` | Ranked web, news, or image results with optional excerpts read from the source pages |
| `scholarly_search` | Papers and books from Crossref, arXiv, Semantic Scholar, PubMed, and Open Library |
| `google_ai_search` | Google AI Mode answers, source links, and follow-up conversations |
| `fetch_webpage` | Public HTML and its metadata, text PDFs, JSON, CSV, and plain text |
| `render_webpage` | Public pages whose content appears after JavaScript runs |
| `extract_webpage_snippets` | Keyword passages from a URL or retained snapshot |
| `lookup_web_archive` | Wayback capture availability and capture dates for a list of URLs |

Google AI Mode uses the configured CDP browser profile at
`127.0.0.1:9233` by default. It launches that browser if the debugging port is
closed. The browser launcher retains its configured
display backend and feature flags. For example, `google-chrome-stable` reads
`~/.config/chrome-flags.conf`, so a configured X11/Xwayland backend is respected
even when the desktop session uses Wayland.

Browser launch and process ownership use the local helpers in `web-tools/browser/`.
The launcher stops Chrome and its helpers on failed startup; ready browsers
remain available between Pi sessions. Startup stderr is capped in
`<user-data-dir>/chatbot-launch.log`. No sibling checkout is required.

Google AI Mode and the renderer let Chrome load normal page resources. The
document and snippet tools use credential-free HTTP and read the response
without executing page scripts. `render_webpage` starts a temporary signed-out
browser with a public-destination proxy.

## Repository Structure

```text
index.ts              Standalone Pi entrypoint
web-tools/            CDP search, public retrieval, extractors, and provider adapters
  browser/            Browser launcher, process guard, and renderer proxy
web-search            Compatibility symlink used by the Opsec packager
bin/pi-web-tools.ts   Standalone CLI
test/                 Browser, CLI, and Pi integration fixtures
docs/                 Reconstructed source provenance and split history
```

The CLI and Pi adapter share the same engines. The Opsec VM relay and deployment
live in the Opsec repository.

The first two commits reconstruct the engine and Pi integration from one
verified 13 September 2026 runtime archive. The next commit records the later
additions and current repairs. These commits were created on 9 October 2026;
they do not claim to recover original commit dates or separate historical
revisions. See [the history record](docs/HISTORY.md) and
[archived source hashes](docs/history-source.json).

## How each tool works

### `google_ai_search`

1. Connects to the browser (auto-launching if needed).
2. Opens a fresh tab and navigates to
   `https://www.google.com/search?udm=50&q=<query>`.
3. Dismisses consent banners and checks sign-in status (signed-out profiles can
   still answer). Reports persistent visible error UI or main-document network
   failures, including Google's plain-text initial-response failure message;
   hidden widgets, earlier failed turns and error phrases in the answer are not failures.
4. Checks for Google's “AI Mode response is ready” announcement and enabled
   feedback buttons under the current answer. Two consecutive checks (125 ms
   apart by default) must agree on the text, footer and announcement. A
   follow-up needs a fresh announcement even when Google reuses the page.
   The tool waits through pending content requests, disabled feedback buttons,
   generation indicators and text still hidden by a fade-in. Layouts without
   these completion signals use the 5–7 second text stability check. Progress
   extends the inactivity timeout, and short completed answers are accepted.
5. Extracts the response (LaTeX images → `$...$`, media stripped,
   "About this response" / "Share public link" boilerplate removed,
   `[object Object]` rendering bugs removed) and converts it to Markdown.
6. Turns inline citation links into `[n]` markers and appends a
   `### Sources` section (parsed from the "View related links" panel when
   available, otherwise from the citation buttons). A cited URL keeps its number
   across sections of the answer, including repeated references. Source URLs are resolved
   from Google `/goto` redirects to their real destinations, so they can be
   passed straight to `fetch_webpage`.
7. Returns the Markdown to the model (truncated to 50 KB / 2000 lines if
   larger, with the full text saved to a temp file).

When Google returns only web results and publisher snippets, the tool closes
that Google conversation and retries the same question verbatim once in a fresh
tab. This applies to initial questions and follow-ups. The new tab starts with
only the question text. Pi flags this change in the result text and sets
`freshConversation: true` in the details, including when the retry is pending.

If the retry also produces only links, the tool returns **Web results only**.
Open a result URL with `fetch_webpage` or `extract_webpage_snippets` to
read the source. For a completed turn, Pi details include `status: "complete"`
and `resultKind: "answer"` or `"links_only"`. In a paired search, `resultKind`
describes the latest turn.

Every Pi `google_ai_search` result includes a **`conversationId`** in its text
and details. Use the latest returned handle. It belongs to the Pi session that
created it.

| Arguments | Operation |
| --- | --- |
| `query` | Start a new Google conversation |
| `query`, `followUp` | Start a new conversation and ask a second question within this call |
| `conversationId`, `followUp` | Continue after a generated answer, or send the follow-up verbatim to a fresh tab after **Web results only** |
| `conversationId` | Resume its pending answer, or retrieve its latest completed answer |
| `conversationId`, `closeConversation: true` | Close that conversation |

After **Web results only**, the handle still lets you retrieve the links or
close the conversation. Include any context a new follow-up needs in its text,
such as the URL of the result you want to ask about.

If the tool cannot submit a follow-up, a `FOLLOWUP_COMPOSER_UNAVAILABLE` error
includes the retained conversation ID. Use that ID alone to read the previous
result, or pass it with `followUp` to try the question again.

To resume a pending result, pass the `conversationId` from that result alone.
Partial text is labeled incomplete. Sending `query` starts a new search.
Missing, expired, closed and foreign handles produce explicit errors.
Concurrent operations on one handle are rejected. Each chat owns its pending
searches, even when another chat submits the same query.

Conversations expire after 30 minutes of inactivity. The engine holds at most 32
conversations, including pending and active calls. Capacity eviction closes only
idle completed conversations; if none can be evicted, a new search fails explicitly.
Eviction also expires the handle. State lives
in the browser engine process, so an engine restart expires its handles. The
standalone CLI is one-shot and closes its conversation before exiting; use the Pi
tool or a long-running engine/API client for later follow-ups. Normal Pi quit or
reload closes that session's local conversations; remote VM conversations remain
subject to the service's retention limit and restart lifetime.

A follow-up within an existing tab selects a visible, explicitly identified conversation
composer and its own submit control. Completion requires a new visible response
turn after the previous turn, not a mutation of the previous answer. Extraction
uses that same turn and excludes hidden descendants. Each response's citations
are resolved within its own turn; unavailable source mappings are not borrowed
from another answer. Cancellation stops the owned browser operation and closes
its tab, including while waiting or extracting sources.

Queries are limited to 8,192 UTF-8 bytes, follow-ups to 4,096, and the full remote
request to 16,384. Unicode stays UTF-8 throughout the relay. The VM's 256 KiB
response limit returns an explicit error for oversized answers, with the handle,
rather than silently cutting the text and claiming completion. Pi's display
truncation is separately labelled and saves the full returned text in a private
random directory, with exclusive files that cannot follow existing symlinks.

When Google explicitly reports that the initial AI response was not generated,
`google_ai_search` retries once in a temporary, signed-out browser context.
This recovers profile/session-specific failures without changing the regular profile. The
temporary context retains its own follow-up conversation and pending-call
resumption, and is disposed when closed, cancelled, expired or its engine exits.
It does not use the regular profile's Google sign-in, personalization or paid
account features. Progress messages and the `browserSession` result detail
identify this recovery. A timeout, captcha, network error or failed follow-up
does not trigger it. Set `AI_MODE_FRESH_SESSION_FALLBACK=0` to disable recovery.

### `fetch_webpage`

The fetcher retrieves public HTTP(S) documents using a credential-free connection.
It validates the protocol and destination on each redirect and connects to the
validated DNS addresses. The request has a 30-second default deadline. The
transfer and decoded body limits are 2 MiB for text and 32 MiB for PDFs.

- **HTML** Extracts metadata from meta tags, JSON-LD, and matching YouTube
  player data before running Mozilla Readability. The result includes available
  fields such as description, publication date, and YouTube view count. Turndown
  converts the main content to Markdown and resolves links against the final URL.
- **PDF** Uses Poppler's `pdfinfo` and `pdftotext` and labels text with its original
  page numbers. Set `pages: {"from": 2, "to": 4}` for a range, or omit `to` for a
  single page. If text exceeds 4 MiB, request a smaller range. Image-only pages
  report that they have no extractable text.
- **JSON, CSV, TSV, and plain text** Returns the decoded response as text,
  preserving values such as large JSON integers and quoted CSV fields.

Use a URL with `archive: "fallback"` to check Wayback after HTTP 404 or 410.
For a known-dead page that serves a placeholder with HTTP 200, use
`archive: "only"`. Optionally supply `archiveDate` in `YYYY-MM-DD` form.
Archived results include the original URL, the URL read, and its capture date.

The model receives the output with an untrusted-content label. When a result
exceeds Pi's text limit, `originalWebOutput` records the path, byte count and
SHA-256 of its complete private Markdown file. `returnedOutputCoverage` marks
the contents delivered to Pi as complete text or a preview.

In Pi, the fetch, render, and snippet tools return a `snapshotId` for eligible
results. Supply that ID to `fetch_webpage` or `extract_webpage_snippets` in place
of `url` to reuse the same content and metadata. Supplying a URL makes a fresh request. Snapshots
are held in memory for up to 30 minutes and are cleared when their Pi session
ends. The extension retains up to 16 pages and 8 MiB of text, evicting the
oldest first. A page above 2 MiB is returned through the usual output path
without a snapshot. The budget includes the retained metadata and provenance.

### `extract_webpage_snippets`

1. Loads the URL the same way as `fetch_webpage`, or reads a supplied Pi snapshot.
2. Finds the first `maxMatches` occurrences in the extracted text and metadata.
   It prefers word boundaries and falls back to substring matching.
3. Returns `±contextChars` around each occurrence and merges overlapping windows.
   The result reports the number of selected occurrences, the number of windows,
   each window's offsets and whether more matches exist.

`contextChars` must be an integer from 0 to 10,000 and `maxMatches` an integer
from 1 to 20. The conservative combined snippet budget must fit 50,000
characters; invalid combinations fail before loading the page. Unicode snippet
edges preserve surrogate pairs. Oversized rendered output is explicitly
truncated for Pi and the full result is saved securely, as for `fetch_webpage`.

### `render_webpage`

Accepts a public HTTP(S) URL and an optional `timeoutMs` (default 45 seconds).
Chrome runs JavaScript and the tool waits for the page text to settle before
extracting its content. Each call uses a disposable Chrome profile, separate
from the AI Mode profile. Its proxy checks the actual connection destinations,
including subresources and redirects. The browser, temporary profile, and
connections are cleaned up on completion, failure, or cancellation. Rendered
HTML is limited to 2 MiB and browser traffic to 64 MiB.

### `web_search`

Returns ranked results for `kind: "web"` (default), `"news"`, or `"images"`.
Web and image searches check query terms against result text and URLs. Bing is
the primary provider for general searches, with DuckDuckGo Lite available for
web searches and Openverse for open-licensed image results when few Bing hits
match. Images include image and thumbnail URLs when available.
Image ranking favors stronger term overlap. A short caption can match the
leading subject of a longer query even when the caption omits context words.
If a search returns no matches, the response names providers that completed
without matching results and reports any provider errors separately.

Supply `site` to restrict results to a domain and its subdomains. The
domain is sent as a search operator for web and news. `since` and `until`
are inclusive `YYYY-MM-DD` bounds on provider-supplied result dates. News
searches with a domain or date filter try Google News RSS with the corresponding
query operators. Google News can supply an article redirect and a separate
publisher homepage. Web date filtering checks dates supplied by the providers.
The tool verifies the requested scope, numbers retained matches consecutively,
and keeps the original index as `providerRank` in the result details.
Searches may return fewer results than the requested `limit`.

`readTop` opens up to three results and selects excerpts around query terms.
Excerpts omit HTML infobox rows and common ancillary sections. Each source has
a 2,200 UTF-16 code unit limit and the excerpts share a 4,800-unit limit in
total. A direct excerpt includes the final URL. Read longer passages with
`fetch_webpage`.

### `scholarly_search`

Title and topic searches query all five providers concurrently by default.
The tool merges duplicate records and reports which providers it searched,
including any provider errors alongside results from successful searches.
A bare DOI goes directly to Crossref for an exact lookup, and native arXiv
field queries such as `ti:LoRA` go directly to arXiv.
For a title and author query, an empty index can retry once using just the title.
Quote the title to mark its boundary, as in `"Fonetyka i fonologia" Dukiewicz Sawicka`.
The output shows the retry query and providers and labels records found only on
retry. Original-query results take priority when the title match is comparable.
Explicit provider selections use the supplied query.

Set an optional `limit` from 1 to 20 for the final results. Records include
authors, publication dates, identifiers, abstracts, and PDF links when
available. Set `provider` to search a single index.

- `crossref` searches bibliographic metadata or looks up a DOI. PDF links in
  the deposited metadata may require a subscription.
- `arxiv` searches preprints and accepts native field syntax such as `ti:LoRA`.
- `semantic_scholar` searches the Academic Graph API. If its public quota is
  unavailable, set `SEMANTIC_SCHOLAR_API_KEY` to use an authenticated quota.
- `pubmed` searches biomedical publications and reads abstracts for matching
  PubMed IDs.
- `open_library` searches a book catalog and reports Internet Archive public
  reading or lending availability when supplied.

Set `UNPAYWALL_EMAIL` to look up the first three DOI results in Unpaywall.
The lookup adds open-access status and any available PDF location reported
by Unpaywall, including alternatives to the preferred location.

### `lookup_web_archive`

Supply up to 50 public URLs and optionally a `date` in `YYYY-MM-DD` form.
Each result reports the closest available capture URL and timestamp, no
available capture, or a lookup error. For timestamped YouTube links, a
missing exact capture triggers a lookup of the canonical watch URL by video ID.

## One-time setup

To use your Google account, log in to the dedicated profile once:

```bash
~/Dev/chatbot/chatbot-login
```

Signed-out profiles can also answer searches. `google_ai_search` works even if
the chatbot itself is not running. Chrome/Chromium is required for
`google_ai_search` and `render_webpage`. Poppler's `pdfinfo` and `pdftotext`
are required for PDF extraction.

## Install for Pi

Use Node with built-in TypeScript stripping. Run `npm ci`, then link the checkout
into Pi's extensions directory:

```sh
mkdir -p "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions"
ln -s "$PWD" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/pi-web-tools"
```

If upgrading from `pi-web-search`, replace the old extension symlink with the new
one so Pi discovers a single copy. Reload Pi after installing to register the
tools above. Run `npm test` to verify it.

## Standalone CLI

Test the engine without Pi:

```bash
node bin/pi-web-tools.ts google_ai_search --query "What is the capital of France?"
node bin/pi-web-tools.ts google_ai_search --query "When is Astra released?" --follow-up "Now dig for leaks and prediction-market data."
node bin/pi-web-tools.ts fetch_webpage --url "https://example.com"
node bin/pi-web-tools.ts extract_webpage_snippets --url "https://example.com" --query "phrase" --context 80
node bin/pi-web-tools.ts fetch_webpage --url https://arxiv.org/pdf/2106.09685 --pages 2-4
node bin/pi-web-tools.ts fetch_webpage --url "https://www.youtube.com/watch?v=1gs3Yv7NUXY" --archive only
node bin/pi-web-tools.ts render_webpage --url https://quotes.toscrape.com/js/
node bin/pi-web-tools.ts web_search --query "progressive web apps" --site web.dev --read-top 2
node bin/pi-web-tools.ts web_search --kind images --query "Lake District reservoir"
node bin/pi-web-tools.ts scholarly_search --query "digital cognitive behavioral therapy"
node bin/pi-web-tools.ts scholarly_search --provider pubmed --query "digital cognitive behavioral therapy"
node bin/pi-web-tools.ts lookup_web_archive --url "https://www.youtube.com/watch?v=1gs3Yv7NUXY"
```

Progress goes to stderr and the result goes to stdout. Existing scripts can
still invoke `bin/ai-mode-search.ts`.

## Configuration

Environment variables (all optional):

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHROME_REMOTE_DEBUGGING_HOST` | `127.0.0.1` | Debug host |
| `CHROME_REMOTE_DEBUGGING_PORT` | `9233` | Debug port |
| `AI_MODE_URL` | `https://www.google.com/search?udm=50` | AI mode base URL |
| `AI_MODE_TIMEOUT_MS` | `180000` | Google AI Mode search inactivity limit |
| `AI_MODE_MAX_WAIT_MS` | `600000` (at least the inactivity limit by default) | Maximum wait per AI response, including an actively growing answer |
| `AI_MODE_FRESH_SESSION_FALLBACK` | on | Retry one confirmed initial Google generation failure in an isolated signed-out context |
| `AI_MODE_SKIP_LOGIN_CHECK` | off | Skip the signed-in check |
| `AI_MODE_INCLUDE_SOURCES` | on | Toggle the Sources section |
| `CHROME_USER_DATA_DIR` | `~/.config/chromium-chatbot` | Profile dir for auto-launch |
| `CHROME_PATH` / `CHROMIUM_BIN` | auto-detected | Browser binary for auto-launch |
| `SEMANTIC_SCHOLAR_API_KEY` | unset | Optional Semantic Scholar Academic Graph API key |
| `UNPAYWALL_EMAIL` | unset | Contact email that enables open-access lookups for DOI results |

## Troubleshooting

- **"Not signed in to Google in the browser profile"** — run
  `~/Dev/chatbot/chatbot-login` once.
- **"Captcha detected"** — Google rate-limited the profile's traffic
  (common after many rapid `google_ai_search` queries). Wait a while, or open the
  profile interactively and clear the challenge.
- **"No Chrome found at 127.0.0.1:9233"** — the port is closed and
  auto-launch was disabled (`--no-launch`).
- **Browser startup failure** — an early exit reports the exit code or signal
  immediately, together with the last 8 KiB of browser stderr. If Chrome stays
  running but the port remains unavailable for 30 seconds, the timeout includes
  the same diagnostics. Startup stderr is retained in the browser profile's
  bounded `chatbot-launch.log`; failure messages include its path.
- **"Search pending"** — completion has not been confirmed within the wait limit.
  The tab is still open. In Pi, supply `conversationId` alone to continue waiting.
  Partial text must not be treated as a completed answer. One-shot CLI calls close
  their tab and cannot resume through another CLI process.

## Validation

Run `npm test` for startup, browser conversation, extraction, ownership, CLI,
secure-output, and integration regression tests. Browser cases require an
installed Chrome/Chromium binary (`CHROME_TEST_BINARY` overrides the default).

- `test/page-loading.test.ts` covers conversation behavior, ownership, and
  browser page loading.
- `test/browser-cli-recovery.test.ts` covers the one-shot CLI, isolated
  session recovery, and bounded tab cleanup.
- `test/browser-pi-loading.test.ts` covers the installed Pi extension, page
  readiness, and AI Mode generation and error handling.

The three files share `test/fixtures/browser-fixture.ts`. Each file starts
and closes its own Chrome process with a temporary profile and local fixture
pages on separate localhost ports. The fixture runs Chrome headless by default.
Set `CHROME_TEST_HEADLESS=0` with a display to show a 720x540 Chrome window.

The Pi loader checks use `PI_TEST_SDK` or the local pinned Pi 0.84.2 SDK.
The Opsec packaging check uses `OPSEC_SEARCH_GUEST` or the local Opsec guest
source. Tests requiring an unavailable browser, SDK or Opsec source report a skip.

`test/requirements.json` maps the repaired behavior to its regression files.
The Opsec relay and service checks live in `~/tasks/opsec/tests/search/`: run
`node --test tests/search/test_service.mjs` and
`uv run python -m unittest discover -s tests/search -p 'test_*.py'` there.
These checks reproduce the audited failures with synthetic inputs, HTTP/socket
fixtures and local browser pages. They do not certify Google's changing DOM.
