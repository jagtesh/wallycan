// Injected into pages (MAIN world, document_start) when WebMCP support is enabled.
// Records tools that pages register through navigator.modelContext so the agent can list and
// call them. Where the browser has no native WebMCP, provides a minimal navigator.modelContext.
(() => {
  if (window.__wallycanWebMCP) return;
  const tools = new Map();
  const native = navigator.modelContext;
  Object.defineProperty(window, '__wallycanWebMCP', { value: { tools, native: !!native } });

  const add = (tool, opts) => {
    if (!tool || typeof tool.name !== 'string') return;
    tools.set(tool.name, tool);
    opts?.signal?.addEventListener?.('abort', () => tools.delete(tool.name));
  };
  const hooks = {
    registerTool: (tool, opts) => add(tool, opts),
    unregisterTool: (name) => tools.delete(typeof name === 'string' ? name : name?.name),
    provideContext: (ctx) => { tools.clear(); for (const t of ctx?.tools || []) add(t); },
    clearContext: () => tools.clear(),
  };

  if (native) {
    for (const [name, hook] of Object.entries(hooks)) {
      const orig = native[name];
      if (typeof orig !== 'function') continue;
      try {
        native[name] = function (...args) {
          try { hook(...args); } catch {}
          return orig.apply(this, args);
        };
      } catch {}
    }
  } else {
    try {
      Object.defineProperty(navigator, 'modelContext', { value: hooks, configurable: true });
    } catch {}
  }
})();
