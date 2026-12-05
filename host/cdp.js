// Chrome DevTools Protocol access through chrome.debugger, attached lazily per tab.

const attached = new Set();
chrome.debugger.onDetach.addListener((src) => { if (src.tabId != null) attached.delete(src.tabId); });

export async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    // "Another debugger is already attached" is also what we get for our own stale attachment.
    if (!/already attached/i.test(e.message)) throw new Error(`Cannot attach to tab ${tabId}: ${e.message}`);
  }
  attached.add(tabId);
}

export async function send(tabId, method, params = {}) {
  await attach(tabId);
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    if (!/not attached|detached/i.test(e.message)) throw e;
    attached.delete(tabId);
    await attach(tabId);
    return chrome.debugger.sendCommand({ tabId }, method, params);
  }
}

export async function detachAll() {
  for (const tabId of [...attached]) {
    try { await chrome.debugger.detach({ tabId }); } catch {}
  }
  attached.clear();
}

/** Evaluate an expression in the page's main world. Bypasses page CSP; promises are awaited. */
export async function evaluate(tabId, expression) {
  const r = await send(tabId, 'Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, userGesture: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(d.exception?.description || d.exception?.value || d.text || 'Page script threw');
  }
  return r.result?.value;
}

/** Run a self-contained function in the page with JSON-serializable arguments. */
export const evalFn = (tabId, fn, ...args) =>
  evaluate(tabId, `(${fn})(${args.map((a) => JSON.stringify(a ?? null)).join(',')})`);
