// Side panel shell: chat, conversation drawer, trajectory view, view switching.
import { h, md, toast, download, fmtTime, fmtMs, fmtNum } from './dom.js';
import { S, loadSettings, loadIndex, newConv, loadConv, deleteConv, providerById, seedBuiltinSkills, loadSession, saveSession } from './state.js';
import { AgentRun } from './agent.js';
import { openModelPicker } from './modelpicker.js';
import { renderSettings, syncWebMcpShim } from './settings.js';
import { renderSkills } from './skills.js';
import { renderMemory } from './memory.js';

const $ = (id) => document.getElementById(id);
const view = $('view');
const input = $('input');
let current = 'chat';
let msgsEl = null;
const nodeOf = new WeakMap();   // message → element
const openCards = new Set();    // tool call ids the user expanded

// ---------- chat rendering ----------
const SUGGESTIONS = [
  'Group my open tabs by topic and name the groups',
  'Summarize the page I am looking at',
  'Find and close duplicate tabs (tell me which first)',
  'What do you remember about me?',
];

function welcome() {
  const hasModel = !!S.settings.current.model;
  return h('div', { class: 'welcome' },
    h('h2', null, 'What should we do?'),
    h('p', { class: 'muted' }, 'WallyCan works in this browser: it can read pages, click and type, manage tabs, and save what it learns as skills.'),
    !hasModel && h('p', { class: 'notice' }, 'No model selected yet. Add an API key under ',
      h('button', { class: 'link', onclick: () => show('settings') }, 'Settings'), ', then pick a model below.'),
    h('div', { class: 'suggest' }, SUGGESTIONS.map((s) => h('button', { onclick: () => { input.value = s; input.focus(); autosize(); } }, s))));
}

function argPreview(argsText) {
  try {
    const a = JSON.parse(argsText || '{}');
    const v = a.code ?? a.url ?? a.text ?? a.name ?? a.method ?? a.key ?? a.ref ?? a.query ?? '';
    return String(v).replace(/\s+/g, ' ').slice(0, 70);
  } catch { return ''; }
}

function toolCard(call, result) {
  let args = {};
  try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = call.function.arguments; }
  const { code, ...rest } = typeof args === 'object' && args ? args : { raw: args };
  const state = !result ? 'run' : result._error ? 'err' : 'ok';
  return h('details', {
    class: `tool ${state}`,
    open: openCards.has(call.id),
    ontoggle: (e) => (e.target.open ? openCards.add(call.id) : openCards.delete(call.id)),
  },
  h('summary', null,
    h('span', { class: 'dot' }),
    h('span', { class: 'tname' }, call.function.name),
    h('span', { class: 'targs' }, argPreview(call.function.arguments)),
    result?._ms != null && h('span', { class: 'tms' }, fmtMs(result._ms))),
  h('div', { class: 'tbody' },
    code != null && h('pre', null, String(code)),
    Object.keys(rest).length > 0 && h('pre', null, JSON.stringify(rest, null, 2)),
    result && h('pre', { class: 'result' }, result.content.length > 6000 ? `${result.content.slice(0, 6000)}\n…` : result.content)));
}

function msgNode(m) {
  if (m.role === 'user') {
    if (Array.isArray(m.content)) {
      return h('div', { class: 'msg shots' }, m.content.filter((p) => p.type === 'image_url')
        .map((p) => h('img', { src: p.image_url.url, alt: 'Screenshot', onclick: (e) => e.target.classList.toggle('big') })));
    }
    return h('div', { class: 'msg user' }, m.content);
  }
  const results = new Map(S.conv.messages.filter((x) => x.role === 'tool').map((x) => [x.tool_call_id, x]));
  const meta = [];
  if (m._usage) meta.push(`${fmtNum(m._usage.prompt_tokens || 0)} in / ${fmtNum(m._usage.completion_tokens || 0)} out`);
  if (m._ms) meta.push(fmtMs(m._ms));
  return h('div', { class: `msg assistant${m._live ? ' live' : ''}` },
    m._reasoning && h('details', { class: 'reasoning' }, h('summary', null, 'Thinking'), h('div', null, m._reasoning)),
    m.content && h('div', { class: 'md', html: md(m.content) }),
    (m.tool_calls || []).map((c) => toolCard(c, results.get(c.id))),
    m._error && h('div', { class: 'error' }, m._error),
    m._live && !m.content && !m.tool_calls && h('div', { class: 'typing' }, h('i'), h('i'), h('i')),
    meta.length > 0 && !m.tool_calls && h('div', { class: 'meta' }, meta.join(' · ')));
}

