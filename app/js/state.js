// App state + persistence (settings, conversations, skills) on top of OPFS.
import * as fs from './store.js';
import { rpc, download, info } from './host.js';
import { BUILTIN_SKILLS, PREVIOUS_SEARCH_INSTRUCTIONS } from './builtin-skills.js';

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1';

const DEFAULTS = {
  version: 1,
  // These two are always listed; anything else is an OpenAI-compatible server the user added.
  providers: [
    { id: 'chatgpt', type: 'chatgpt', name: 'ChatGPT', baseUrl: 'chatgpt:' }, // answered by the host, which holds the sign-in
    { id: 'openrouter', type: 'openrouter', name: 'OpenRouter', baseUrl: OPENROUTER_URL, apiKey: '' },
  ],
  current: { providerId: '', model: '' },
  recents: [],            // [{ providerId, model, name }] most recent first
  tools: {},              // toolName → 'auto' | 'ask' | 'off' (overrides defaults)
  mcpServers: [],         // [{ id, name, url, headers, enabled }]
  webmcp: true,
  vision: true,
  detachAfterRun: true,
  maxSteps: 40,
  maxToolChars: 20000,
  maxContextChars: 300000,
  customInstructions: '',
  memory: true,           // give the agent its long-term memory
  seededSkills: [],       // built-in skills already installed once (so deleting them sticks)
};

export const RECENTS_MAX = 5;

/** S.settings, S.chatgpt ({ connected, email }), S.index (conversation list), S.conv (open conversation), S.run (active AgentRun) */
export const S = { settings: null, chatgpt: null, index: [], conv: null, runs: new Map(), get run() { return this.runs.get(this.conv?.id); } };

export const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// ---------- settings ----------
export async function loadSettings() {
  const saved = await fs.readJSON('settings.json', {});
  const s = { ...structuredClone(DEFAULTS), ...saved };
  s.providers = [...DEFAULTS.providers.map((d) => s.providers.find((p) => p.id === d.id) || structuredClone(d)),
    ...s.providers.filter((p) => !DEFAULTS.providers.some((d) => d.id === p.id))];
  // Versions up to 0.4.2 listed a local server for everyone. Drop it if it was never set up or used.
  const old = s.providers.find((p) => p.id === 'openai-compat');
  if (old && old.name === 'OpenAI-compatible' && old.baseUrl === 'http://localhost:11434/v1' && !old.apiKey && !old.extraHeaders
    && ![s.current, ...s.recents].some((r) => r.providerId === old.id) && !await fs.exists(`cache/models-${old.id}.json`)) {
    s.providers = s.providers.filter((p) => p !== old);
  }
  S.chatgpt = await rpc('account').catch(() => null);
  S.settings = s;
  return s;
}

let saveTimer;
export function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeJSON('settings.json', S.settings), 150);
}

export const providerById = (id) => S.settings.providers.find((p) => p.id === id);
export const isConnected = (p) => (p?.type === 'chatgpt' ? !!S.chatgpt?.connected : p?.type === 'openrouter' ? !!p.apiKey : !!p?.baseUrl);
/** Can a message be sent with the current selection? */
export const isReady = () => !!S.settings.current.model && isConnected(providerById(S.settings.current.providerId));

export function rememberModel(providerId, model, name) {
  const s = S.settings;
  s.current = { providerId, model };
  s.recents = [{ providerId, model, name: name || model },
    ...s.recents.filter((r) => !(r.providerId === providerId && r.model === model))].slice(0, RECENTS_MAX);
  saveSettings();
}

// ---------- conversations ----------
const INDEX = 'index/conversations.json';
const convPath = (id) => `conversations/${id}.json`;
const indexEntry = (c) => ({ id: c.id, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, model: c.model || '', steps: c.messages.length });

export function newConv() {
  const now = Date.now();
  return { id: uid(), title: 'New chat', createdAt: now, updatedAt: now, model: '', messages: [], trajectory: [], usage: { prompt: 0, completion: 0 } };
}

