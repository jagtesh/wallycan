// Runs inside a sandboxed iframe (manifest "sandbox" page) where eval is permitted but
// chrome.* is not. Every chrome.* call is forwarded to the side panel over postMessage.

const pending = new Map();
let seq = 0;

function rpc(kind, payload) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    parent.postMessage({ wc: 1, type: 'rpc', id, kind, ...payload }, '*');
  });
}

function chromeProxy(path) {
  return new Proxy(function () {}, {
    get(_, key) {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      return chromeProxy([...path, key]);
    },
    apply(_, __, args) {
      return rpc('chrome', { path, args });
    },
  });
}

function fmt(v) {
  if (typeof v === 'string') return v;
  if (v instanceof Error) return v.stack || String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
}

function plain(v) {
  if (v === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}

const AsyncFunction = (async () => {}).constructor;

async function run({ runId, code, args }) {
  const logs = [];
  const log = (level) => (...a) => logs.push((level === 'log' ? '' : `[${level}] `) + a.map(fmt).join(' '));
  const con = { log: log('log'), info: log('log'), debug: log('log'), warn: log('warn'), error: log('error') };
  const api = {
    chrome: chromeProxy([]),
    args: args ?? {},
    console: con,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    xfetch: (url, opts) => rpc('xfetch', { url, opts }),
    cdp: (tabId, method, params) => rpc('cdp', { tabId, method, params }),
    pageEval: (tabId, code) => rpc('pageEval', { tabId, code }),
    activeTab: () => rpc('activeTab', {}),
  };
  try {
    const fn = new AsyncFunction(...Object.keys(api), code);
    const value = await fn(...Object.values(api));
    parent.postMessage({ wc: 1, type: 'run-result', runId, ok: true, value: plain(value), logs }, '*');
  } catch (e) {
    parent.postMessage({ wc: 1, type: 'run-result', runId, ok: false, error: e?.stack || String(e), logs }, '*');
  }
}

addEventListener('message', (ev) => {
  if (ev.source !== parent) return;
  const m = ev.data;
  if (!m || m.wc !== 1) return;
  if (m.type === 'rpc-result') {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.value); else p.reject(new Error(m.error));
  } else if (m.type === 'run') {
    run(m);
  }
});
