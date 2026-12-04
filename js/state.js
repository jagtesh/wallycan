// App state + persistence (settings, conversations, skills) on top of OPFS.
import * as fs from './store.js';
import { createZip, readZip } from './zip.js';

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

const IMPORTABLE = /^(settings\.json|conversations\/[\w.-]+\.json|skills\/[\w.-]+\.json)$/;

/** Merge a previously exported zip into OPFS. Returns counts. */
export async function importAll(u8) {
  const counts = { conversations: 0, skills: 0, settings: 0, skipped: 0 };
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
      counts[f.path.startsWith('skills/') ? 'skills' : 'conversations']++;
    }
  }
  await fs.remove(INDEX); // rebuilt on next load
  await loadIndex();
  return counts;
}

export async function storageEstimate() {
  try { return await navigator.storage.estimate(); } catch { return {}; }
}