export async function loadIndex() {
  let idx = await fs.readJSON(INDEX, null);
  if (!Array.isArray(idx)) {
    idx = [];
    for (const e of await fs.list('conversations')) {
      const c = await fs.readJSON(`conversations/${e.name}`, null);
      if (c?.id && Array.isArray(c.messages)) idx.push(indexEntry(c));
    }
    await fs.writeJSON(INDEX, idx);
  }
  S.index = idx.sort((a, b) => b.updatedAt - a.updatedAt);
  return S.index;
}

// OPFS writers can finish out of order. Serialize the shared index across chats.
let writes = Promise.resolve();
function serialize(fn) {
  const result = writes.then(fn);
  writes = result.catch(() => {});
  return result;
}

export const saveConv = (c) => serialize(async () => {
  if (!c.messages.length) return;
  c.updatedAt = Date.now();
  await fs.writeJSON(convPath(c.id), c);
  S.index = [indexEntry(c), ...S.index.filter((x) => x.id !== c.id)];
  await fs.writeJSON(INDEX, S.index);
});

export const loadConv = (id) => fs.readJSON(convPath(id), null);

export const deleteConv = (id) => serialize(async () => {
  await fs.remove(convPath(id));
  S.index = S.index.filter((x) => x.id !== id);
  await fs.writeJSON(INDEX, S.index);
});

export const deleteAllConvs = () => serialize(async () => {
  await fs.remove('conversations');
  S.index = [];
  await fs.writeJSON(INDEX, []);
});

// ---------- skills ----------
export const skillSlug = (name) => String(name || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const skillPath = (slug) => `skills/${slug}.json`;

export async function listSkills() {
  const out = [];
  for (const e of await fs.list('skills')) {
    if (!e.name.endsWith('.json')) continue;
    const s = await fs.readJSON(`skills/${e.name}`, null);
    if (s?.name) out.push(s);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export const getSkill = (name) => fs.readJSON(skillPath(skillSlug(name)), null);

export async function saveSkill({ name, description = '', instructions = '', code = '' }) {
  const slug = skillSlug(name);
  if (!slug) throw new Error('Skill needs a name');
  const prev = await fs.readJSON(skillPath(slug), null);
  const now = Date.now();
  const skill = { name: slug, description, instructions, code, createdAt: prev?.createdAt || now, updatedAt: now, runs: prev?.runs || 0 };
  await fs.writeJSON(skillPath(slug), skill);
  return skill;
}

export async function bumpSkillRuns(name) {
  const s = await getSkill(name);
  if (s) { s.runs = (s.runs || 0) + 1; s.lastRunAt = Date.now(); await fs.writeJSON(skillPath(s.name), s); }
}

export const deleteSkill = (name) => fs.remove(skillPath(skillSlug(name)));

/** Install the skills that ship with the extension, once each. They are ordinary, editable skills. */
export async function seedBuiltinSkills() {
  const s = S.settings;
  let changed = false;
  for (const b of BUILTIN_SKILLS) {
    // Only migrate an unchanged factory reader. Keep edits, deletions and run counts.
    if (b.name === 'search-results') {
      const saved = await getSkill(b.name);
      if (saved?.instructions === PREVIOUS_SEARCH_INSTRUCTIONS && !saved.code) {
        await fs.writeJSON(skillPath(b.name), { ...saved, instructions: b.instructions });
      }
    }
    if (s.seededSkills.includes(b.name)) continue;
    if (!await getSkill(b.name)) await saveSkill(b);
    s.seededSkills.push(b.name);
    changed = true;
  }
  if (changed) saveSettings();
}

// ---------- memory ----------
// One markdown file per memory (memory/<name>.md) with a small frontmatter block, so the
// exported data is readable and hand-editable.
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];
const MEMORY_INLINE_CHARS = 6000; // below this, whole memories go into the prompt; above, only the index
const memPath = (slug) => `memory/${slug}.md`;

export function parseMemory(text) {
  const m = { name: '', description: '', type: 'user', updated: '', content: text };
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!fm) return m;
  for (const line of fm[1].split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).trim(); if (k in m && k !== 'content') m[k] = line.slice(i + 1).trim(); }
  }
  m.content = fm[2].trim();
  return m;
}

