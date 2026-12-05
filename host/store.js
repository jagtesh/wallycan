// Thin file API over the Origin Private File System (OPFS). All user data lives here.

const enc = new TextEncoder();
const dec = new TextDecoder();
let rootP;
const root = () => (rootP ??= navigator.storage.getDirectory());
const split = (p) => p.split('/').filter(Boolean);
const missing = (e) => e && (e.name === 'NotFoundError' || e.name === 'TypeMismatchError');

async function dirOf(parts, create) {
  let d = await root();
  for (const p of parts) d = await d.getDirectoryHandle(p, { create });
  return d;
}

// Serialize writes per path so the last call always wins.
const queues = new Map();
function enqueue(path, fn) {
  const next = (queues.get(path) || Promise.resolve()).catch(() => {}).then(fn);
  queues.set(path, next);
  return next;
}

export async function readBytes(path) {
  try {
    const parts = split(path);
    const name = parts.pop();
    const fh = await (await dirOf(parts, false)).getFileHandle(name);
    return new Uint8Array(await (await fh.getFile()).arrayBuffer());
  } catch (e) {
    if (missing(e)) return null;
    throw e;
  }
}

export function writeBytes(path, data) {
  return enqueue(path, async () => {
    const parts = split(path);
    const name = parts.pop();
    const fh = await (await dirOf(parts, true)).getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
  });
}

export async function exists(path) {
  try {
    const parts = split(path);
    const name = parts.pop();
    await (await dirOf(parts, false)).getFileHandle(name);
    return true;
  } catch (e) {
    if (missing(e)) return false;
    throw e;
  }
}

export async function readText(path) {
  const b = await readBytes(path);
  return b ? dec.decode(b) : null;
}
export const writeText = (path, text) => writeBytes(path, enc.encode(text));

export async function readJSON(path, fallback = null) {
  const t = await readText(path);
  if (t == null) return fallback;
  try { return JSON.parse(t); } catch { return fallback; }
}
export const writeJSON = (path, obj) => writeText(path, JSON.stringify(obj));

export function remove(path) {
  return enqueue(path, async () => {
    try {
      const parts = split(path);
      const name = parts.pop();
      await (await dirOf(parts, false)).removeEntry(name, { recursive: true });
    } catch (e) {
      if (!missing(e)) throw e;
    }
  });
}

/** Names of the entries directly inside a directory. */
export async function list(dir) {
  try {
    const d = await dirOf(split(dir), false);
    const out = [];
    for await (const [name, handle] of d.entries()) out.push({ name, kind: handle.kind });
    return out;
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
}

/** Every file in OPFS as { path, data }. */
export async function walk(dir = '') {
  const out = [];
  for (const e of await list(dir)) {
    const p = dir ? `${dir}/${e.name}` : e.name;
    if (e.kind === 'directory') out.push(...await walk(p));
    else out.push({ path: p, data: await readBytes(p) });
  }
  return out;
}
