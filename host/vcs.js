// A small git-like version store for the app's code, kept in OPFS.
//   app/                 working tree (what gets loaded)
//   vcs/objects/ab/cd…   content-addressed blobs, trees (JSON path → blob id) and commits (JSON)
//   vcs/refs.json        { HEAD, good, upstream, broken: [ids] }
// History is linear and nothing is ever deleted: restoring an old version makes a new commit.
import * as fs from './store.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
export const TREE = 'app';
const REFS = 'vcs/refs.json';
const objPath = (id) => `vcs/objects/${id.slice(0, 2)}/${id.slice(2)}`;

async function sha(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d.subarray(0, 20)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function put(bytes) {
  const id = await sha(bytes);
  if (!await fs.exists(objPath(id))) await fs.writeBytes(objPath(id), bytes);
  return id;
}
export const get = (id) => fs.readBytes(objPath(id));
const putJSON = (obj) => put(enc.encode(JSON.stringify(obj)));
const getJSON = async (id) => { const b = await get(id); return b ? JSON.parse(dec.decode(b)) : null; };

export const refs = () => fs.readJSON(REFS, {});
export async function setRefs(patch) {
  const r = { ...(await refs()), ...patch };
  await fs.writeJSON(REFS, r);
  return r;
}

const sortTree = (t) => Object.fromEntries(Object.keys(t).sort().map((k) => [k, t[k]]));

/** files: [{ path (relative to the tree), data }] → tree object { path: blobId } */
export async function treeFromFiles(files) {
  const tree = {};
  for (const f of files) tree[f.path] = await put(f.data);
  return sortTree(tree);
}

export async function worktree() {
  const files = (await fs.walk(TREE)).map((f) => ({ path: f.path.slice(TREE.length + 1), data: f.data }));
  return treeFromFiles(files);
}

export const getCommit = (id) => getJSON(id);
export async function treeOf(commitId) {
  const c = await getCommit(commitId);
  if (!c) throw new Error(`No commit ${commitId}`);
  return getJSON(c.tree);
}

/** Record a tree as a new commit on HEAD. Returns { id, unchanged }. */
export async function commit({ message, author = 'user', tree, parent, moveHead = true }) {
  const r = await refs();
  tree ||= await worktree();
  const treeId = await putJSON(sortTree(tree));
  const head = parent !== undefined ? parent : r.HEAD || null;
  if (head && moveHead) {
    const hc = await getCommit(head);
    if (hc?.tree === treeId) return { id: head, unchanged: true };
  }
  const id = await putJSON({ parent: head, tree: treeId, message, author, time: Date.now() });
  if (moveHead) await setRefs({ HEAD: id });
  return { id, unchanged: false };
}

export async function log(limit = 30, from = 'HEAD') {
  const r = await refs();
  const out = [];
  let id = await resolve(from).catch(() => null);
  while (id && out.length < limit) {
    const c = await getCommit(id);
    if (!c) break;
    out.push({
      id, short: id.slice(0, 8), message: c.message, author: c.author, time: new Date(c.time).toISOString(),
      marks: ['HEAD', 'good', 'upstream'].filter((k) => r[k] === id),
    });
    id = c.parent;
  }
  return out;
}

/** 'HEAD' | 'good' | 'upstream' | 'factory' | full id | unique prefix of a commit reachable from a ref */
export async function resolve(ref) {
  const r = await refs();
  if (ref === 'factory') ref = 'upstream';
  if (typeof r[ref] === 'string') return r[ref];
  if (!/^[0-9a-f]{6,40}$/.test(ref || '')) throw new Error(`Unknown version "${ref}"`);
  if (ref.length === 40 && await fs.exists(objPath(ref))) return ref;
  const starts = [r.HEAD, r.good, r.upstream, ...(r.broken || [])].filter(Boolean);
  const seen = new Set();
  for (let id of starts) {
    while (id && !seen.has(id)) {
      seen.add(id);
      if (id.startsWith(ref)) return id;
      id = (await getCommit(id))?.parent;
    }
  }
  throw new Error(`Unknown version "${ref}"`);
}

const treeFor = async (ref) => (ref === 'worktree' ? worktree() : treeOf(await resolve(ref)));

export function diffTrees(a, b) {
  const out = [];
  for (const p of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (a[p] === b[p]) continue;
    out.push({ path: p, status: !a[p] ? 'added' : !b[p] ? 'deleted' : 'modified' });
  }
  return out;
}

/** Uncommitted changes in the working tree. */
export async function status() {
  const r = await refs();
  const changes = diffTrees(r.HEAD ? await treeOf(r.HEAD) : {}, await worktree());
  return { head: r.HEAD || null, good: r.good || null, upstream: r.upstream || null, dirty: changes.length > 0, changes };
}

/** Unified text diff between two versions (default: HEAD → working tree). */
export async function diff(from = 'HEAD', to = 'worktree', onlyPath) {
  const [a, b] = [await treeFor(from), await treeFor(to)];
  const text = async (id) => (id ? dec.decode(await get(id)) : '');
  const parts = [];
  for (const ch of diffTrees(a, b)) {
    if (onlyPath && ch.path !== onlyPath) continue;
    parts.push(`--- ${ch.status === 'added' ? '/dev/null' : ch.path}\n+++ ${ch.status === 'deleted' ? '/dev/null' : ch.path}\n${lineDiff(await text(a[ch.path]), await text(b[ch.path]))}`);
  }
  return parts.join('\n') || '(no differences)';
}

/** Make the working tree match a tree object exactly. */
export async function checkoutTree(tree) {
  const current = await fs.walk(TREE);
  for (const f of current) {
    if (!(f.path.slice(TREE.length + 1) in tree)) await fs.remove(f.path);
  }
  for (const [path, id] of Object.entries(tree)) await fs.writeBytes(`${TREE}/${path}`, await get(id));
}

/** Bring back an old version as a new commit (history is kept). */
export async function restore(ref, author = 'user') {
  const id = await resolve(ref);
  const c = await getCommit(id);
  await checkoutTree(await treeOf(id));
  const made = await commit({ message: `Restore ${id.slice(0, 8)} (${c.message})`, author });
  if (id === (await refs()).upstream) await setRefs({ updateAvailable: null });
  return { restored: id, ...made };
}

export async function readFileAt(ref, path) {
  const id = (await treeFor(ref))[path];
  return id ? dec.decode(await get(id)) : null;
}

// ---------- line diff ----------
export function lineDiff(aText, bText, ctx = 3) {
  const a = aText.split('\n');
  const b = bText.split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const ops = []; // [' ' | '-' | '+', line]
  for (let i = 0; i < pre; i++) ops.push([' ', a[i]]);
  const n = am.length;
  const m = bm.length;
  if (n * m > 4e6) {
    for (const l of am) ops.push(['-', l]);
    for (const l of bm) ops.push(['+', l]);
  } else {
    const w = m + 1;
    const t = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) t[i * w + j] = am[i] === bm[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) { ops.push([' ', am[i]]); i++; j++; }
      else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) ops.push(['-', am[i++]]);
      else ops.push(['+', bm[j++]]);
    }
    while (i < n) ops.push(['-', am[i++]]);
    while (j < m) ops.push(['+', bm[j++]]);
  }
  for (let i = a.length - suf; i < a.length; i++) ops.push([' ', a[i]]);

  const out = [];
  let la = 1;
  let lb = 1;
  let k = 0;
  while (k < ops.length) {
    if (ops[k][0] === ' ') { la++; lb++; k++; continue; }
    const start = Math.max(0, k - ctx);
    let end = k;
    let quiet = 0;
    while (end < ops.length && quiet <= ctx * 2) { quiet = ops[end][0] === ' ' ? quiet + 1 : 0; end++; }
    end = Math.min(ops.length, end - Math.max(0, quiet - ctx));
    const back = k - start;
    const lines = ops.slice(start, end);
    out.push(`@@ -${la - back},${lines.filter((o) => o[0] !== '+').length} +${lb - back},${lines.filter((o) => o[0] !== '-').length} @@`);
    for (const [op, line] of lines) out.push(op + line);
    for (let q = k; q < end; q++) { if (ops[q][0] !== '+') la++; if (ops[q][0] !== '-') lb++; }
    k = end;
  }
  return out.join('\n');
}