export const formatMemory = (m) =>
  `---\nname: ${m.name}\ndescription: ${String(m.description || '').replace(/\s+/g, ' ').trim()}\ntype: ${m.type}\nupdated: ${m.updated}\n---\n\n${String(m.content || '').trim()}\n`;

export async function listMemories() {
  const out = [];
  for (const e of await fs.list('memory')) {
    if (!e.name.endsWith('.md')) continue;
    const t = await fs.readText(`memory/${e.name}`);
    if (t == null) continue;
    const m = parseMemory(t);
    m.name ||= e.name.slice(0, -3);
    out.push(m);
  }
  return out.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
}

export async function getMemory(name) {
  const t = await fs.readText(memPath(skillSlug(name)));
  return t == null ? null : parseMemory(t);
}

export async function saveMemory({ name, description = '', type = 'user', content = '' }) {
  const slug = skillSlug(name);
  if (!slug) throw new Error('Memory needs a name');
  if (!MEMORY_TYPES.includes(type)) throw new Error(`type must be one of ${MEMORY_TYPES.join(', ')}`);
  if (!String(content).trim()) throw new Error('Memory needs content');
  const m = { name: slug, description, type, updated: new Date().toISOString().slice(0, 10), content };
  await fs.writeText(memPath(slug), formatMemory(m));
  return m;
}

export const deleteMemory = (name) => fs.remove(memPath(skillSlug(name)));

/** What the agent is shown about its memory at the start of a run. */
export async function memoryForPrompt() {
  const mems = await listMemories();
  if (!mems.length) return '(memory is empty)';
  const total = mems.reduce((n, m) => n + m.content.length, 0);
  if (total <= MEMORY_INLINE_CHARS) {
    return mems.map((m) => `## ${m.name} [${m.type}, updated ${m.updated}]\n${m.content}`).join('\n\n');
  }
  return `Index only (memory is large). Use memory_read for the full text of any entry that looks relevant.\n${
    mems.map((m) => `- ${m.name} [${m.type}, updated ${m.updated}]: ${m.description}`).join('\n')}`;
}

// ---------- searching past conversations ----------
function parseDay(v, endOfDay) {
  if (!v) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(v);
  const d = new Date(dateOnly ? `${v}T00:00:00` : v);
  if (isNaN(d)) throw new Error(`Cannot parse date "${v}" (use YYYY-MM-DD)`);
  return d.getTime() + (dateOnly && endOfDay ? 24 * 3600 * 1000 - 1 : 0);
}

const spoken = (c) => c.messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content);

/**
 * List or search saved conversations, newest first. query: all words must appear (title or
 * what the user/assistant said). after/before: YYYY-MM-DD or ISO, matched on last activity.
 */
export async function searchConversations({ query = '', after, before, limit = 10, excludeId } = {}) {
  const lo = parseDay(after, false);
  const hi = parseDay(before, true);
  const toks = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  const day = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const out = [];
  let matched = 0;
  for (const e of S.index) {
    if (e.id === excludeId) continue;
    if ((lo != null && e.updatedAt < lo) || (hi != null && e.updatedAt > hi)) continue;
    const row = { id: e.id, title: e.title, started: day(e.createdAt), lastActive: day(e.updatedAt), messages: e.steps };
    if (toks.length) {
      const c = await loadConv(e.id);
      if (!c) continue;
      const msgs = spoken(c);
      const hay = `${c.title}\n${msgs.map((m) => m.content).join('\n')}`.toLowerCase();
      if (!toks.every((t) => hay.includes(t))) continue;
      row.snippets = [];
      for (const m of msgs) {
        const low = m.content.toLowerCase();
        const i = Math.min(...toks.map((t) => low.indexOf(t)).filter((x) => x >= 0));
        if (!isFinite(i)) continue;
        const a = Math.max(0, i - 80);
        row.snippets.push(`${m.role}: ${a ? '…' : ''}${m.content.slice(a, i + 160).replace(/\s+/g, ' ')}${i + 160 < m.content.length ? '…' : ''}`);
        if (row.snippets.length >= 3) break;
      }
    }
    matched++;
    if (out.length < limit) out.push(row);
  }
  return { total: matched, shown: out.length, conversations: out };
}

