import { setTimeout as delay } from 'node:timers/promises';

export interface PageSnapshot {
  url: string;
  readyState: string;
  hasBody: boolean;
  text: string;
  answerCount: number;
  /** Stable DOM turn identities, independent of mutable answer text/sections. */
  turnId?: string;
  turnIds?: string[];
  turnCount?: number;
  turnRootId?: string;
  /** Direct children, answer sections and headings present before a submission, including hidden ones. */
  panelIds?: string[];
  answerIds?: string[];
  headingIds?: string[];
  /** Present when Google places the logical turn in a panel inside a shared turn root. */
  responseScopeId?: string;
  responseAnswerIds?: string[];
  /** Google reuses the live region but replaces its text node for each announcement. */
  readyAnnouncementId?: string;
  /** Enabled response actions in the last visible section of the newest turn. */
  readyFooterId?: string;
  busy: boolean;
  busyText: string;
  issue: { kind: string; detail: string; code?: string } | null;
}

export class PageIssueError extends Error {
  snapshot: PageSnapshot;
  constructor(snapshot: PageSnapshot) {
    const issue = snapshot.issue!;
    super(`${issue.kind === 'captcha' ? 'Captcha detected' : 'Page error detected'}: ${issue.detail}`);
    this.name = 'PageIssueError';
    this.snapshot = snapshot;
  }
}

export class PageWaitTimeout extends Error {
  snapshot?: PageSnapshot;
  constructor(message: string, snapshot?: PageSnapshot) {
    super(message);
    this.name = 'PageWaitTimeout';
    this.snapshot = snapshot;
  }
}

type TurnBaseline = Pick<PageSnapshot, 'turnRootId' | 'panelIds' | 'answerIds' | 'headingIds'>;