const nearBottom = () => view.scrollHeight - view.scrollTop - view.clientHeight < 80;
const toBottom = () => { view.scrollTop = view.scrollHeight; };

function putMsg(m) {
  if (current !== 'chat' || !msgsEl) return;
  if (m.role === 'tool') {
    m = S.conv.messages.find((x) => x.tool_calls?.some((c) => c.id === m.tool_call_id));
    if (!m) return;
  }
  const stick = nearBottom();
  msgsEl.querySelector('.welcome')?.remove();
  const node = msgNode(m);
  const old = nodeOf.get(m);
  if (old?.isConnected) old.replaceWith(node); else msgsEl.insertBefore(node, msgsEl.querySelector('.approval'));
  nodeOf.set(m, node);
  if (stick) toBottom();
}

let pendingLive = null;
function putLive(m) {
  if (pendingLive) { pendingLive = m; return; }
  pendingLive = m;
  requestAnimationFrame(() => { const x = pendingLive; pendingLive = null; putMsg(x); });
}

function renderChat() {
  msgsEl = h('div', { class: 'msgs' });
  view.replaceChildren(msgsEl);
  if (!S.conv.messages.length) msgsEl.append(welcome());
  for (const m of S.conv.messages) {
    if (m.role === 'tool') continue;
    const node = msgNode(m);
    nodeOf.set(m, node);
    msgsEl.append(node);
  }
  if (pendingApproval) msgsEl.append(pendingApproval.el);
  toBottom();
}

// ---------- approvals ----------
let pendingApproval = null;
function approve({ name, args, tool }) {
  return new Promise((resolve) => {
    const answer = (a) => { pendingApproval?.el.remove(); pendingApproval = null; resolve(a); };
    let { code, ...rest } = args || {};
    if (name === 'code_edit') { code = `${rest.path}\n${String(rest.old_text).split('\n').map((l) => `- ${l}`).join('\n')}\n${String(rest.new_text).split('\n').map((l) => `+ ${l}`).join('\n')}`; rest = {}; }
    if (name === 'code_write') { code = `${rest.path}\n${rest.content}`; rest = {}; }
    const el = h('div', { class: 'approval' },
      h('div', { class: 'ahead' }, 'Allow ', h('b', null, name), '?'),
      h('div', { class: 'muted small' }, tool.risk === 'self' ? 'Changes this app’s own code. Review it before allowing.' : tool.risk === 'code' ? 'Runs code in your browser.' : tool.risk === 'mcp' ? 'Calls an external MCP server.' : 'Acts in your browser.'),
      code != null && h('pre', null, String(code)),
      Object.keys(rest).length > 0 && h('pre', null, JSON.stringify(rest, null, 2)),
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: () => answer('once') }, 'Allow once'),
        tool.risk !== 'self' && h('button', { onclick: () => answer('always') }, 'Always in this chat'),
        h('button', { class: 'danger', onclick: () => answer('deny') }, 'Deny')));
    pendingApproval = { el, deny: () => answer('deny') };
    if (current !== 'chat') show('chat'); else { msgsEl.append(el); toBottom(); }
  });
}

