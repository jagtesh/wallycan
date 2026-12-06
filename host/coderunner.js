// Runs model-written code (browser_js, skill code) in a hidden sandboxed iframe (runner.html)
// and services its chrome.* / cdp / fetch calls with the real APIs.
import * as cdp from './cdp.js';

let frame = null;
let ready = null;
const runs = new Map();
let runSeq = 0;

function ensureFrame() {
  if (ready) return ready;
  frame = document.createElement('iframe');
  frame.src = chrome.runtime.getURL('runner.html');
  frame.style.display = 'none';
  ready = new Promise((resolve) => frame.addEventListener('load', () => resolve(frame), { once: true }));
  document.body.append(frame);
  return ready;
}

function resetFrame(reason) {
  frame?.remove();
  frame = null;
  ready = null;
  for (const r of runs.values()) r.reject(new Error(reason));
  runs.clear();
}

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
  if (!frame || ev.source !== frame.contentWindow) return;
  const m = ev.data;
  if (!m || m.wc !== 1) return;
  if (m.type === 'run-result') {
    const r = runs.get(m.runId);
    if (!r) return;
    runs.delete(m.runId);
    r.resolve(m);
    return;
  }
  if (m.type !== 'rpc') return;
  const reply = (msg) => { try { ev.source.postMessage({ wc: 1, type: 'rpc-result', id: m.id, ...msg }, '*'); } catch {} };
  try {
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
export async function runInSandbox(code, args, { timeoutMs = 60000, signal } = {}) {
  const f = await ensureFrame();
  const runId = ++runSeq;
  return new Promise((resolve, reject) => {
    const done = (fn) => (v) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(v); };
    const onAbort = () => resetFrame('Aborted');
    const timer = setTimeout(() => resetFrame(`Timed out after ${timeoutMs} ms`), timeoutMs);
    signal?.addEventListener('abort', onAbort);
    runs.set(runId, { resolve: done(resolve), reject: done(reject) });
    f.contentWindow.postMessage({ wc: 1, type: 'run', runId, code, args }, '*');
  });
}