/** This function is serialized into Chrome; keep it independent of Node helpers. */
function inspectDocument(selectors: string[], previous?: TurnBaseline, followUp?: string): PageSnapshot {
  const visible = (el: Element) => {
    if (!el.getClientRects().length || el.closest('[hidden], [aria-hidden="true"]')) return false;
    for (let node: Element | null = el; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    }
    return true;
  };
  const textOf = (el: Element | null) => ((el as HTMLElement)?.innerText || '').trim();
  const normalize = (text: string) => text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
  let sections: Element[] = [];
  let answers: Element[] = [];
  for (const selector of selectors) {
    sections = Array.from(document.querySelectorAll(selector));
    answers = sections.filter(visible);
    if (answers.length) break;
  }
  const turnRoots = Array.from(document.querySelectorAll('[data-xid="aim-mars-turn-root"]')).filter(visible);
  const state = (globalThis as any).__piAimodeTurnIdentity ||= { nodes: new WeakMap(), next: 0, nonce: [...crypto.getRandomValues(new Uint32Array(4))].join('-') };
  const identity = (node: Node) => {
    let id = state.nodes.get(node);
    if (!id) { id = `${state.nonce}:${++state.next}`; state.nodes.set(node, id); }
    return id;
  };
  const turnIds = turnRoots.map(identity);
  const answer = answers.at(-1) || null;
  const turn = answer?.closest('[data-xid="aim-mars-turn-root"]') ||
    turnRoots.at(-1);
  const turnRootId = turn ? identity(turn) : undefined;
  const inTurn = (el: Element) => el.closest('[data-xid="aim-mars-turn-root"]') === turn;
  const turnSections = sections.filter(inTurn);
  let turnAnswers = answers.filter(inTurn);
  const panels = turn && selectors.length ? Array.from(turn.children) : [];
  const headings = turn && selectors.length ? Array.from(turn.querySelectorAll('[role="heading"]')).filter(inTurn) : [];
  let responseScope: Element | undefined;
  if (followUp && previous && turn && turn === turnRoots.at(-1) && turnRootId === previous.turnRootId &&
      previous.panelIds && previous.answerIds && previous.headingIds) {
    // Google may append a question and answer together inside an existing root.
    // All three elements must be new, and the submitted question must precede
    // the answer in its own panel. A heading inside an answer is just prose.
    const oldPanels = new Set(previous.panelIds);
    const oldSections = new Set(previous.answerIds);
    const oldHeadings = new Set(previous.headingIds);
    const normalized = (text: string) => text.replace(/\s+/g, ' ').trim();
    const question = normalized(followUp);
    const echoes = headings.filter(heading => !oldHeadings.has(identity(heading)) && visible(heading) &&
      normalized(textOf(heading)) === question && !turnSections.some(section => section.contains(heading)));
    const candidates = panels.filter(panel => !oldPanels.has(identity(panel)) && echoes.some(heading => panel.contains(heading)));
    if (candidates.length === 1) {
      const panel = candidates[0];
      const matches = echoes.filter(heading => panel.contains(heading));
      const newAnswers = turnAnswers.filter(section => panel.contains(section));
      const follows = (before: Element, after: Element) => !before.contains(after) &&
        Boolean(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (matches.length === 1 && answer && newAnswers.includes(answer) &&
          newAnswers.every(section => !oldSections.has(identity(section)) && follows(matches[0], section)) &&
          turnAnswers.some(section => oldSections.has(identity(section)) && follows(section, panel))) {
        responseScope = panel;
        turnAnswers = newAnswers;
      }
    }
  }
  const main = document.querySelector('main, [role="main"], article') || document.body;
  const scope = selectors.length ? (responseScope || turn || main) : main;
  const stop = selectors.length && Array.from(document.querySelectorAll('button, [role="button"]')).some(el =>
    /^(stop|stop (generating|generation|response|responding|answer|answering|thinking|searching))\b/i.test(
      el.getAttribute('aria-label') || textOf(el)
    ) && visible(el)
  );
  // Google's page-wide screen reader announcement is separate from the answer
  // and from its clipboard status. Never match these phrases in generated prose.
  const announcements = selectors.length ? Array.from(document.querySelectorAll(
    'body > [id^="goog-lr-"][aria-live="polite"]'
  )).filter(visible) : [];
  const thinking = announcements.some(el => normalize(textOf(el)) === 'ai mode is thinking about your query');
  const ready = announcements.find(el => normalize(textOf(el)) === 'ai mode response is ready')?.firstChild;

  // The footer and even data-complete="true" can arrive before Google
  // finishes rendering. The feedback buttons start disabled. Previous turns
  // keep their enabled buttons, including when a follow-up shares their root.
  const footer = turn === turnRoots.at(-1) ? turnAnswers.at(-1)?.querySelector('[data-xid="Gd7Hsc"]') : null;
  const feedback = footer && visible(footer) ? ['Good response', 'Bad response'].map(label =>
    footer.querySelector(`button[aria-label="${label}"]`)
  ).filter((el): el is Element => !!el && visible(el)) : [];
  const feedbackDisabled = feedback.some(el => el.matches(':disabled') || el.closest('[aria-disabled="true"], [inert]'));
  // innerText includes paragraphs queued for a fade-in. Extraction removes
  // zero-opacity nodes, so wait until that text is visible. Ignore spinners.
  const revealingText = turnAnswers.some(section => section.getAnimations({ subtree: true }).some(({ effect, playState }) =>
    playState === 'running' && effect instanceof KeyframeEffect && effect.target &&
    Number.isFinite(effect.getComputedTiming().endTime) && getComputedStyle(effect.target).opacity === '0' &&
    Number(effect.getKeyframes().at(-1)?.opacity) > 0 && textOf(effect.target)
  ));
  const loadingText = /^(generating|thinking|searching|working|loading|please wait)\b/i;
  const labelOf = (el: Element) => el.getAttribute('aria-label') ||
    (el.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => textOf(document.getElementById(id))).join(' ').trim() ||
    el.getAttribute('aria-valuetext') || textOf(el);
  const busyNodes = scope ? [scope, ...scope.querySelectorAll('[aria-busy="true"], [role="progressbar"], [role="status"]')]
    .filter(visible).filter(el => {
      if (el.getAttribute('aria-busy') === 'true') return true;
      const role = el.getAttribute('role');
      if (role === 'status') return loadingText.test(textOf(el));
      if (role !== 'progressbar') return false;
      // GitHub's language percentages (and other static meters) use progressbar
      // too. On ordinary pages require indeterminate progress or a loading label.
      // Keep AI generation detection strict within the active response turn.
      return selectors.length > 0 || !el.hasAttribute('aria-valuenow') || loadingText.test(labelOf(el));
    }) : [];
  const mainText = textOf(main);
  const placeholder = mainText.length < 160 && /^(loading|please wait|generating|thinking)(\b|[.…])/i.test(mainText);
  const bodyText = normalize(textOf(document.body));
  const onChallengePage = /\/(sorry|captcha|challenge)(\/|$)/i.test(location.pathname);
  const challengeText = /unusual traffic|automated queries|verify (?:that you are |you are )?(?:not a robot|a human)|characters (?:you see|below)/i.test(bodyText);
  const challengeWidget = Array.from(document.querySelectorAll(
    'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="arkoselabs"], form[action*="sorry"]'
  )).some(visible);
  let issue: PageSnapshot['issue'] = null;
  if (challengeText && (onChallengePage || challengeWidget)) {
    issue = { kind: 'captcha', detail: 'Visible verification challenge' };
  } else if (location.protocol === 'chrome-error:' ||
      Array.from(document.querySelectorAll('#main-frame-error .error-code')).some(visible)) {
    issue = { kind: 'connection_error', detail: textOf(document.querySelector('#main-frame-error .error-code')) || 'Chrome network error page' };
  } else if (selectors.length) {
    // Require a visible error UI whose own text describes a failure. Answer
    // prose, echoed queries, hidden alerts and invisible captcha inputs are not errors.
    const latestTurn = Array.from(document.querySelectorAll('[data-xid="aim-mars-turn-root"]')).filter(visible).at(-1);
    const errorNodes = Array.from(document.querySelectorAll(
      '[role="alert"], .error, .error-message, .errorText, [data-test-id*="error"], [data-testid*="error"]'
    )).filter(visible).filter(el => {
      const owner = el.closest('[data-xid="aim-mars-turn-root"]');
      return !owner || (owner === latestTurn && (!responseScope || responseScope.contains(el) || el === latestTurn));
    });
    for (const el of errorNodes) {
      const detail = textOf(el);
      if (detail.length > 600) continue;
      if (/something went wrong|content wasn't generated|ai response wasn't generated|try again later|temporarily unavailable|service unavailable|an error occurred|unable to process your request|request was blocked|access denied|too many requests|rate limit|error (429|403)|out of capacity/i.test(normalize(detail))) {
        issue = { kind: 'error', detail: detail.slice(0, 300) };
        break;
      }
    }
    // Google also renders a failed generation as a plain <p><i> in the
    // initial response container, without an alert role or error class.
    // Match that exact visible state in the newest turn, never answer prose,
    // the echoed query, or an error left behind in an earlier turn.
    const initialResponse = (responseScope || latestTurn)?.querySelector('#aim-chrome-initial-inline-async-container');
    if (initialResponse && visible(initialResponse)) {
      const detail = textOf(initialResponse);
      if (/^something went wrong and (?:an? ai response|the content) wasn't generated\.?$/i.test(normalize(detail))) {
        issue = { kind: 'error', detail, code: 'ai_generation_failed' };
      }
    }
  }
  return {
    url: location.href,
    readyState: document.readyState,
    hasBody: Boolean(document.body),
    text: selectors.length ? turnAnswers.map(textOf).join('\n\n').trim() : textOf(document.body),
    turnId: responseScope ? identity(responseScope) : turnRootId,
    turnIds,
    turnCount: turnRoots.length,
    turnRootId,
    panelIds: panels.map(identity),
    answerIds: turnSections.map(identity),
    headingIds: headings.map(identity),
    responseScopeId: responseScope ? identity(responseScope) : undefined,
    responseAnswerIds: responseScope ? turnAnswers.map(identity) : undefined,
    readyAnnouncementId: ready ? identity(ready) : undefined,
    readyFooterId: footer && feedback.length === 2 && !feedbackDisabled ? identity(footer) : undefined,
    answerCount: answers.length,
    busy: Boolean(stop || busyNodes.length || placeholder || (responseScope && turn?.getAttribute('aria-busy') === 'true') ||
      (!issue && (thinking || feedbackDisabled || revealingText))),
    busyText: busyNodes.map(labelOf).filter(Boolean).join(' ').slice(0, 300) || (placeholder ? mainText : ''),
    issue,
  };
}

type TurnIdentity = TurnBaseline & Pick<PageSnapshot, 'turnId' | 'turnIds' | 'turnCount' | 'responseScopeId'>;

export function isNewResponseTurn(snapshot: TurnIdentity, previous: TurnIdentity): boolean {
  if (snapshot.responseScopeId) {
    return snapshot.responseScopeId === snapshot.turnId && snapshot.turnRootId === previous.turnRootId &&
      Boolean(previous.panelIds && !previous.panelIds.includes(snapshot.responseScopeId));
  }
  const oldIds = previous.turnIds || (previous.turnId ? [previous.turnId] : []);
  const newIds = snapshot.turnIds || [];
  return Boolean(snapshot.turnId && oldIds.length && !oldIds.includes(snapshot.turnId) &&
    (snapshot.turnCount || 0) > (previous.turnCount || oldIds.length) && oldIds.every(id => newIds.includes(id)));
}

/** Bound a CDP command and release both the timer and abort listener on every path. */
export async function bounded<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  // Callers may already have created a CDP promise when cancellation arrives.
  // Observe its eventual rejection even when we return the abort immediately.
  if (signal?.aborted) { void promise.catch(() => {}); signal.throwIfAborted(); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PageWaitTimeout('Browser command did not respond within the wait limit')), Math.max(1, timeoutMs));
      abort = () => reject(signal?.reason || new Error('Cancelled'));
      signal?.addEventListener('abort', abort, { once: true });
    })]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

