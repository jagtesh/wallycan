// App state + persistence (settings, conversations, skills) on top of OPFS.
import * as fs from './store.js';
import { createZip, readZip } from './zip.js';
import { BUILTIN_SKILLS } from './builtin-skills.js';

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1';

const DEFAULTS = {
  version: 1,
  providers: [
    { id: 'openrouter', type: 'openrouter', name: 'OpenRouter', baseUrl: OPENROUTER_URL, apiKey: '' },
    { id: 'openai-compat', type: 'openai', name: 'OpenAI-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: '', extraHeaders: '' },
  ],
  current: { providerId: 'openrouter', model: '' },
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

/** S.settings, S.index (conversation list), S.conv (open conversation), S.run (active AgentRun) */
export const S = { settings: null, index: [], conv: null, run: null };

export const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// ---------- settings ----------
export async function loadSettings() {
  const saved = await fs.readJSON('settings.json', {});
  const s = { ...structuredClone(DEFAULTS), ...saved };
  if (!s.providers.some((p) => p.id === 'openrouter')) s.providers.unshift(structuredClone(DEFAULTS.providers[0]));
  S.settings = s;
  return s;
}

let saveTimer;
export function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeJSON('settings.json', S.settings), 150);
}

export const providerById = (id) => S.settings.providers.find((p) => p.id === id);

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

export async function saveConv(c) {
  if (!c.messages.length) return;
  c.updatedAt = Date.now();
  await fs.writeJSON(convPath(c.id), c);
  S.index = [indexEntry(c), ...S.index.filter((x) => x.id !== c.id)];
  await fs.writeJSON(INDEX, S.index);
}

export const loadConv = (id) => fs.readJSON(convPath(id), null);

export async function deleteConv(id) {
  await fs.remove(convPath(id));
  S.index = S.index.filter((x) => x.id !== id);
  await fs.writeJSON(INDEX, S.index);
}

export async function deleteAllConvs() {
  await fs.remove('conversations');
  S.index = [];
  await fs.writeJSON(INDEX, []);
}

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

// ---------- export / import ----------
const enc = new TextEncoder();
const dec = new TextDecoder();

/** Everything in OPFS as a zip. API keys and MCP headers are blanked unless includeSecrets. */
export async function exportAll({ includeSecrets = false } = {}) {
  await fs.writeJSON('settings.json', S.settings);
  const files = (await fs.walk()).filter((f) => f.data && !f.path.startsWith('cache/'));
  if (!includeSecrets) {
    for (const f of files) {
      if (f.path !== 'settings.json') continue;
      const s = JSON.parse(dec.decode(f.data));
      for (const p of s.providers || []) { p.apiKey = ''; if (p.extraHeaders) p.extraHeaders = ''; }
      for (const m of s.mcpServers || []) m.headers = '';
      f.data = enc.encode(JSON.stringify(s, null, 2));
    }
  }
  files.push({
    path: 'manifest.json',
    data: enc.encode(JSON.stringify({ app: 'wallycan', format: 1, exportedAt: new Date().toISOString(), includesSecrets: includeSecrets }, null, 2)),
  });
  return createZip(files);
}

const IMPORTABLE = /^(settings\.json|conversations\/[\w.-]+\.json|skills\/[\w.-]+\.json|memory\/[\w.-]+\.md)$/;

/** Merge a previously exported zip into OPFS. Returns counts. */
export async function importAll(u8) {
  const counts = { conversations: 0, skills: 0, memories: 0, settings: 0, skipped: 0 };
  for (const f of await readZip(u8)) {
    if (!IMPORTABLE.test(f.path)) { counts.skipped++; continue; }
    if (f.path === 'settings.json') {
      const incoming = JSON.parse(dec.decode(f.data));
      // Keep secrets we already have when the export had them blanked.
      for (const p of incoming.providers || []) {
        const mine = providerById(p.id);
        if (mine && !p.apiKey) p.apiKey = mine.apiKey;
        if (mine && !p.extraHeaders) p.extraHeaders = mine.extraHeaders || '';
      }
      for (const m of incoming.mcpServers || []) {
        const mine = S.settings.mcpServers.find((x) => x.id === m.id);
        if (mine && !m.headers) m.headers = mine.headers;
      }
      S.settings = { ...S.settings, ...incoming };
      await fs.writeJSON('settings.json', S.settings);
      counts.settings++;
    } else {
      await fs.writeBytes(f.path, f.data);
      counts[f.path.startsWith('skills/') ? 'skills' : f.path.startsWith('memory/') ? 'memories' : 'conversations']++;
    }
  }
  await fs.remove(INDEX); // rebuilt on next load
  await loadIndex();
  return counts;
}

export async function storageEstimate() {
  try { return await navigator.storage.estimate(); } catch { return {}; }
}
