// Readable source for the shipped observe-browser.mjs. Edit this file, then run
// `npm run build:browser` in packages/sdk. The shipped file is generated, minified
// and checked against a fresh build and its byte budget by tests/observe-hints.test.mjs.
// Deliberately standalone: the output works as a native browser module or a bundle input.
export function startObserve({ permitted, actions = [], views = [], view, automationHints, hintVersion, signal }) {
  const stats = { dropped: 0, delivered: 0 }, queue = [], attempts = new Map(), listeners = new AbortController();
  const webdriver = automationHints === true;
  // Other hints need a fresh opt-in for a compatible receiver and a signal that can stop them.
  const hints = webdriver && hintVersion === 1 && signal instanceof AbortSignal;
  // Pointer state lives in memory only: a move count and the elements under the pointer, never stored coordinates.
  let page, timer, lastView, mutations, stopped = false, moves = 0, at, from, keyed, filled, shown;
  const now = () => globalThis.performance?.now?.();
  const mapped = node => node?.closest?.('[data-av-action]');
  function allowed() {
    if (stopped) return false;
    try {
      const permission = !signal?.aborted && !navigator.globalPrivacyControl && permitted?.();
      if (permission === true && globalThis.crypto?.randomUUID) return true;
      if (permission?.then) Promise.resolve(permission).catch(() => {});
    } catch { /* A failed permission check withdraws this instance too. */ }
    stop();
    return false;
  }
  function emit(kind, action, extra = {}) {
    if (!allowed()) return;
    if (queue.length >= 64) { stats.dropped++; return; }
    queue.push({ v: 1, id: crypto.randomUUID(), page, at: Date.now(), action, kind, ...extra });
    if (queue.length >= 16) void flush();
  }
  async function flush() {
    if (!allowed() || !queue.length) return;
    const batch = queue.splice(0, 16);
    try {
      const response = await fetch(new URL('/_observe/events', location.origin), {
        method: 'POST', body: JSON.stringify(batch), keepalive: true, mode: 'same-origin',
        redirect: 'error', referrerPolicy: 'no-referrer', headers: { 'Content-Type': 'application/json' }
      });
      if (!response.ok) throw new Error();
      stats.delivered += batch.length;
    } catch { stats.dropped += batch.length; }
  }
  // Only clear contradictions between local claims. Missing, reduced, custom or desktop-mode claims abstain.
  function mismatch() {
    try {
      const ua = navigator.userAgent, { brands, platform } = navigator.userAgentData, major = /Chrom(e|ium)\/(\d+)\./.exec(ua)?.[2];
      const version = parseInt(brands.find(b => b.brand === 'Chromium').version, 10);
      // Word boundaries keep product tokens such as "Machine/1.0" from reading as "Mac".
      const [claimed, sent] = [platform, ua].map(s =>
        ['Windows', 'Mac|Macintosh|macOS', 'CrOS|Chrome ?OS', 'Android', 'Linux|X11'].findIndex(os => RegExp(`\\b(${os})\\b`).test(s)));
      // A Linux string with an Android or Chrome OS platform is a desktop-site mode, not a contradiction.
      return Math.min(claimed, sent) >= 0 && claimed !== sent && !(sent === 4 && claimed > 1) ||
        (major ? version >= 0 && version !== +major : /Firefox\/|Version\/[\d.]+ .*Safari\//.test(ua));
    } catch { return false; }
  }
  // Each mapped element has its own clock, so a replacement never inherits one.
  // Only the inserted node itself is checked: a control nested in an inserted container abstains.
  function reveal(node) {
    if (actions.includes(node.dataset?.avAction) && !shown.has(node)) shown.set(node, now());
  }
  function mark(extra, event, node) {
    const ms = now() - shown.get(node);
    if (ms >= 0) extra.latency = ms < 250 ? 'lt250ms' : ms < 1000 ? '250ms_1s' : ms < 3000 ? '1s_3s' : ms <= 10000 ? '3s_10s' : 'gt10s';
    if (event.isTrusted === false) extra.untrusted = true;
  }
  function navigate() {
    if (!allowed()) return;
    try {
      // Every route change, even to the same view name, restarts fill and timing state.
      // Pointer state is physical and survives: the pointer has not moved because content changed.
      if (hints) {
        keyed = undefined;
        filled = new WeakSet();
        shown = new WeakMap();
        document.querySelectorAll('[data-av-action]').forEach(reveal);
      }
      const action = view?.(), extra = {};
      if (webdriver && navigator.webdriver === true) extra.webdriver = true;
      if (hints && mismatch()) extra.uaDataMismatch = true;
      if (views.includes(action) && action !== lastView) emit('view', action, extra);
      lastView = action;
    } catch { stats.dropped++; }
  }
  function activate(action, extra) {
    if (!allowed() || !actions.includes(action)) return;
    const attempt = crypto.randomUUID();
    attempts.set(action, attempt);
    emit('activate', action, { attempt, ...extra });
    return attempt;
  }
  function result(action, kind, { code, quantity, attempt = attempts.get(action) } = {}) {
    if (!allowed() || !actions.includes(action) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(attempt) ||
      !['validation', 'ui_failure', 'ui_success'].includes(kind)) return;
    const extra = { attempt };
    if (kind === 'ui_success' && Number.isInteger(quantity) && quantity >= 0 && quantity <= 9999) extra.quantity = quantity;
    if (kind !== 'ui_success' && ['required', 'format', 'range', 'network', 'unavailable', 'invalid'].includes(code)) extra.code = code;
    emit(kind, action, extra);
  }
  function stop() {
    stopped = true;
    clearInterval(timer);
    queue.length = 0;
    attempts.clear();
    listeners.abort();
    mutations?.disconnect();
    at = from = keyed = undefined;
  }
  const api = {
    begin: action => activate(action), result, navigate, flush, stop, stats,
    attempt: action => allowed() ? attempts.get(action) : undefined
  };
  if (!allowed()) return api;
  page = crypto.randomUUID();
  signal?.addEventListener('abort', stop, { signal: listeners.signal });
  // Each listener checks permission, privacy and the signal before touching state.
  const on = (type, listener, target = document) =>
    target.addEventListener(type, event => { if (allowed()) listener(event); }, { capture: true, signal: listeners.signal });
  const pending = action => attempts.get(action) ?? attempts.set(action, crypto.randomUUID()).get(action);
  on('click', event => {
    const node = mapped(event.target), extra = {};
    if (hints) {
      // mouseTeleport: a trusted mouse click whose pointer reached this control in one pointermove since the
      // previous click, from outside it. Zero moves means a stationary pointer (repeat click, layout shift,
      // content appearing under it) and abstains, as do keyboard (detail 0), touch, pen and unspecified pointers.
      if (event.isTrusted && event.pointerType === 'mouse' && event.detail >= 1 && moves === 1 && node && mapped(at) === node &&
        mapped(from) !== node) extra.mouseTeleport = true;
      // Every click, mapped or not, is the new starting point for the pointer.
      moves = 0;
      at = event.target;
      from = undefined;
    }
    if (!node || node.tagName === 'FORM' || node.disabled) return;
    const action = node.dataset.avAction;
    if (hints && actions.includes(action)) mark(extra, event, node);
    activate(action, extra);
  });
  // Native controls synthesize click on keyboard activation. Invalid fires per field.
  const invalid = new WeakSet();
  on('invalid', event => {
    const form = event.target.form, action = form?.dataset.avAction;
    if (!actions.includes(action) || invalid.has(form)) return;
    invalid.add(form);
    // A browser may run microtasks between invalid events for different fields.
    setTimeout(() => invalid.delete(form), 0);
    result(action, 'validation', { attempt: pending(action), code: event.target.validity?.valueMissing ? 'required' : 'format' });
  });
  on('submit', event => {
    const form = event.target, action = form.dataset.avAction;
    if (!actions.includes(action)) return;
    const extra = { attempt: pending(action) };
    if (hints) {
      if (filled.delete(form)) extra.programmaticFill = true;
      mark(extra, event, form);
    }
    emit('submit', action, extra);
  });
  if (hints) {
    on('pointermove', event => {
      // Where the pointer started, in the current layout: content that shifted or scrolled under a resting
      // pointer is not an arrival from elsewhere. The position is read here and never kept. Without a
      // reported movement (a first move, or no support) the last known element stands in.
      const { clientX: x, clientY: y, movementX: dx, movementY: dy } = event;
      if (!moves) from = dx || dy ? document.elementFromPoint?.(x - dx, y - dy) : at;
      // A busy page coalesces a path into fewer events; counting the samples keeps it a path.
      moves += event.getCoalescedEvents?.().length || 1;
      at = event.target;
    });
    on('keydown', event => { keyed = event.target; });
    on('keyup', () => { keyed = undefined; });
    // Browsers support :autofill, :-webkit-autofill, both or neither. An unsupported selector throws.
    const autofilled = node => [':autofill', ':-webkit-autofill'].some(s => { try { return node.matches(s); } catch { return false; } });
    // Typed text follows a keydown on the same field. Paste, drop, replacement, composition and autofill abstain.
    on('input', ({ target, inputType, isComposing }) => {
      const typed = keyed === target, form = target.form;
      keyed = undefined;
      if (!typed && !isComposing && /^(insertText|delete(Content|Word)(Backward|Forward))$/.test(inputType) &&
        actions.includes(form?.dataset.avAction) && !autofilled(target)) filled.add(form);
    });
    try {
      mutations = new MutationObserver(records => {
        let budget = 256;
        if (allowed()) for (const { addedNodes } of records) for (const node of addedNodes) {
          if (--budget < 0) return;
          reveal(node);
        }
      });
      mutations.observe(document.documentElement, { childList: true, subtree: true });
    } catch { /* Controls revealed later then stay unmeasured. */ }
  }
  on('popstate', navigate, window);
  on('hashchange', navigate, window);
  on('visibilitychange', () => { if (document.hidden) void flush(); });
  on('pagehide', () => void flush(), window);
  timer = setInterval(flush, 3000);
  // Latency counts from this observed start, never from time before permission.
  navigate();
  return api;
}
