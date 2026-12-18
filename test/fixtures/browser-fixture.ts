import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import CDP from 'chrome-remote-interface';
import { disposeAimodeConversations, runAimodeQuery } from '../../web-tools/aimode.ts';

export function createBrowserFixture() {
  const chromePath = process.env.CHROME_TEST_BINARY || '/usr/bin/google-chrome-stable';
  const available = existsSync(chromePath);
  const headless = process.env.CHROME_TEST_HEADLESS !== '0' || (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);
  const counts = new Map<string, number>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let dir: string;
  let chrome: ChildProcess;
  let port: number;
  let origin: string;
  let browserWebSocket: string;
  const later = (ms: number, fn: () => void) => {
    const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
    timers.add(timer);
  };
  const html = (res: ServerResponse, body: string) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><head><title>Browser fixture</title></head><body>${body}</body></html>`);
  };
  const answer = (text: string, busy = false) =>
    `<section data-xid="aim-mars-turn-root" aria-busy="${busy}"><div data-xid="VpUvz">${text}</div></section>`;
  const linksOnlyPage = readFileSync(new URL('./links-only.html', import.meta.url), 'utf8');
  const retainedPanelPage = readFileSync(new URL('./retained-panel.html', import.meta.url), 'utf8');
  const responseFooterPage = readFileSync(new URL('./response-footer.html', import.meta.url), 'utf8');
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://fixture');
    counts.set(url.pathname + url.search, (counts.get(url.pathname + url.search) || 0) + 1);
    if (url.pathname === '/style.css') {
      res.setHeader('content-type', 'text/css');
      return res.end('main {color:rgb(12, 34, 56)}');
    }
    if (url.pathname === '/logo.svg') {
      res.setHeader('content-type', 'image/svg+xml');
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>');
    }
    if (url.pathname === '/googleusercontent.com/app.js') {
      res.setHeader('content-type', 'text/javascript');
      return res.end(`fetch('/article').then(r=>r.text()).then(text=>{
        document.querySelector('main').textContent=text;
        document.body.dataset.style=getComputedStyle(document.querySelector('main')).color;
        document.body.dataset.image=String(document.querySelector('img').naturalWidth > 0);
      });`);
    }
    if (url.pathname === '/article') return later(1800, () => res.end('Rendered article: needleword arrives from a delayed API after scripts, images and styles load. '.repeat(5)));
    if (url.pathname === '/never-image') { res.setHeader('content-type', 'image/png'); res.flushHeaders(); return; }
    if (url.pathname === '/never-frame') { res.setHeader('content-type', 'text/html'); res.write('<!doctype html><main>Loading iframe'); return; }
    if (url.pathname === '/events') { res.setHeader('content-type', 'text/event-stream'); res.write('data: ready\n\n'); return; }
    if (url.pathname === '/page') return html(res, '<link rel="stylesheet" href="/style.css"><img src="/logo.svg"><main>Loading article...</main><script src="/googleusercontent.com/app.js"></script>');
    if (url.pathname === '/snapshot-redirect') { res.writeHead(302, { location: '/docs/v1/page' }); return res.end(); }
    if (url.pathname === '/docs/v1/page') return html(res, '<main><p>A source with needle and needle and needle. <a href="../paper">Read the paper</a>.</p></main>');
    if (url.pathname === '/ticker') return html(res, `<header>Live report</header><div id="clock">00:01:00</div>
      <link rel="stylesheet" href="/style.css"><img src="/logo.svg"><main>Loading article...</main>
      <script>let seconds=60; setInterval(()=>{ document.querySelector('#clock').textContent='00:00:'+String(seconds--).padStart(2,'0'); },60);</script>
      <script src="/googleusercontent.com/app.js"></script>`);
    if (url.pathname === '/numeric-content') return html(res, `<main aria-busy="true"><p id="value">123</p></main><script>
      setTimeout(()=>{ document.querySelector('#value').textContent='456'; document.querySelector('main').setAttribute('aria-busy','false'); },900);
    </script>`);
    if (url.pathname === '/language-stats') return html(res, `<main><h1>Working with a repository</h1><article>Completed README content.</article>
      <span role="progressbar" aria-label="JavaScript: 66.3%" aria-valuenow="66" aria-valuemin="0" aria-valuemax="100" style="display:block;width:100px;height:8px;background:blue"></span></main>`);
    if (url.pathname === '/loading-progress') return html(res, `<main><p id="article">Draft content.</p>
      <span id="label">Loading report</span><div id="progress" role="progressbar" ${url.searchParams.has('indeterminate') ? '' : 'aria-valuenow="25" aria-labelledby="label"'} style="width:100px;height:8px;background:blue"></div></main>
      <script>setTimeout(()=>{ document.querySelector('#article').textContent='Completed report.'; document.querySelector('#progress').remove(); document.querySelector('#label').remove(); },900);</script>`);
    if (url.pathname === '/forever') return html(res, '<main aria-busy="true">Loading article...</main>');
    if (url.pathname === '/followup-event') return res.end('ok');
    if (url.pathname !== '/ai') { res.statusCode = 404; return res.end('Missing fixture'); }
    const query = url.searchParams.get('q');
    if (query?.startsWith('footer-')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(responseFooterPage);
    }
    if (query === 'sections-with-citations') {
      const citation = (key: string) => `<span><a href="/goto?url=${key}" style="display:inline-block;width:1px;height:1px" aria-label="Source ${key}"></a><button aria-label="Source ${key} Related results"></button></span>`;
      return html(res, '<section data-xid="aim-mars-turn-root"><ul><li><a href="/goto?url=B">Reference B</a></li></ul>' +
        `<div data-xid="VpUvz"><p>First claim ${citation('A')}</p></div>` +
        `<div data-xid="VpUvz"><p>Second claim ${citation('B')}</p><p>Same original ${citation('A')}</p></div></section>`);
    }
    const visits = counts.get(url.pathname + url.search)!;
    if (query === 'Find more sources.') return html(res, answer('A fresh synthesis of the sources.' +
      '<ul class="bTFeG"><li><a href="https://fresh.example/">Fresh source</a></li></ul>'));
    if (query === 'links-only-first-pending' && visits === 2) return html(res, answer('Recovered AI answer.'));
    if ((query === 'links-only-first-pending' && visits === 1) || (query === 'links-only-retry-pending' && visits === 2)) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(linksOnlyPage.replace('<section ', '<section aria-busy="true" '));
    }
    if (query?.startsWith('links-only') && visits > 2) return html(res, answer('Unexpected third navigation.'));
    if (query?.startsWith('retained-')) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(retainedPanelPage);
    }
    if (query?.startsWith('links-only') || query?.startsWith('unavailable-') || query === 'input-plate-controls' || query === 'ambiguous-plate' || query === 'disabled-text-plate') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(linksOnlyPage);
    }
    if (query === 'links-list') return html(res, answer('<ul><li><a href="https://one.example/">One</a></li><li><a href="https://two.example/">Two</a></li></ul>'));
    if (query === 'quoted-web-results') return html(res, answer(
      '<p>The archives index changed in 2020. Its legacy heading read:</p>' +
      '<blockquote>Here are top web results for exploring this topic:</blockquote>' +
      '<p>The new index groups documents by year. Both versions are available in the archives.</p>' +
      '<ul><li><a href="https://archive.example/">Archives</a></li></ul>'));
    if (query === 'hidden-tail') return html(res, answer('Visible current answer.') + '<section data-xid="aim-mars-turn-root" hidden><div data-xid="VpUvz">Hidden stale answer.</div></section>');
    if (query === 'wrong-composer' || query === 'changed-old' || query === 'sources') return html(res,
      '<form role="search" action="/search"><textarea aria-label="Search Google"></textarea><button aria-label="Send">New search</button></form>' +
      answer('First complete answer.' + (query === 'sources' ? '<ul class="bTFeG"><li><a href="https://first.example/">First source</a></li></ul>' : '')) +
      '<form id="followup-composer"><textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Follow-up</button></form><script>' +
      `document.querySelector('[role="search"] button').onclick=(e)=>{e.preventDefault();fetch('/wrong-fresh-search');};
      document.querySelector('#followup-composer button').onclick=(e)=>{e.preventDefault();fetch('/correct-followup');
        ${query === 'changed-old' ? "document.querySelector('[data-xid=\"VpUvz\"]').textContent='Mutated old answer, not a new response.';" : ''}
        setTimeout(()=>{const section=document.createElement('section');section.dataset.xid='aim-mars-turn-root';
          section.innerHTML='<div data-xid="VpUvz">Verified second answer.${query === 'sources' ? '<ul class="bTFeG"><li><a href="https://second.example/">Second source</a></li></ul>' : ''}</div>';
          document.body.append(section);},${query === 'changed-old' ? 700 : 10});};</script>`);
    if (query === 'hidden-reused-sources' || query === 'delayed-controlled-sources') return html(res,
      answer('First answer.') + '<ul id="shared-sources" class="bTFeG" hidden><li><a href="https://stale.example/">Stale first source</a></li></ul>' +
      '<form id="followup-composer"><textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Follow-up</button></form><script>' +
      `document.querySelector('#followup-composer button').onclick=(e)=>{e.preventDefault();
        const section=document.createElement('section');section.dataset.xid='aim-mars-turn-root';
        section.innerHTML='<div data-xid="VpUvz">Second answer.</div><button aria-label="View related links" ${query === 'delayed-controlled-sources' ? 'aria-controls="shared-sources"' : ''}>Sources</button>';
        section.querySelector('button').onclick=()=>{document.querySelector('#shared-sources').hidden=false;
          ${query === 'delayed-controlled-sources' ? "setTimeout(()=>{document.querySelector('#shared-sources').innerHTML='<li><a href=\"https://current.example/\">Current second source</a></li>';},600);" : ''}};
        document.body.append(section);};</script>`);
    if (query === 'old-only' || query === 'section-only') return html(res,
      answer('Original complete answer.') + '<form id="followup-composer"><textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Follow-up</button></form><script>' +
      `document.querySelector('#followup-composer button').onclick=(e)=>{e.preventDefault();
        ${query === 'old-only' ? "document.querySelector('[data-xid=\"VpUvz\"]').textContent='Mutated old response.';" : "const section=document.createElement('div');section.dataset.xid='VpUvz';section.textContent='Extra old-answer section.';document.querySelector('[data-xid=\"aim-mars-turn-root\"]').append(section);"}};</script>`);
    if (query === 'short') return html(res, answer('Paris.'));
    if (query === 'short-with-footer') return html(res, answer(`<div>
      <p>The capital city of France is <strong>Paris</strong>.</p>
      <div><div>AI responses may include mistakes. <a href="#learn-more">Learn more</a></div></div>
      <span role="status">Copied to clipboard</span>
      <span role="alert" hidden>Failed to copy to clipboard. Please try again later.</span>
    </div><div></div>`));
    if (query === 'numeric-progress') return html(res, answer('100') + `<script>
      [150,300,450,600,750].forEach((ms,i)=>setTimeout(()=>{ document.querySelector('[data-xid="VpUvz"]').textContent=String(200+i*100); },ms));
    </script>`);
    if (query === 'hidden') return html(res, answer("The phrase 'content wasn't generated' and ERR_CONNECTION_RESET describe errors, but this is an answer." +
      '<span style="display:none">Hidden interface feedback</span><span role="status">Copied to clipboard</span><span role="alert" style="display:none">Failed to copy to clipboard. Please try again later.</span>') +
      '<div role="alert" style="display:none">Something went wrong</div><input name="g-recaptcha-response" type="hidden"><iframe src="about:blank#recaptcha" style="display:none"></iframe>');
    if (query === 'error') return html(res, '<main><div role="alert">Something went wrong and the content wasn\'t generated.</div><button>Try again</button></main>');
    const googleError = '<section data-xid="aim-mars-turn-root"><div id="aim-chrome-initial-inline-async-container"><div><p><i>Something went wrong and an AI response wasn\'t generated.</i></p></div></div></section>';
    if (query === 'google-error') return html(res, googleError);
    if (query === 'session-links-resume') {
      if (visits > 3) return html(res, answer('Unexpected extra navigation.'));
      if (!req.headers.cookie?.includes('broken_ai_session=1')) {
        return html(res, answer('<ul><li><a href="https://recovered.example/">Recovered source</a></li></ul>'));
      }
      if (visits === 1) return html(res, answer('<ul><li><a href="https://first.example/">Original source</a></li></ul>'));
      return html(res, answer('Working on a fresh answer.', true) + '<template>' + googleError + '</template>');
    }
    if (query === 'old-google-error') return html(res, googleError.replace('<p>', '<p role="alert">') + answer('A later turn completed successfully.'));
    if (query === 'quoted-google-error') return html(res, answer("Something went wrong and an AI response wasn't generated."));
    if (query === 'session-recovery' || query === 'session-resume') {
      if (req.headers.cookie?.includes('broken_ai_session=1')) return html(res, googleError);
      if (query === 'session-recovery') return html(res, answer('Recovered without changing the regular profile.'));
      return html(res, answer('Temporary session is generating.', true) + `<script>
        setTimeout(()=>{ document.querySelector('[data-xid="VpUvz"]').textContent='Temporary session completed in its original tab.'; document.querySelector('section').setAttribute('aria-busy','false'); },3600);
      </script>`);
    }
    if (query === 'forbidden') { res.statusCode = 403; return html(res, '<main>Forbidden</main>'); }
    if (query === 'slow-load') return html(res, answer('The answer is ready despite the image still loading.') +
      `<img src="/never-image"><iframe style="display:none" src="${origin.replace('127.0.0.1', 'localhost')}/never-frame"></iframe><script>new EventSource("/events")</script>`);
    if (query === 'progress') return html(res, answer('Answer beginning.', true) + `<button aria-label="Stop generating">Stop</button><script>
      const output=document.querySelector('[data-xid="VpUvz"]');
      [300, 800, 1300, 1800, 2300].forEach((ms,i)=>setTimeout(()=>{ output.textContent+=' Progress '+i+'.'; },ms));
      setTimeout(()=>{ output.textContent+=' FINAL.'; document.querySelector('section').setAttribute('aria-busy','false'); document.querySelector('button').remove(); },2400);
    </script>`);
    if (query === 'resume' || query === 'cancel') return html(res, answer('Partial response.', true) + `<script>
      setTimeout(()=>{ document.querySelector('[data-xid="VpUvz"]').textContent='Completed in the original tab.'; document.querySelector('section').setAttribute('aria-busy','false'); },1800);
    </script>`);
    if (query === 'followup') return html(res, answer('First complete answer.') + `<textarea aria-label="Ask a follow-up"></textarea><button aria-label="Send">Send</button><script>
      document.querySelector('button').onclick=()=>{
        fetch('/followup-event');
        const section=document.createElement('section'); section.dataset.xid='aim-mars-turn-root'; section.setAttribute('aria-busy','true');
        section.innerHTML='<div data-xid="VpUvz">Partial second answer.</div>'; document.body.append(section);
        setTimeout(()=>{ section.firstChild.textContent='Second complete answer.'; section.setAttribute('aria-busy','false'); },1800);
      };
    </script>`);
    return html(res, answer('Completed extension search fixture.'));
  });

  before(async () => {
    if (!available) return;
    dir = await mkdtemp(join(tmpdir(), 'pi-page-loading-test-'));
    const profile = join(dir, 'profile');
    const logFd = openSync(join(dir, 'chrome.log'), 'wx', 0o600);
    chrome = spawn(chromePath, [
      ...(headless ? ['--headless=new'] : ['--window-size=720,540']),
      `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank',
    ], { detached: true, stdio: ['ignore', 'ignore', logFd] });
    closeSync(logFd);
    let startupError: Error | undefined;
    chrome.on('error', error => { startupError = error; });
    const started = Date.now();
    while (Date.now() - started < 15000) {
      if (startupError) throw startupError;
      if (chrome.exitCode !== null) throw new Error(`Chrome exited: ${await readFile(join(dir, 'chrome.log'), 'utf8')}`);
      try {
        port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
        const version = await CDP.Version({ host: '127.0.0.1', port });
        browserWebSocket = version.webSocketDebuggerUrl;
        break;
      } catch { await delay(50); }
    }
    assert(port && browserWebSocket, 'isolated Chrome must become ready');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address === 'object');
    origin = `http://127.0.0.1:${address.port}`;
  }, { timeout: 20000 });

  after(async () => {
    await disposeAimodeConversations();
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    if (browserWebSocket) {
      const client = await CDP({ target: browserWebSocket }).catch(() => null);
      if (client) { await client.Browser.close().catch(() => {}); await client.close().catch(() => {}); }
    }
    if (chrome?.pid) {
      for (let i = 0; i < 40 && chrome.exitCode === null && chrome.signalCode === null; i++) await delay(50);
      if (chrome.exitCode === null && chrome.signalCode === null) process.kill(-chrome.pid, 'SIGTERM');
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const search = (query: string | undefined, extra = {}) => runAimodeQuery({
    query, ownerId: 'browser-fixture-owner', maxConversations: 128, baseUrl: `${origin}/ai`, port, launchIfMissing: false, skipLoginCheck: true, includeSources: false,
    timeoutMs: 4000, maxWaitMs: 5000, stableMs: 120, pollIntervalMs: 40, ...extra,
  });
  const browserTest = (name: string, fn: (t: TestContext) => Promise<void>, timeout = 15000) => test(name, { skip: !available, timeout }, fn);

  async function assertSuperseded(previous: Awaited<ReturnType<typeof search>>) {
    assert(!(await CDP.List({ port })).some((tab: any) => tab.id === previous.tabId), 'the superseded tab must close');
    await assert.rejects(search(undefined, { conversationId: previous.conversationId }), { code: 'CONVERSATION_NOT_FOUND' });
  }

  return {
    chromePath,
    counts,
    browserTest,
    search,
    later,
    assertSuperseded,
    get port() { return port; },
    get origin() { return origin; },
    get browserWebSocket() { return browserWebSocket; },
  };
}
