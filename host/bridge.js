// Everything the sandboxed app can ask the host to do. This is the app's whole world:
// storage (OPFS), chrome.* APIs, DevTools Protocol, network, code runner, versions.
import * as fs from './store.js';
import * as cdp from './cdp.js';
import * as vcs from './vcs.js';
import { runInSandbox, activeTabId, callChrome } from './coderunner.js';
import { exportZip, importZip, downloadBytes, exportName } from './data.js';
import * as chatgpt from './chatgpt.js';
import { openRouterSignIn } from './signin.js';

const FS_OPS = new Set(['readBytes', 'writeBytes', 'readText', 'writeText', 'readJSON', 'writeJSON', 'remove', 'list', 'walk', 'exists']);
const VCS_OPS = new Set(['status', 'diff', 'log', 'restore', 'readFileAt', 'refs']);
const aborts = new Map();
// The packaged (immutable) host files the app may read, so the agent can understand the
// half of itself it cannot change.
const HOST_FILES = ['manifest.json', 'background.js', 'panel.html', 'app.html', 'app-boot.js', 'runner.html', 'runner.js', 'webmcp-shim.js',
  'host/boot.js', 'host/bridge.js', 'host/vcs.js', 'host/data.js', 'host/recovery.js', 'host/store.js', 'host/zip.js', 'host/cdp.js', 'host/coderunner.js', 'host/signin.js', 'host/chatgpt.js', 'host/responses.js', 'host/host.css'];

/** sup: { reload(slot, opts), enterRecovery(reason) } supplied by the supervisor. */
export function makeHandlers(sup) {
  return {
    fs: ({ op, args }) => {
      if (!FS_OPS.has(op)) throw new Error(`Unknown fs op ${op}`);
      return fs[op](...(args || []));
    },
    chrome: ({ path, args }) => callChrome(path, args || []),
    cdp: async ({ op, tabId, method, params, expression }) => {
      if (op === 'detachAll') return cdp.detachAll();
      const id = tabId ?? await activeTabId();
      return op === 'evaluate' ? cdp.evaluate(id, expression) : cdp.send(id, method, params || {});
    },
    activeTab: () => activeTabId(),
    run: async ({ code, args, timeoutMs, abortId, port }) => {
      const ac = new AbortController();
      if (abortId) aborts.set(abortId, ac);
      try { return await runInSandbox(code, args, { timeoutMs, signal: ac.signal, control: ac, port }); } finally { aborts.delete(abortId); }
    },
    fetch: async ({ url, opts = {}, abortId }) => {
      const ac = new AbortController();
      if (abortId) aborts.set(abortId, ac);
      try {
        const res = await (url.startsWith('chatgpt:') ? chatgpt.chatgptFetch : fetch)(url, { ...opts, signal: ac.signal });
        const value = { status: res.status, statusText: res.statusText, url: res.url, headers: [...res.headers], body: res.body };
        return { __transfer: res.body ? [res.body] : [], value };
      } catch (e) {
        aborts.delete(abortId);
        throw e;
      }
    },
    // Sign-in opens the provider's page in a tab. An OpenRouter sign-in returns a key for the app to
    // keep; ChatGPT tokens stay in the host and the app only learns which account is connected.
    signIn: async ({ provider, fresh, abortId }) => {
      const ac = new AbortController();
      if (abortId) aborts.set(abortId, ac);
      try { return await (provider === 'chatgpt' ? chatgpt.signIn : openRouterSignIn)({ fresh, signal: ac.signal }); } finally { aborts.delete(abortId); }
    },
    signOut: () => chatgpt.signOut(),
    account: () => chatgpt.account(),
    pauseRun: ({ abortId, paused }) => { aborts.get(abortId)?.pause?.(paused); },
    abort: ({ abortId }) => { aborts.get(abortId)?.abort(); aborts.delete(abortId); },
    download: ({ name, data, type }) => downloadBytes(name, data, type),
    estimate: async () => { const e = await navigator.storage.estimate(); return { usage: e.usage, quota: e.quota }; },
    export: async (opts) => { downloadBytes(exportName(), await exportZip(opts), 'application/zip'); return true; },
    import: ({ bytes }) => importZip(bytes, { includeCode: false }),
    vcs: ({ op, args }) => {
      if (!VCS_OPS.has(op)) throw new Error(`Unknown vcs op ${op}`);
      return vcs[op](...(args || []));
    },
    hostSource: async ({ path }) => {
      if (!path) return { files: HOST_FILES, rpcKinds: Object.keys(makeHandlers(sup)) };
      if (!HOST_FILES.includes(path)) throw new Error(`No host file ${path}. Files: ${HOST_FILES.join(', ')}`);
      return (await fetch(chrome.runtime.getURL(path))).text();
    },
    openTab: ({ hash }) => chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') + (hash || '') }),
    reload: ({ message }, slot) => sup.reload(slot, { message }),
    recovery: () => sup.enterRecovery('Opened from the app.'),
  };
}