// ---------- trajectory ----------
function renderTrajectory() {
  const c = S.conv;
  const ev = c.trajectory || [];
  const t0 = ev[0]?.t || c.createdAt;
  const llm = ev.filter((e) => e.kind === 'llm');
  const tools = ev.filter((e) => e.kind === 'tool');
  const label = {
    user: (e) => ['User', e.text],
    llm: (e) => [`Model · step ${e.step}`, `${e.toolCalls?.length ? `→ ${e.toolCalls.join(', ')}` : (e.text || '').slice(0, 120)}`],
    tool: (e) => [`Tool · ${e.name}`, (e.result || '').slice(0, 120)],
    approval: (e) => ['Approval', `${e.name}: ${e.answer}`],
    error: (e) => ['Error', e.error],
    stopped: () => ['Stopped', 'by user'],
  };
  view.replaceChildren(h('div', { class: 'page' },
    h('div', { class: 'stats' },
      h('div', null, h('b', null, String(llm.length)), ' model turns'),
      h('div', null, h('b', null, String(tools.length)), ' tool calls'),
      h('div', null, h('b', null, fmtNum(c.usage?.prompt || 0)), ' in / ', h('b', null, fmtNum(c.usage?.completion || 0)), ' out tokens'),
      h('div', null, h('b', null, fmtMs(tools.reduce((n, e) => n + (e.ms || 0), 0) + llm.reduce((n, e) => n + (e.ms || 0), 0))), ' working')),
    h('div', { class: 'row' },
      h('button', { disabled: !ev.length, onclick: () => download(`trajectory-${c.id}.json`, JSON.stringify({ id: c.id, title: c.title, model: c.model, usage: c.usage, events: ev }, null, 2), 'application/json') }, 'Download trajectory'),
      h('button', { disabled: !c.messages.length, onclick: () => download(`conversation-${c.id}.json`, JSON.stringify(c, null, 2), 'application/json') }, 'Download conversation')),
    !ev.length && h('p', { class: 'muted' }, 'Nothing yet. Every model turn, tool call and approval of this conversation is recorded here.'),
    h('div', { class: 'timeline' }, ev.map((e) => {
      const [title, sub] = (label[e.kind] || (() => [e.kind, '']))(e);
      const { t, kind, ...detail } = e;
      return h('details', { class: `ev ${e.kind}${e.ok === false || e.kind === 'error' ? ' bad' : ''}` },
        h('summary', null,
          h('span', { class: 'when' }, `+${((e.t - t0) / 1000).toFixed(1)}s`),
          h('span', { class: 'etitle' }, title),
          e.ms != null && h('span', { class: 'tms' }, fmtMs(e.ms)),
          h('div', { class: 'esub' }, sub)),
        h('pre', null, JSON.stringify(detail, null, 2)));
    }))));
}

// ---------- shell ----------
function show(name) {
  current = name;
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.view === name);
  $('composer').hidden = name !== 'chat';
  view.scrollTop = 0;
  if (name === 'chat') renderChat();
  else if (name === 'trajectory') renderTrajectory();
  else if (name === 'skills') renderSkills(view);
  else if (name === 'memory') renderMemory(view);
  else renderSettings(view, { onChange: paintModel });
}

function paintModel() {
  const { providerId, model } = S.settings.current;
  const p = providerById(providerId);
  $('btn-model').textContent = model ? `${p?.name || '?'} · ${model}` : 'Choose a model';
}

function paintHeader() {
  $('conv-title').textContent = S.conv.messages.length ? S.conv.title : 'New chat';
  const running = !!S.run;
  $('btn-send').textContent = running ? 'Stop' : 'Send';
  $('btn-send').classList.toggle('danger', running);
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

/** Run the agent (fn receives the AgentRun) with the UI wired up. */
async function withRun(fn) {
  const run = new AgentRun(S.conv, {
    onMessage: putMsg,
    onUpdate: putLive,
    approve,
    onNotice: (t) => toast(t, 'error'),
  });
  S.run = run;
  paintHeader();
  try {
    await fn(run);
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    S.run = null;
    paintHeader();
    if (current === 'chat') renderChat(); else if (current === 'trajectory') renderTrajectory();
  }
}

async function send() {
  if (S.run) { pendingApproval?.deny(); S.run.stop(); return; }
  const text = input.value.trim();
  if (!text) return;
  if (!S.settings.current.model) { toast('Choose a model first', 'error'); openModelPicker(paintModel); return; }
  input.value = '';
  autosize();
  rememberSession();
  await withRun((run) => run.run(text));
}

// ---------- session: survive the app reloading itself ----------
let sessionTimer;
function rememberSession() {
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => saveSession({ convId: S.conv.messages.length ? S.conv.id : null, view: current, draft: input.value }).catch(() => {}), 300);
}

