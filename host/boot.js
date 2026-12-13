// Bootstrap + supervisor. This is the thin, immutable first stage:
//   1. On first run, unpack the packaged app (app/) into OPFS and record it as the first version.
//   2. Load the app from OPFS into a sandboxed frame and wait for it to report ready.
//   3. If it does not start, fall back to the last version that did; if that fails too,
//      open recovery mode. Nothing is discarded on the way: broken trees are kept as commits.
//   4. When the app asks to reload itself, start the new code in a second, hidden frame and
//      only swap it in once it is healthy. The running instance (and its agent loop) is left
//      untouched if the new code fails.
import * as fs from './store.js';
import * as vcs from './vcs.js';
import { makeHandlers } from './bridge.js';
import { showRecovery } from './recovery.js';

const BOOT_TIMEOUT_MS = 10000;
const dec = new TextDecoder();
const $ = (id) => document.getElementById(id);
const slots = new Set();
let active = null;

// ---------- stage 1: install / update the factory code ----------
async function factoryFiles() {
  const list = await (await fetch(chrome.runtime.getURL('app/files.json'))).json();
  return Promise.all(list.map(async (path) => ({
    path, data: new Uint8Array(await (await fetch(chrome.runtime.getURL(`app/${path}`))).arrayBuffer()),
  })));
}

export async function ensureInstalled({ supersedes } = {}) {
  const version = chrome.runtime.getManifest().version;
  const tree = await vcs.treeFromFiles((await factoryFiles()).filter((f) => f.path !== 'files.json'));
  const r = await vcs.refs();
  if (!r.HEAD) {
    await vcs.checkoutTree(tree);
    const { id } = await vcs.commit({ message: `Factory code v${version}`, author: 'upstream', tree });
    await vcs.setRefs({ upstream: id, good: id });
    return { installed: true };
  }
  const upstreamTree = r.upstream ? await vcs.treeOf(r.upstream) : {};
  const samePackage = !vcs.diffTrees(upstreamTree, tree).length;
  if (samePackage && !r.updateAvailable) return {};
  // The packaged code changed (extension update).
  const st = await vcs.status();
  // A factory restore creates a new commit even though its files match exactly.
  const pristine = !st.dirty && (r.HEAD === r.upstream ||
    (r.upstream && !vcs.diffTrees(await vcs.treeOf(r.HEAD), upstreamTree).length));
  if (samePackage) {
    if (pristine) await vcs.setRefs({ updateAvailable: null });
    return {};
  }
  if (pristine) {
    await vcs.checkoutTree(tree);
    const { id } = await vcs.commit({ message: `Factory code v${version}`, author: 'upstream', tree });
    // Keep the last working release until start() verifies the new one.
    await vcs.setRefs({ upstream: id, updateAvailable: null });
    return { updated: true };
  }
  // The installed code is a local version this factory code was built from (listed in
  // host/supersedes.json), so nothing local would be lost: move straight to it. `good`
  // stays where it was, so a failed start still falls back to the previous code.
  supersedes ||= await fetch(chrome.runtime.getURL('host/supersedes.json')).then((x) => x.json()).catch(() => []);
  if (!st.dirty && supersedes.includes(r.HEAD)) {
    await vcs.checkoutTree(tree);
    const { id } = await vcs.commit({ message: `Factory code v${version} (includes local version ${r.HEAD.slice(0, 8)})`, author: 'upstream', tree });
    await vcs.setRefs({ upstream: id, updateAvailable: null });
    return { updated: true };
  }
  // The app has local changes: keep them, and record the new factory code beside them.
  const { id } = await vcs.commit({ message: `Factory code v${version}`, author: 'upstream', tree, parent: r.upstream || null, moveHead: false });
  await vcs.setRefs({ upstream: id, updateAvailable: id });
  return { updateAvailable: id };
}

// ---------- stage 2: run the app ----------
async function readApp() {
  const files = {};
  for (const f of await fs.walk(vcs.TREE)) files[f.path.slice(vcs.TREE.length + 1)] = dec.decode(f.data);
  return files;
}

/** Start the working tree in a new hidden frame. Resolves to the slot once the app is ready. */
async function launch() {
  const files = await readApp();
  if (!files['js/app.js']) throw new Error('app/js/app.js is missing');
  const r = await vcs.refs();
  const frame = document.createElement('iframe');
  frame.className = 'slot';
  frame.hidden = true;
  frame.src = chrome.runtime.getURL('app.html');
  const slot = { frame, errors: [], state: 'loading', update: r.updateAvailable };
  slots.add(slot);
  const ready = new Promise((resolve, reject) => {
    slot.resolve = resolve;
    slot.reject = reject;
    setTimeout(() => reject(new Error(`The app did not report ready within ${BOOT_TIMEOUT_MS / 1000} s.${slot.errors.length ? `\n${slot.errors.join('\n')}` : ''}`)), BOOT_TIMEOUT_MS);
  });
  slot.boot = () => frame.contentWindow.postMessage({
    wc: 2, type: 'boot', files,
    info: { version: chrome.runtime.getManifest().version, extensionId: chrome.runtime.id, head: r.HEAD, upstream: r.upstream, updateAvailable: r.updateAvailable || null },
  }, '*');
  $('stage').append(frame);
  try {
    await ready;
    slot.state = 'ready';
    return slot;
  } catch (e) {
    destroy(slot);
    throw e;
  }
}