/** A past conversation as plain text (what was said plus which tools ran). */
export async function conversationTranscript(id, maxChars = 12000) {
  const c = await loadConv(id);
  if (!c) throw new Error(`No conversation with id ${id}`);
  const lines = [`# ${c.title}`, `started ${new Date(c.createdAt).toString()}`, ''];
  for (const m of c.messages) {
    if (m.role === 'user' && typeof m.content === 'string') lines.push(`USER: ${m.content}`, '');
    else if (m.role === 'assistant') {
      if (m.content) lines.push(`ASSISTANT: ${m.content}`);
      if (m.tool_calls?.length) lines.push(`  [tools used: ${m.tool_calls.map((t) => t.function.name).join(', ')}]`);
      lines.push('');
    }
  }
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n[…truncated; ${text.length - maxChars} more characters]` : text;
}

// ---------- export / import (done by the app; the host can also do it from recovery mode) ----------
// Minimal zip writer (same format as the host's): files [{ path, data: Uint8Array }] → zip bytes.
const ZIP_CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(u8) {
  let c = 0xffffffff;
  for (let i = 0; i < u8.length; i++) c = ZIP_CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(u8) {
  return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
}

/** files: [{ path, data: Uint8Array }] → zip bytes (deflate where it helps, else stored). */
async function createZip(files) {
  const enc = new TextEncoder();
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.path);
    const raw = f.data;
    let body = await deflateRaw(raw);
    let method = 8;
    if (body.length >= raw.length) { body = raw; method = 0; }
    const crc = crc32(raw);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);
    lh.setUint16(6, 0x0800, true); // UTF-8 names
    lh.setUint16(8, method, true);
    lh.setUint16(10, time, true);
    lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true);
    lh.setUint32(18, body.length, true); // compressed size: 32-bit per ZIP spec
    lh.setUint32(22, raw.length, true);
    lh.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(lh.buffer), name, body);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, method, true);
    ch.setUint16(12, time, true);
    ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true);
    ch.setUint32(20, body.length, true);
    ch.setUint32(24, raw.length, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + body.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of all) { out.set(c, p); p += c.length; }
  return out;
}

const isCode = (p) => p.startsWith('app/') || p.startsWith('vcs/');
const blankSecrets = (settings) => {
  const s = structuredClone(settings);
  for (const p of s.providers || []) { p.apiKey = ''; if (p.extraHeaders) p.extraHeaders = ''; }
  for (const m of s.mcpServers || []) m.headers = '';
  return s;
};

/** Download a zip of everything. includeCode adds the app's own code and its version history.
 * Built in the app (not by the host) so the file name and manifest carry the code version
 * (HEAD sha, or "dirty" when there are uncommitted edits) and the exact export time. */
export async function exportAll({ includeSecrets = false, includeCode = true } = {}) {
  try {
    return await exportAllInner({ includeSecrets, includeCode });
  } catch (e) {
    let detail;
    try { detail = await fs.readText('export-debug.json'); } catch {}
    await fs.writeJSON('export-debug.json', {
      at: new Date().toISOString(), where: e?.__exportWhere || '?',
      error: e?.message || String(e), stack: String(e?.stack || '').slice(0, 1500), log: globalThis.__exportLog || null,
      previous: detail ? JSON.parse(detail) : null,
    }).catch(() => {});
    throw e;
  }
}

async function exportAllInner({ includeSecrets = false, includeCode = true } = {}) {
  const step = (s) => { globalThis.__exportLog = { ...(globalThis.__exportLog || {}), step: s, at: new Date().toISOString() }; };
  const mark = (e) => { e.__exportWhere = globalThis.__exportLog?.step || '?'; return e; };
  step('saving settings');
  await fs.writeJSON('settings.json', S.settings);
  step('vcs status');
  const st = await rpc('vcs', { op: 'status' }).catch(mark);
  const sha = (st.head || 'unknown').slice(0, 8);
  const codeVer = st.dirty ? `${sha}-dirty` : sha;
  const now = new Date();
  const stamp = now.toISOString().replace(/[:]/g, '-').slice(0, 19);
  step('walk');
  const walked = await fs.walk().catch(mark);
  globalThis.__exportLog = { step: 'walked', n: walked.length, totalBytes: walked.reduce((n, f) => n + (f.data?.byteLength || 0), 0) };
  step('collect files');
  const files = walked
    .filter((f) => f.data && !f.path.startsWith('cache/') && (includeCode || !isCode(f.path)))
    .map((f) => {
      let data = f.data;
      if (!includeSecrets && f.path === 'settings.json') data = new TextEncoder().encode(JSON.stringify(blankSecrets(S.settings), null, 2));
      return { path: f.path, data };
    });
  files.push({
    path: 'manifest.json',
    data: new TextEncoder().encode(JSON.stringify({
      app: 'wallycan', format: 2, exportedAt: now.toISOString(), codeVersion: codeVer, head: st.head || null,
      includesSecrets: includeSecrets, includesCode: includeCode, extensionVersion: info.version,
    }, null, 2)),
  });
  const name = `wallycan-export-${codeVer}-${stamp}.zip`;
  step('zip');
  const zip = await createZip(files).catch(mark);
  globalThis.__exportLog = { ...globalThis.__exportLog, step: 'zipped', bytes: zip.length };
  console.log(`[export] built ${name}: ${files.length} files, ${zip.length} bytes`);
  // Save via chrome.downloads (a permission the extension has): the old path — a synthetic blob
  // anchor click in the side panel — is silently dropped when the panel is not focused, so the
  // export "succeeded" while no file ever appeared.
  step('download');
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < zip.length; i += CH) bin += String.fromCharCode(...zip.subarray(i, i + CH));
  const dataUrl = `data:application/zip;base64,${btoa(bin)}`;
  const dlId = await rpc('chrome', { path: ['downloads', 'download'], args: [{ url: dataUrl, filename: name, saveAs: false }] }).catch(mark);
  globalThis.__exportLog = { ...globalThis.__exportLog, step: 'download-requested', dlId: dlId ?? null };
  // Verify the file actually landed.
  step('verify download');
  let landed = null;
  try {
    for (let i = 0; i < 40 && !landed; i++) {
      await new Promise((res) => setTimeout(res, 250));
      landed = dlId != null ? await rpc('chrome', { path: ['downloads', 'search'], args: [{ id: dlId }] }).then((r) => r?.[0] || null).catch(() => null) : null;
      if (!landed) globalThis.__exportLog = { ...globalThis.__exportLog, search: 'no record for dlId ' + dlId };
    }
  } catch {}
  if (!landed) {
    const err = new Error(`Download ${dlId ?? '?'} of ${name} never appeared in Chrome's download list`);
    err.__exportWhere = 'verify download';
    throw err;
  }
  if (landed.state === 'interrupted' || landed.error) {
    const err = new Error(`Download failed: ${landed.error || landed.state}`);
    err.__exportWhere = 'verify download';
    throw err;
  }
  globalThis.__exportLog = { ...globalThis.__exportLog, step: 'downloaded', landed: { file: landed.filename, bytes: landed.fileSize } };
  return { name, codeVersion: codeVer, files: files.length, bytes: landed.fileSize };
}

/** Merge a previously exported zip (data only; code is restored from recovery mode). Returns counts. */
export async function importAll(u8) {
  await fs.writeJSON('settings.json', S.settings);
  const counts = await rpc('import', { bytes: u8 });
  await loadSettings();
  await loadIndex();
  return counts;
}

export const storageEstimate = () => rpc('estimate').catch(() => ({}));

// ---------- session (what to bring back after the app reloads itself) ----------
export const loadSession = () => fs.readJSON('session.json', {});
export const saveSession = (patch) => loadSession().then((cur) => fs.writeJSON('session.json', { ...cur, ...patch }));