/** Called once the host has put this instance on screen. */
async function onActivate(m) {
  const session = await loadSession();
  if (m.rolledBack) {
    await saveSession({ resume: null });
    toast('The last code change did not start, so the previous working version was restored. The failed version is kept in the history.', 'error');
    return;
  }
  if (!m.reload) { // ordinary start: begin fresh, drop any stale resume marker
    if (session.resume) await saveSession({ resume: null });
    return;
  }
  // We are the new code replacing a running instance: pick up exactly where it was.
  const conv = session.convId ? await loadConv(session.convId) : null;
  if (conv) openConv(conv);
  if (session.view && session.view !== current) show(session.view);
  if (session.draft) { input.value = session.draft; autosize(); }
  if (session.resume && conv && session.resume.convId === conv.id) {
    await saveSession({ resume: null });
    show('chat');
    await withRun((run) => run.resume(session.resume, m.reload));
  }
}

function stopRun() {
  if (!S.run) return;
  pendingApproval?.deny();
  S.run.stop();
}

function openConv(conv) {
  stopRun();
  S.conv = conv;
  conv.trajectory ||= [];
  conv.usage ||= { prompt: 0, completion: 0 };
  paintHeader();
  show(current === 'trajectory' ? 'trajectory' : 'chat');
  rememberSession();
}

// ---------- drawer ----------
function paintDrawer() {
  const q = $('drawer-search').value.trim().toLowerCase();
  const items = S.index.filter((c) => !q || c.title.toLowerCase().includes(q));
  $('drawer-list').replaceChildren(
    ...items.map((c) => h('div', { class: `conv${c.id === S.conv.id ? ' on' : ''}`, onclick: async () => {
      const conv = await loadConv(c.id);
      if (!conv) { toast('Conversation file is missing', 'error'); return; }
      $('drawer').hidden = true;
      openConv(conv);
    } },
    h('div', { class: 'ctitle' }, c.title),
    h('div', { class: 'csub' }, `${fmtTime(c.updatedAt)}${c.model ? ` · ${c.model}` : ''}`),
    h('button', { class: 'icon del', title: 'Delete', onclick: async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete “${c.title}”?`)) return;
      await deleteConv(c.id);
      if (c.id === S.conv.id) openConv(newConv());
      paintDrawer();
    } }, '🗑'))),
    ...(items.length ? [] : [h('p', { class: 'muted pad' }, q ? 'No matches.' : 'No conversations yet.')]));
}

// ---------- boot ----------
async function boot() {
  await loadSettings();
  await loadIndex();
  S.conv = newConv();
  await seedBuiltinSkills();
  syncWebMcpShim().catch(() => {});

  $('tabs').addEventListener('click', (e) => { if (e.target.dataset.view) { show(e.target.dataset.view); rememberSession(); } });
  $('btn-new').addEventListener('click', () => { openConv(newConv()); show('chat'); input.focus(); });
  $('btn-history').addEventListener('click', () => { $('drawer').hidden = false; paintDrawer(); $('drawer-search').focus(); });
  $('btn-drawer-close').addEventListener('click', () => { $('drawer').hidden = true; });
  $('drawer').addEventListener('mousedown', (e) => { if (e.target === $('drawer')) $('drawer').hidden = true; });
  $('drawer-search').addEventListener('input', paintDrawer);
  $('btn-model').addEventListener('click', () => openModelPicker(paintModel));
  $('btn-send').addEventListener('click', send);
  input.addEventListener('input', () => { autosize(); rememberSession(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!S.run) send(); }
  });

  paintModel();
  paintHeader();
  show('chat');
  input.focus();
}

// If boot throws, the import of this module fails and the host treats the start as failed
// (it then falls back to the last working version). Only report ready once the UI is up.
await boot();
globalThis.HOST.ready();
globalThis.HOST.onActivate((m) => onActivate(m).catch((e) => toast(e.message, 'error')));