function destroy(slot) {
  slots.delete(slot);
  slot.frame.remove();
}

function activate(slot, extra = {}) {
  const old = active;
  active = slot;
  slot.frame.hidden = false;
  $('splash').hidden = true;
  $('recovery').hidden = true;
  $('update').hidden = !slot.update;
  $('update').open = false;
  $('update-version').textContent = 'v' + chrome.runtime.getManifest().version;
  if (old && old !== slot) destroy(old);
  slot.frame.contentWindow.postMessage({ wc: 2, type: 'activate', ...extra }, '*');
  slot.frame.focus();
}

const supervisor = {
  /** Blue/green reload requested by the running app. Only answers on failure: on success the caller is replaced. */
  async reload(fromSlot, { message }) {
    let next;
    try {
      next = await launch();
    } catch (e) {
      return { ok: false, error: e.message };
    }
    const made = await vcs.commit({ message: message || 'Self-modification', author: 'agent' });
    await vcs.setRefs({ good: made.id });
    activate(next, { reload: { ok: true, commit: made.id, unchanged: made.unchanged } });
    return new Promise(() => {}); // the old instance is gone
  },
  enterRecovery(reason, error) {
    for (const s of [...slots]) destroy(s);
    active = null;
    $('update').hidden = true;
    $('splash').hidden = true;
    $('recovery').hidden = false;
    showRecovery($('recovery'), { reason, error, tryBoot, start });
  },
};

// Lives in the packaged host so even an older customized app can offer the update.
$('keep-local').onclick = () => { $('update').hidden = true; };
$('use-update').onclick = async () => {
  const target = active?.update;
  if (!target) return;
  $('use-update').disabled = true;
  try {
    const r = await vcs.refs();
    if (r.upstream !== target || r.updateAvailable !== target) return location.reload();
    for (const slot of [...slots]) destroy(slot);
    active = null;
    $('update').hidden = true;
    $('splash').hidden = false;
    if ((await vcs.status()).dirty) await vcs.commit({ message: 'Saved before update', author: 'user' });
    await vcs.restore(target, 'user');
    await start();
  } catch (e) {
    supervisor.enterRecovery('Could not apply the update.', e.message);
  } finally {
    $('use-update').disabled = false;
  }
};

const handlers = makeHandlers(supervisor);

addEventListener('message', async (ev) => {
  const slot = [...slots].find((s) => s.frame.contentWindow === ev.source);
  if (!slot) return;
  const m = ev.data;
  if (!m || m.wc !== 2) return;
  if (m.type === 'loaded') return slot.boot();
  if (m.type === 'ready') return slot.resolve();
  if (m.type === 'boot-error') return slot.reject(new Error(m.error));
  if (m.type === 'error') { slot.errors.push(m.error); if (slot.errors.length > 20) slot.errors.shift(); console.warn('WallyCan app error:', m.error); return; }
  if (m.type !== 'rpc') return;
  const reply = (msg, transfer) => { try { ev.source.postMessage({ wc: 2, type: 'rpc-result', id: m.id, ...msg }, '*', transfer || []); } catch {} };
  try {
    const h = handlers[m.kind];
    if (!h) throw new Error(`Unknown host call ${m.kind}`);
    let value = await h(m.payload ?? m, slot);
    let transfer = [];
    if (value && value.__transfer) { transfer = value.__transfer; value = value.value; }
    else { try { structuredClone(value); } catch { value = JSON.parse(JSON.stringify(value ?? null)); } }
    reply({ ok: true, value }, transfer);
  } catch (e) {
    reply({ ok: false, error: e?.message || String(e) });
  }
});

/** Try the working tree without putting it on screen. Used by recovery mode. */
async function tryBoot() {
  try {
    destroy(await launch());
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Cold start with fallback to the last good version, then recovery. */
async function start() {
  $('recovery').hidden = true;
  $('splash').hidden = false;
  let firstError;
  try {
    const slot = await launch();
    const st = await vcs.status();
    if (!st.dirty && st.head) await vcs.setRefs({ good: st.head });
    return activate(slot);
  } catch (e) {
    firstError = e;
    console.error('WallyCan: app failed to start', e);
  }
  // Keep the tree that failed (nothing is lost), then go back to the last version that worked.
  try {
    const r = await vcs.refs();
    const st = await vcs.status();
    if (r.good && (st.dirty || r.HEAD !== r.good)) {
      const broken = await vcs.commit({ message: `Did not start: ${firstError.message.split('\n')[0].slice(0, 120)}`, author: 'supervisor' });
      await vcs.setRefs({ broken: [...(r.broken || []), broken.id].slice(-20) });
      await vcs.restore(r.good, 'supervisor');
      const slot = await launch();
      return activate(slot, { rolledBack: { error: firstError.message, broken: broken.id } });
    }
  } catch (e) {
    console.error('WallyCan: rollback failed', e);
  }
  supervisor.enterRecovery('The app could not start, and the last working version could not be loaded either.', firstError.message);
}

addEventListener('hashchange', () => { if (location.hash === '#recovery') supervisor.enterRecovery('Opened on request.'); });

(async () => {
  try {
    await ensureInstalled();
  } catch (e) {
    return supervisor.enterRecovery('Could not unpack the app code.', e.message);
  }
  if (location.hash === '#recovery') return supervisor.enterRecovery('Opened on request.');
  await start();
})();