/** Observes content requests without cancelling or blocking any page resources. */
export class PageMonitor {
  private client: any;
  private requests = new Map<string, { type: string; frameId: string; url: string }>();
  private unsubscribe: Array<() => void> = [];
  private mainFrameId = '';
  private navigationCount = 0;
  private documentIssue: PageSnapshot['issue'] = null;
  lastNetworkChangeAt = Date.now();
  lastDataAt = Date.now();

  constructor(client: any) {
    this.client = client;
    const listen = (event: string, handler: (params: any) => void) => {
      client.on(event, handler);
      this.unsubscribe.push(() => client.removeListener(event, handler));
    };
    listen('Page.frameNavigated', ({ frame }) => {
      if (!frame.parentId) {
        this.mainFrameId = frame.id;
        this.navigationCount++;
      }
    });
    listen('Page.frameDetached', ({ frameId }) => {
      for (const [requestId, request] of this.requests) {
        if (request.frameId === frameId) this.finish(requestId);
      }
    });
    listen('Network.requestWillBeSent', ({ requestId, type, frameId, request, documentURL, redirectResponse }) => {
      // Chrome reuses the request ID across redirects. Reclassify each hop.
      if (redirectResponse) this.finish(requestId);
      // Media, WebSockets, EventSource and beacons must not hold text extraction
      // open indefinitely. Scripts/styles and XHR/fetch can supply the content.
      if (!['Document', 'Script', 'Stylesheet', 'XHR', 'Fetch'].includes(type)) return;
      // We extract the main document. Child frames load normally but cannot
      // gate its completion (ad frames may move to a separate CDP session,
      // leaving their loadingFinished event invisible to this subscription).
      if (frameId && this.mainFrameId && frameId !== this.mainFrameId) return;
      if (type === 'Document' && frameId === this.mainFrameId) this.documentIssue = null;
      // Keep query strings out of progress diagnostics.
      let url = '';
      try { const parsed = new URL(request.url); url = `${parsed.origin}${parsed.pathname}`; } catch { /* non-URL request */ }
      // Bing appends optional related searches below the existing results.
      if ((type === 'XHR' || type === 'Fetch') && url === 'https://www.bing.com/asyncBOPMRS' &&
          /^https:\/\/www\.bing\.com\/search\/?(?:[?#]|$)/.test(documentURL)) return;
      this.requests.set(requestId, { type, frameId, url: url.slice(0, 160) });
      this.lastNetworkChangeAt = Date.now();
    });
    listen('Network.responseReceived', ({ requestId, response }) => {
      const request = this.requests.get(requestId);
      if (request?.type === 'Document' && request.frameId === this.mainFrameId && response.status >= 400) {
        this.documentIssue = { kind: 'http_error', detail: `Main document returned HTTP ${response.status}` };
      }
      // An open SSE subscription is not evidence that page content is unfinished.
      if (response.mimeType === 'text/event-stream') this.finish(requestId);
    });
    listen('Network.dataReceived', ({ requestId }) => {
      if (this.requests.has(requestId)) this.lastDataAt = Date.now();
    });
    listen('Network.loadingFinished', ({ requestId }) => this.finish(requestId));
    listen('Network.loadingFailed', ({ requestId, errorText, canceled }) => {
      const request = this.requests.get(requestId);
      if (!canceled && request?.type === 'Document' && request.frameId === this.mainFrameId) {
        this.documentIssue = { kind: 'connection_error', detail: errorText };
      }
      this.finish(requestId);
    });
  }

  private finish(requestId: string) {
    if (this.requests.delete(requestId)) this.lastNetworkChangeAt = Date.now();
  }

  get pendingRequests() { return this.requests.size; }
  get pendingSummary() { return Array.from(this.requests.values()).slice(0, 3).map(request => `${request.type} ${request.url}`).join('; '); }

  dispose() {
    this.unsubscribe.forEach(fn => fn());
    this.unsubscribe = [];
    this.requests.clear();
  }

  async snapshot(selectors: string[], timeoutMs: number, signal?: AbortSignal,
    previous?: TurnBaseline, expectedFollowUp?: string): Promise<PageSnapshot> {
    const result: any = await bounded(this.client.Runtime.evaluate({
      expression: `(${inspectDocument})(...${JSON.stringify([selectors, previous, expectedFollowUp])})`,
      returnByValue: true,
    }), timeoutMs, signal);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    const snapshot = result.result.value as PageSnapshot;
    if (this.documentIssue) snapshot.issue = this.documentIssue;
    return snapshot;
  }

  async navigate(url: string, timeoutMs: number, pollIntervalMs: number, signal?: AbortSignal) {
    const started = Date.now();
    const before = this.navigationCount;
    const tree: any = await bounded(this.client.Page.getFrameTree(), timeoutMs, signal);
    this.mainFrameId = tree.frameTree.frame.id;
    // Return before navigation destroys the execution context. Do not wait for
    // window.load: a slow image/iframe can delay it after the answer is visible.
    await bounded(this.client.Runtime.evaluate({
      expression: `setTimeout(() => { location.href = ${JSON.stringify(url)}; }, 0); void 0`,
    }), timeoutMs, signal);
    while (Date.now() - started < timeoutMs) {
      signal?.throwIfAborted();
      try {
        const state = await this.snapshot([], Math.min(10000, timeoutMs - (Date.now() - started)), signal);
        if (this.navigationCount > before && state.hasBody && (state.readyState !== 'loading' || state.text)) return;
        if (state.issue) throw new Error(`${state.issue.detail}.`);
      } catch (error) {
        if (!isNavigationRace(error)) throw error;
      }
      await delay(pollIntervalMs, undefined, { signal });
    }
    throw new PageWaitTimeout('Navigation has not produced a readable document within the wait limit');
  }
}

function isNavigationRace(error: unknown) {
  return /execution context was destroyed|cannot find context|inspected target navigated/i.test(String(error));
}

export interface ContentWaitOptions {
  selectors?: string[];
  timeoutMs: number;
  maxWaitMs?: number;
  stableMs: number;
  pollIntervalMs: number;
  minAnswerLength?: number;
  previousAnswer?: TurnIdentity & Pick<PageSnapshot, 'text' | 'answerCount' | 'readyAnnouncementId'>;
  expectedFollowUp?: string;
  signal?: AbortSignal;
  onProgress?: (phase: string, detail?: string) => void;
}

export async function waitForContent(monitor: PageMonitor, options: ContentWaitOptions): Promise<PageSnapshot> {
  const started = Date.now();
  const selectors = options.selectors || [];
  const isAnswer = selectors.length > 0;
  const previous = options.previousAnswer;
  const baseline = previous && { turnRootId: previous.turnRootId, panelIds: previous.panelIds,
    answerIds: previous.answerIds, headingIds: previous.headingIds };
  const hardLimit = options.maxWaitMs ?? options.timeoutMs;
  let lastChangeAt = started;
  let lastProgressAt = started;
  let lastReportAt = started;
  let lastText = '';
  let lastReadinessText = '';
  let lastTurnId: string | undefined;
  let lastCompletion: string | undefined;
  let lastBusyText = '';
  let issueKey = '';
  let issueSince = started;
  let snapshot: PageSnapshot | undefined;
  while (Date.now() - started < hardLimit) {
    options.signal?.throwIfAborted();
    try {
      snapshot = await monitor.snapshot(selectors, Math.min(10000, hardLimit - (Date.now() - started)),
        options.signal, baseline, options.expectedFollowUp);
    } catch (error) {
      if (isNavigationRace(error)) {
        lastCompletion = undefined;
        await delay(options.pollIntervalMs, undefined, { signal: options.signal });
        continue;
      }
      if (error instanceof PageWaitTimeout && snapshot) error.snapshot = snapshot;
      throw error;
    }
    const now = Date.now();
    const isNewAnswer = !previous || isNewResponseTurn(snapshot, previous);
    const text = isNewAnswer ? snapshot.text : '';
    const changed = text !== lastText;
    if (changed) {
      lastText = text;
      lastProgressAt = now;
    }
    // Ordinary pages can keep clocks, counters and prices ticking after their
    // content has loaded. Ignore digit changes only for the stability check;
    // new words/rows still restart the wait, and snapshots/HTML keep real values.
    // AI answers must settle exactly, including answers consisting of numbers.
    const readinessText = isAnswer ? text : text.replace(/\d+/g, '#');
    if (readinessText !== lastReadinessText || (isAnswer && (snapshot.turnId !== lastTurnId || snapshot.busy))) {
      lastReadinessText = readinessText;
      lastTurnId = snapshot.turnId;
      lastChangeAt = now;
      lastCompletion = undefined;
    }
    if (snapshot.busyText !== lastBusyText) {
      lastBusyText = snapshot.busyText;
      lastProgressAt = now;
    }
    // Streaming bytes and answer growth extend the inactivity budget, but the
    // hard limit still bounds pages that continually poll or never finish.
    if (isAnswer) lastProgressAt = Math.max(lastProgressAt, monitor.lastDataAt);
    const issue = snapshot.issue;
    const nextIssueKey = issue ? `${issue.kind}:${issue.detail}` : '';
    if (nextIssueKey !== issueKey || changed || (snapshot.busy && issue?.kind === 'error')) {
      issueKey = nextIssueKey;
      issueSince = now;
    }
    if (issue && now - issueSince >= 2000 && (!snapshot.busy || issue.kind !== 'error')) {
      throw new PageIssueError(snapshot);
    }
    const hasContent = !isAnswer || (isNewAnswer && text.length >= (options.minAnswerLength ?? 1));
    const readable = snapshot.hasBody && snapshot.readyState !== 'loading' && hasContent &&
      !snapshot.busy && !issue && monitor.pendingRequests === 0;
    // Confirm both signals and exactly the same text on consecutive idle polls.
    // A retained page can still be announcing readiness for the previous answer.
    const completion = readable && isAnswer && snapshot.readyFooterId && snapshot.readyAnnouncementId
      ? `${snapshot.readyFooterId}/${snapshot.readyAnnouncementId}` : undefined;
    if (completion) {
      if (completion === lastCompletion && snapshot.readyAnnouncementId !== previous?.readyAnnouncementId) return snapshot;
    } else if (readable && now - lastChangeAt >= options.stableMs &&
        now - monitor.lastNetworkChangeAt >= Math.min(500, options.stableMs)) return snapshot;
    lastCompletion = completion;
    if (now - lastReportAt >= 10000) {
      options.onProgress?.(!isNewAnswer ? 'Waiting for a new Google response turn' :
        isAnswer ? 'Waiting for AI mode to finish' : 'Waiting for page content',
        (!isNewAnswer ? `${snapshot.answerCount} visible answer sections; ` : '') +
        `${text.length} chars; ${monitor.pendingRequests} content requests pending${snapshot.busy ? '; generation/loading indicator visible' : ''}` +
        (monitor.pendingRequests ? `; ${monitor.pendingSummary}` : ''));
      lastReportAt = now;
    }
    if (isAnswer && now - lastProgressAt >= options.timeoutMs) break;
    await delay(options.pollIntervalMs, undefined, { signal: options.signal });
  }
  // Do not misrepresent the previous turn as a partial follow-up.
  if (snapshot && options.previousAnswer && !isNewResponseTurn(snapshot, options.previousAnswer)) {
    snapshot = { ...snapshot, text: '' };
  }
  throw new PageWaitTimeout(
    `${isAnswer ? 'AI mode completion is unconfirmed' : 'Page content did not settle'} after ${Math.round((Date.now() - started) / 1000)}s` +
    ` (${monitor.pendingRequests} content requests pending${snapshot?.busy ? '; generation/loading indicator visible' : ''})`, snapshot
  );
}
