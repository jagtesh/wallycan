// Runs model-written code (browser_js, skill code) in a hidden sandboxed iframe (runner.html)
// and services its chrome.* / cdp / fetch calls with the real APIs.
import * as cdp from './cdp.js';

// A timeout, pause or abort must only affect the initiating conversation.
const runs = new Map(); // frame window → run
let runSeq = 0;

export async function activeTabId() {
  const own = location.origin;
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (t && !t.url?.startsWith(own)) return t.id;
  const others = (await chrome.tabs.query({})).filter((x) => !x.url?.startsWith(own));
  others.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  if (!others[0]) throw new Error('No browser tab available; pass a tabId');
  return others[0].id;
}

export async function callChrome(path, args) {
  let parent = null;
  let obj = chrome;
  for (const k of path) { parent = obj; obj = obj?.[k]; }
  if (typeof obj !== 'function') {
    if (obj !== undefined && !args.length) return obj; // e.g. await chrome.runtime.id()
    throw new Error(`chrome.${path.join('.')} is not available (check the API name and the extension's permissions)`);
  }
  return obj.apply(parent, args);
}

async function xfetch(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  return { ok: res.ok, status: res.status, url: res.url, headers: Object.fromEntries(res.headers), text };
}

const handlers = {
  chrome: (m) => callChrome(m.path, m.args || []),
  xfetch: (m) => xfetch(m.url, m.opts),
  cdp: async (m) => cdp.send(m.tabId ?? await activeTabId(), m.method, m.params || {}),
  pageEval: async (m) => cdp.evaluate(m.tabId ?? await activeTabId(), `(async () => {\n${m.code}\n})()`),
  activeTab: async () => chrome.tabs.get(await activeTabId()),
};

addEventListener('message', async (ev) => {
  const r = runs.get(ev.source);
  if (!r) return;
  const m = ev.data;
  if (!m || m.wc !== 1) return;
  if (m.type === 'run-result') {
    if (m.runId !== r.id) return;
    r.resolve(m);
    return;
  }
  if (m.type !== 'rpc') return;
  const reply = (msg) => { try { ev.source.postMessage({ wc: 1, type: 'rpc-result', id: m.id, ...msg }, '*'); } catch {} };
  try {
    while (r.paused) await r.paused;
    if (!runs.has(ev.source)) return;
    // The app owns per-conversation tab access. Keep ordinary non-tab APIs local.
    const payload = m.payload ?? m;
    if (r.port && (['cdp', 'pageEval', 'activeTab'].includes(m.kind) ||
        (m.kind === 'chrome' && ['tabs', 'windows', 'tabGroups', 'debugger', 'scripting', 'sessions', 'sidePanel'].includes(payload.path[0])))) {
      r.pending.set(m.id, reply);
      r.port.postMessage({ id: m.id, kind: m.kind, payload });
      return;
    }
    const h = handlers[m.kind];
    if (!h) throw new Error(`Unknown bridge call ${m.kind}`);
    let value = await h(m.payload ?? m);
    try { structuredClone(value); } catch { value = JSON.parse(JSON.stringify(value ?? null)); }
    reply({ ok: true, value });
  } catch (e) {
    reply({ ok: false, error: e?.message || String(e) });
  }
});

/**
 * Run the body of an async function in the sandbox.
 * Resolves to { ok, value, error, logs }.
 */
export async function runInSandbox(code, args, { timeoutMs = 60000, signal, control, port } = {}) {
  signal?.throwIfAborted();
  const frame = document.createElement('iframe');
  frame.src = chrome.runtime.getURL('runner.html');
  frame.style.display = 'none';
  const id = ++runSeq;
  let timer, wake, started;
  const run = { id, port, pending: new Map() };
  if (port) port.onmessage = ({ data }) => {
    const reply = run.pending.get(data.id);
    run.pending.delete(data.id);
    reply?.({ ok: !data.error, value: data.value, error: data.error });
  };
  const abort = () => run.reject(new Error('Aborted'));
  const arm = () => {
    started = Date.now();
    timer = setTimeout(() => run.reject(new Error('Timed out running sandbox code')), timeoutMs);
  };
  try {
    return await new Promise((resolve, reject) => {
      Object.assign(run, { resolve, reject });
      if (control) control.pause = (paused) => {
        if (paused && !run.paused) {
          clearTimeout(timer);
          timeoutMs -= Date.now() - started;
          run.paused = new Promise((resume) => { wake = resume; });
        } else if (!paused && run.paused) {
          run.paused = null;
          wake();
          arm();
        }
      };
      frame.addEventListener('load', () => {
        frame.contentWindow.postMessage({ wc: 1, type: 'run', runId: id, code, args }, '*');
      }, { once: true });
      document.body.append(frame);
      runs.set(frame.contentWindow, run);
      signal?.addEventListener('abort', abort);
      arm();
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    runs.delete(frame.contentWindow);
    run.paused = null;
    wake?.();
    port?.close();
    frame.remove();
  }
}
