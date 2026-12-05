// Chrome DevTools Protocol, via the host (which owns chrome.debugger).
import { rpc } from './host.js';

export const send = (tabId, method, params = {}) => rpc('cdp', { op: 'send', tabId, method, params });
export const evaluate = (tabId, expression) => rpc('cdp', { op: 'evaluate', tabId, expression });
export const detachAll = () => rpc('cdp', { op: 'detachAll' });

/** Run a self-contained function in the page with JSON-serializable arguments. */
export const evalFn = (tabId, fn, ...args) =>
  evaluate(tabId, `(${fn})(${args.map((a) => JSON.stringify(a ?? null)).join(',')})`);
