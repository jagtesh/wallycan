// Loader that runs inside the sandboxed app frame (app.html). Part of the immutable host.
// The host sends the app's files (read from OPFS); this turns them into ES modules and
// starts app/js/app.js. Extension pages may not execute code from outside the package, but
// a manifest sandbox page may — which is what makes a self-modifying app possible. The price
// is that this frame has no chrome.* APIs or storage of its own: everything goes through
// HOST.rpc() to the host page.
(() => {
  const pending = new Map();
  let seq = 0;
  let activation = null;
  let onActivate = null;
  const post = (m, transfer) => parent.postMessage({ wc: 2, ...m }, '*', transfer || []);

  const rpc = (kind, payload = {}, transfer) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    // The payload is nested, never spread: a payload key named type/id/kind must not
    // overwrite the envelope (that made rpc('download', {type}) vanish without an error).
    post({ type: 'rpc', id, kind, payload }, transfer);
  });

  // chrome.* as async calls forwarded to the host: await chrome.tabs.query({})
  const chromeProxy = (path) => new Proxy(function () {}, {
    get(_, key) {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      return chromeProxy([...path, key]);
    },
    apply(_, __, args) { return rpc('chrome', { path, args }); },
  });

  // Console output and uncaught errors of this frame, kept so the agent can read them
  // (HOST.logs()). Installed here, before any app code runs, so the app cannot lose it.
  const logs = [];
  const record = (level, parts) => {
    const text = parts.map((v) => {
      if (typeof v === 'string') return v;
      if (v instanceof Error) return v.stack || String(v);
      try { return JSON.stringify(v); } catch { return String(v); }
    }).join(' ');
    logs.push({ t: Date.now(), level, text: text.length > 4000 ? `${text.slice(0, 4000)}…` : text });
    if (logs.length > 400) logs.splice(0, logs.length - 400);
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level].bind(console);
    console[level] = (...a) => { try { record(level, a); } catch {} orig(...a); };
  }

  const fail = (type) => (e) => {
    const error = String(e?.error?.stack || e?.reason?.stack || e?.reason || e?.message || e);
    record('uncaught', [error]);
    post({ type, error });
  };
  addEventListener('error', fail('error'));
  addEventListener('unhandledrejection', fail('error'));

  async function boot({ files, info }) {
    try {
      globalThis.HOST = {
        rpc, info,
        /** [{ t, level, text }] console output and uncaught errors of this instance, oldest first. */
        logs: () => logs.slice(),
        /** Tell the host the app started. Until this is called the host treats the boot as failed. */
        ready: () => post({ type: 'ready' }),
        /** cb({ reload }) once the host has put this instance on screen. */
        onActivate(cb) { onActivate = cb; if (activation) cb(activation); },
      };
      Object.defineProperty(globalThis, 'chrome', { value: chromeProxy([]), configurable: true, writable: true });

      // Styles: app.css first, everything else under css/ after it (user.css last wins).
      const css = Object.keys(files).filter((p) => p.startsWith('css/') && p.endsWith('.css'))
        .sort((a, b) => (a === 'css/app.css' ? -1 : b === 'css/app.css' ? 1 : a.localeCompare(b)));
      for (const p of css) {
        const el = document.createElement('style');
        el.dataset.path = p;
        el.textContent = files[p];
        document.head.append(el);
      }
      document.body.innerHTML = files['index.html'] || '';

      // Modules: rewrite relative imports to app:/// URLs and map those to blobs.
      const imports = {};
      for (const [path, src] of Object.entries(files)) {
        if (!path.endsWith('.js')) continue;
        const code = src.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g,
          (_, pre, q, spec) => `${pre}${q}${new URL(spec, `app:///${path}`).href}${q}`);
        imports[`app:///${path}`] = URL.createObjectURL(new Blob([`${code}\n//# sourceURL=app:///${path}`], { type: 'text/javascript' }));
      }
      const map = document.createElement('script');
      map.type = 'importmap';
      map.textContent = JSON.stringify({ imports });
      document.head.append(map);
      globalThis.__import = (path) => import(`app:///${path}`); // for tests and debugging
      await import('app:///js/app.js');
    } catch (e) {
      post({ type: 'boot-error', error: String(e?.stack || e) });
    }
  }

  addEventListener('message', (ev) => {
    if (ev.source !== parent) return;
    const m = ev.data;
    if (!m || m.wc !== 2) return;
    if (m.type === 'rpc-result') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.value); else p.reject(new Error(m.error));
    } else if (m.type === 'boot') {
      boot(m);
    } else if (m.type === 'activate') {
      activation = m;
      onActivate?.(m);
    }
  });

  post({ type: 'loaded' });
})();
