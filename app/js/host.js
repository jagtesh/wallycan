// The app's link to the host page. The app runs in a sandboxed frame with no extension APIs
// or storage of its own; HOST (installed by the loader) forwards calls to the host.
// The message protocol is fixed by the host and cannot be changed from here.
export const rpc = (kind, payload, transfer) => globalThis.HOST.rpc(kind, payload, transfer);
export const info = globalThis.HOST.info;

let abortSeq = 0;
function withAbort(signal, call) {
  if (!signal) return call(undefined);
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  const abortId = `a${++abortSeq}`;
  const onAbort = () => rpc('abort', { abortId }).catch(() => {});
  signal.addEventListener('abort', onAbort, { once: true });
  return call(abortId).finally(() => signal.removeEventListener('abort', onAbort));
}

/** fetch() performed by the host (so it has the extension's host access). Returns a real Response; the body streams. */
export async function hostFetch(url, opts = {}) {
  const { signal, ...rest } = opts;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const abortId = signal ? `a${++abortSeq}` : undefined;
  const onAbort = () => rpc('abort', { abortId }).catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true }); // stays armed: the body may still be streaming
  let r;
  try {
    r = await rpc('fetch', { url, opts: rest, abortId });
  } catch (e) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    throw e;
  }
  const noBody = r.status === 204 || r.status === 205 || r.status === 304;
  return new Response(noBody ? null : r.body, { status: r.status, statusText: r.statusText, headers: r.headers });
}

const sandboxIds = new WeakMap();
export function pauseSandbox(signal, paused) {
  const abortId = sandboxIds.get(signal);
  if (abortId) rpc('pauseRun', { abortId, paused }).catch(() => {});
}

/** Run model-written code in the host's code runner. Resolves to { ok, value, error, logs }. */
export function runInSandbox(code, args, { timeoutMs = 60000, signal, onBrowser } = {}) {
  return withAbort(signal, (abortId) => {
    if (signal) sandboxIds.set(signal, abortId);
    const channel = onBrowser && new MessageChannel();
    if (channel) {
      // Keep parallel script calls in order so they share one working group
      // and cannot overwrite each other's approval prompts.
      let pending = Promise.resolve();
      const handle = async ({ id, kind, payload }) => {
        if (sandboxIds.get(signal) !== abortId) return;
        try {
          signal.throwIfAborted();
          const value = await onBrowser(kind, payload);
          channel.port1.postMessage({ id, value });
        } catch (e) { channel.port1.postMessage({ id, error: e.message }); }
      };
      channel.port1.onmessage = ({ data }) => { pending = pending.then(() => handle(data)); };
    }
    const port = channel?.port2;
    return rpc('run', { code, args, timeoutMs, abortId, port }, port ? [port] : []).finally(() => {
      channel?.port1.close();
      sandboxIds.delete(signal);
    });
  });
}

export const activeTabId = () => rpc('activeTab');

export async function download(name, data, type = 'application/octet-stream') {
  if (data instanceof Blob) data = new Uint8Array(await data.arrayBuffer());
  return rpc('download', { name, data, type });
}
