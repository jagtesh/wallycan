// Side panel shell: chat, conversation drawer, trajectory view, view switching.
import { h, md, toast, download, fileToDataURL, fmtTime, fmtMs, fmtNum } from './dom.js';
import { S, loadSettings, loadIndex, newConv, loadConv, deleteConv, providerById, seedBuiltinSkills, loadSession, saveSession } from './state.js';
import { AgentRun } from './agent.js';
import { openModelPicker } from './modelpicker.js';
import { renderSettings, syncWebMcpShim } from './settings.js';
import { applyFont } from './fonts.js';
import { renderSkills } from './skills.js';
import { renderMemory } from './memory.js';
import { renderWidgets } from './widgetgallery.js';

const $ = (id) => document.getElementById(id);
const view = $('view');
const input = $('input');
let current = 'chat';
let msgsEl = null;
const drafts = new Map();
const held = new Map(); // queued follow-ups wait for a successful retry
const expanded = new WeakSet();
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
    !hasModel && h('p', { class: 'notice' }, 'Add a provider key or connect a local server in ',
      h('button', { class: 'link', onclick: () => show('settings') }, 'Settings'), ', then pick a model below. Your model receives chat messages and tool results.'),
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

// ---------- embedded widgets ----------
// A widget runs in a sandboxed srcdoc iframe (opaque origin). Input reaches it three ways:
//  1. Mouse: the browser delivers real pointer/mouse/click events to the frame whenever any part of it is on
//     screen. Chrome freezes a sandboxed frame completely (no rAF, timers at ~1 Hz) once it is fully scrolled
//     out of view, so the chat never auto-scrolls a widget the user is playing off screen.
//  2. Keyboard with the frame focused: a click inside the frame moves focus into it and it gets real key events.
//  3. Keyboard with focus elsewhere in the panel: key events never cross frame boundaries, so the panel forwards
//     them with postMessage and the bridge script injected into every widget (WIDGET_BRIDGE) re-dispatches them
//     as KeyboardEvents. Widgets therefore just listen for keydown/keyup as they would on a normal page.
//  4. Pointer lock: the frame is sandboxed with allow-pointer-lock and allow="pointer-lock", so a widget may call
//     canvas.requestPointerLock() from its own click to capture the mouse (Esc releases). Never automatic.
// A widget card is built once per tool call. Moving an iframe reloads it, so a card that is on screen is never
// moved or rebuilt: the message around it is refreshed in place (refreshMessage) instead.
const liveWidgets = new Set();      // frame elements currently in the document
const widgetCards = new Map();      // `${convId}:${toolCallId}` → { card, frame, grow }
let activeWidget = null;            // last frame the user clicked or focused: where keyboard events go
let activeWidgetAt = 0;
const SCROLL_KEYS = /^(ArrowUp|ArrowDown|ArrowLeft|ArrowRight|PageUp|PageDown|Home|End| )$/;
const FKEY = /^F\d{1,2}$/;

const WIDGET_BRIDGE = `<script>(function(){var fire=function(m){var k={key:m.key,code:m.code||'',keyCode:m.keyCode||0,which:m.keyCode||0,charCode:m.charCode||0,ctrlKey:!!m.ctrlKey,shiftKey:!!m.shiftKey,altKey:!!m.altKey,metaKey:!!m.metaKey,repeat:!!m.repeat,bubbles:true,cancelable:true};(document.activeElement||document.body||document.documentElement).dispatchEvent(new KeyboardEvent(m.type==='keyup'?'keyup':'keydown',k));};addEventListener('message',function(ev){var m=ev.data;if(!m||m.__wally!=='widget-key')return;fire(m);});})();</script>`;

/** Append the keyboard bridge as the last element of the body (after any charset meta, so encoding is unaffected). */
function withBridge(html) {
  const m = /<\/body\s*>/i.exec(html);
  return m ? html.slice(0, m.index) + WIDGET_BRIDGE + html.slice(m.index) : html + WIDGET_BRIDGE;
}

function killWidgetFrame(frame) {
  liveWidgets.delete(frame);
  if (activeWidget === frame) activeWidget = null;
  const w = [...widgetCards.values()].find((x) => x.frame === frame);
  if (w?.grow) removeEventListener('message', w.grow);
  try { frame.contentWindow?.close(); } catch {}
  frame.srcdoc = '';
  frame.remove();
}

/** Drop the live frames of conversations other than the one being shown. */
function disposeOtherWidgetConvs() {
  for (const [key, w] of widgetCards) {
    if (key.startsWith(`${S.conv.id}:`)) continue;
    killWidgetFrame(w.frame);
    widgetCards.delete(key);
  }
}

function nearestWidget() {
  let best = null, bestDist = Infinity;
  for (const f of liveWidgets) {
    const r = f.getBoundingClientRect();
    if (r.width < 1 || r.bottom <= 0 || r.top >= innerHeight) continue;
    const dist = Math.abs((r.top + r.bottom) / 2 - innerHeight / 2);
    if (dist < bestDist) { bestDist = dist; best = f; }
  }
  return best;
}

/** The frame keyboard events are forwarded to: the widget the user is playing, else the one nearest the panel centre. */
function keyTarget() {
  const f = activeWidget;
  if (f?.isConnected && (document.activeElement === f || Date.now() - activeWidgetAt < 30000)) return f;
  return nearestWidget();
}

/** True while the user is interacting with a widget that is on screen; the chat then stops auto-scrolling. */
const playingWidget = () => {
  const f = activeWidget;
  if (!f?.isConnected) return false;
  if (document.activeElement === f) return true;
  if (Date.now() - activeWidgetAt >= 15000) return false;
  const r = f.getBoundingClientRect();
  return r.bottom > 0 && r.top < innerHeight;
};

for (const type of ['keydown', 'keyup']) {
  document.addEventListener(type, (e) => {
    // Never steal keys from the composer, panel controls, or browser and app shortcuts.
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName))) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.key === 'Tab' || FKEY.test(e.key)) return;
    const f = keyTarget();
    if (!f) return;
    // Arrows, Space and Page keys steer the widget instead of scrolling the chat.
    if (type === 'keydown' && SCROLL_KEYS.test(e.key)) e.preventDefault();
    f.contentWindow?.postMessage({
      __wally: 'widget-key', type, key: e.key, code: e.code, keyCode: e.keyCode, charCode: e.charCode,
      ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, repeat: e.repeat,
    }, '*');
  }, true);
}

function widgetNode(m) {
  const key = `${S.conv.id}:${m.tool_call_id}`;
  const live = widgetCards.get(key);
  if (live?.card.isConnected) { liveWidgets.add(live.frame); return h('div', { class: 'widget-slot' }); } // the live card stays exactly where it is
  if (live) { killWidgetFrame(live.frame); widgetCards.delete(key); } // its message was redrawn elsewhere (view switch): start over
  const card = h('div', { class: `widget${openCards.has(`w:${m.tool_call_id}`) ? ' open' : ''}` });
  // allow-pointer-lock (sandbox flag) + allow="pointer-lock" let a widget call requestPointerLock() from a click of
  // its own, so games can capture relative mouse movement instead of the cursor leaving the frame. Opt-in per widget.
  const frame = h('iframe', { class: 'widget-frame', sandbox: 'allow-scripts allow-pointer-lock', allow: 'autoplay; pointer-lock', style: 'width:100%;height:420px;border:0;display:block' });
  frame.srcdoc = withBridge(m.html);
  const markActive = () => { activeWidget = frame; activeWidgetAt = Date.now(); };
  frame.addEventListener('pointerdown', markActive); // mouse events over a frame also reach the frame element here
  frame.addEventListener('focus', markActive);
  let autoSized = false;
  // Let the widget grow to fit its content (it reports via postMessage); clamp to the panel.
  const grow = (e) => {
    const d = e.data;
    if (!d || e.source !== frame.contentWindow) return;
    if (d.__wally === 'widget-height') {
      const height = Math.max(160, Math.min(640, Number(d.h) || 0));
      if (height) { frame.style.height = `${height}px`; autoSized = true; }
    }
  };
  frame.addEventListener('load', () => {
    liveWidgets.add(frame);
    const disconnect = new MutationObserver(() => {
      if (!frame.isConnected) { liveWidgets.delete(frame); disconnect.disconnect(); }
    });
    disconnect.observe(document.body, { childList: true, subtree: true });
    addEventListener('message', grow);
    setTimeout(() => {
      if (autoSized || !frame.contentWindow) return;
      try {
        const height = frame.contentDocument?.documentElement?.scrollHeight;
        if (height) frame.style.height = `${Math.max(160, Math.min(640, height))}px`;
      } catch { /* opaque origin: keep the default height */ }
    }, 2500);
  });
  widgetCards.set(key, { card, frame, grow });
  card.append(
    h('div', { class: 'widget-bar' },
      h('span', { class: 'widget-ico' }, '◨'),
      h('span', { class: 'widget-title' }, m.title || 'Widget'),
      h('button', { class: 'link', title: 'Show the widget’s source', onclick: () => {
        card.classList.toggle('open');
        card.classList.contains('open') ? openCards.add(`w:${m.tool_call_id}`) : openCards.delete(`w:${m.tool_call_id}`);
      } }, 'Source'),
      h('button', { class: 'link', title: 'Open in its own tab', onclick: () => {
        // A data: URL loads in any tab; a blob: URL made inside this sandboxed frame is opaque-origin and cannot.
        chrome.tabs.create({ url: `data:text/html;charset=utf-8,${encodeURIComponent(m.html)}` });
      } }, 'Open ↗')),
    frame,
    h('pre', { class: 'widget-src' }, m.html));
  return card;
}

/** Refresh what a message shows around its widget(s) without touching the live cards (moving an iframe reloads it). */
function refreshMessage(old, m) {
  const fresh = msgNode(m); // live widgets come back as .widget-slot placeholders
  for (const el of [...old.children]) if (!el.classList.contains('widget')) el.remove();
  const first = old.firstChild;
  for (const el of [...fresh.children]) if (!el.classList.contains('widget-slot')) old.insertBefore(el, first);
  old.className = fresh.className;
  return old;
}

function msgNode(m) {
  if (m.role === 'user') {
    if (Array.isArray(m.content)) {
      const text = m.content.find((p) => p.type === 'text')?.text;
      const shots = m.content.filter((p) => p.type === 'image_url');
      return h('div', { class: 'msg shots' },
        text && h('div', { class: 'msg user', style: 'margin-bottom:6px' }, text),
        shots.map((p) => h('img', { src: p.image_url.url, alt: 'Attachment', onclick: (e) => e.target.classList.toggle('big') })));
    }
    return h('div', { class: 'msg user' }, m.content);
  }
  const results = new Map(S.conv.messages.filter((x) => x.role === 'tool').map((x) => [x.tool_call_id, x]));
  const meta = [];
  if (m._usage) meta.push(`${fmtNum(m._usage.prompt_tokens || 0)} in / ${fmtNum(m._usage.completion_tokens || 0)} out`);
  if (m._ms) meta.push(fmtMs(m._ms));
  const widgets = [];
  const card = h('div', { class: `msg assistant${m._live ? ' live' : ''}` },
    m._reasoning && h('details', { class: 'reasoning', open: expanded.has(m), ontoggle: (e) => {
      if (e.target.isConnected) expanded[e.target.open ? 'add' : 'delete'](m);
    } }, h('summary', null, 'Thinking'), h('div', null, m._reasoning)),
    m.content && h('div', { class: 'md', html: md(m.content) }),
    (m.tool_calls || []).map((c) => {
      const r = results.get(c.id);
      // Widget calls render as live widget cards instead of code tool cards.
      if (r?._widget) { widgets.push(widgetNode(r)); return null; }
      return toolCard(c, r);
    }),
    m._error && h('div', { class: 'error' }, m._error,
      !S.run && m === S.conv.messages.at(-1) && h('button', { class: 'retry', onclick: () => {
        if (S.run || S.conv.messages.at(-1) !== m) return;
        S.conv.messages.pop();
        card.remove();
        withRun((run) => run.loop(), true);
      } }, 'Retry')),
    m._live && !m.content && !m.tool_calls && h('div', { class: 'typing' }, h('i'), h('i'), h('i')),
    meta.length > 0 && !m.tool_calls && h('div', { class: 'meta' }, meta.join(' · ')));
  card.append(...widgets);
  return card;
}

const nearBottom = () => view.scrollHeight - view.scrollTop - view.clientHeight < 80;
const toBottom = () => { view.scrollTop = view.scrollHeight; };

function putMsg(m) {
  if (current !== 'chat' || !msgsEl) return;
  if (m.role === 'tool') {
    m = S.conv.messages.find((x) => x.tool_calls?.some((c) => c.id === m.tool_call_id));
    if (!m) return;
  }
  const stick = nearBottom() && !playingWidget(); // never scroll a game the user is playing off screen
  msgsEl.querySelector('.welcome')?.remove();
  const old = nodeOf.get(m);
  if (old?.isConnected && old.querySelector('.widget')) { // keep the node, and the live frames inside it, in place
    refreshMessage(old, m);
    if (stick) toBottom();
    return;
  }
  // Keep the actual disclosure and dot animation alive across streamed deltas.
  if (old?.isConnected && old.classList.contains('live') && m._live) {
    let reasoning = old.querySelector('.reasoning');
    if (m._reasoning && !reasoning) {
      reasoning = msgNode(m).querySelector('.reasoning');
      old.prepend(reasoning);
    }
    if (reasoning) reasoning.querySelector('div').textContent = m._reasoning;
    if (m.content) {
      old.querySelector('.typing')?.remove();
      let body = old.querySelector('.md');
      if (!body) { body = h('div', { class: 'md' }); old.append(body); }
      body.innerHTML = md(m.content);
    }
    if (m.tool_calls) {
      old.querySelector('.typing')?.remove();
      const cards = old.querySelectorAll('.tool');
      m.tool_calls.forEach((call, i) => {
        if (cards[i]) cards[i].replaceWith(toolCard(call));
        else old.append(toolCard(call));
      });
    }
    if (stick) toBottom();
    return;
  }
  const node = msgNode(m);
  if (old?.isConnected) {
    // Kill the old node's live frames first: a replaced node would leave running games
    // orphaned but still posting messages — a ghost that keeps overwriting the new card.
    for (const f of old.querySelectorAll('iframe')) killWidgetFrame(f);
    old.replaceWith(node);
  } else msgsEl.insertBefore(node, msgsEl.querySelector('.approval'));
  nodeOf.set(m, node);
  if (stick) toBottom();
}

function putLive(run) {
  if (run.frame) return;
  run.frame = requestAnimationFrame(() => {
    run.frame = null;
    if (S.run === run && run.live) putMsg(run.live);
  });
}

function renderChat() {
  // Messages that already show widgets keep their nodes (and so their live frames) when the same
  // conversation is redrawn; only when the chat is rebuilt from scratch are widgets reloaded.
  const reuse = msgsEl?.isConnected && msgsEl.dataset.conv === S.conv.id;
  if (!reuse) {
    disposeOtherWidgetConvs();
    msgsEl = h('div', { class: 'msgs' });
    msgsEl.dataset.conv = S.conv.id;
    view.replaceChildren(msgsEl);
  }
  msgsEl.querySelector('.welcome')?.remove();
  if (!S.run?.live) msgsEl.querySelector('.msg.live')?.remove();
  if (!S.conv.messages.length) msgsEl.append(welcome());
  for (const m of S.conv.messages) {
    if (m.role === 'tool') continue;
    const old = nodeOf.get(m);
    const node = old?.isConnected && old.querySelector('.widget') ? refreshMessage(old, m) : msgNode(m);
    if (old?.isConnected) { if (node !== old) old.replaceWith(node); }
    else msgsEl.insertBefore(node, msgsEl.querySelector('.approval'));
    nodeOf.set(m, node);
  }
  if (S.run?.live) putMsg(S.run.live);
  if (S.run?.approval) msgsEl.append(S.run.approval.el);
  if (!playingWidget()) toBottom();
}

// ---------- approvals ----------
function approve(run, { name, args, tool }) {
  return new Promise((resolve) => {
    const answer = (a) => { el.remove(); run.approval = null; run.ui.changed(); resolve(a); };
    let { code, ...rest } = args || {};
    if (name === 'code_edit') { const eds = Array.isArray(rest.edits) && rest.edits.length ? rest.edits : [rest]; code = `${rest.path}\n${eds.map((e) => `${String(e?.old_text ?? '').split('\n').map((l) => `- ${l}`).join('\n')}\n${String(e?.new_text ?? '').split('\n').map((l) => `+ ${l}`).join('\n')}`).join('\n@@\n')}`; rest = {}; }
    if (name === 'code_write') { code = `${rest.path}\n${rest.content}`; rest = {}; }
    const el = h('div', { class: 'approval' },
      h('div', { class: 'ahead' }, 'Allow ', h('b', null, name), '?'),
      h('div', { class: 'muted small' }, tool.risk === 'tab' ? 'Requested access outside normal background work. Check the target before allowing.' : tool.risk === 'self' ? 'Changes this app’s own code. Review it before allowing.' : tool.risk === 'code' ? 'Runs code in your browser.' : tool.risk === 'mcp' ? 'Calls an external MCP server.' : 'Acts in your browser.'),
      code != null && h('pre', null, String(code)),
      Object.keys(rest).length > 0 && h('pre', null, JSON.stringify(rest, null, 2)),
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: () => answer('once') }, 'Allow once'),
        tool.risk !== 'self' && tool.risk !== 'tab' && h('button', { onclick: () => answer('always') }, 'Always in this chat'),
        h('button', { class: 'danger', onclick: () => answer('deny') }, 'Deny')));
    run.approval = { el, deny: () => answer('deny') };
    run.ui.changed();
    if (S.run !== run) return;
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
    search: (e) => ['Search reader · ' + e.engine, [
      e.pageMs != null && 'Page ' + fmtMs(e.pageMs),
      e.usage?.prompt_tokens != null ? e.usage.prompt_tokens + ' input tokens' : e.inputChars && e.inputChars + ' input characters',
      e.usage?.completion_tokens != null && e.usage.completion_tokens + ' output tokens',
      e.fallback && 'Using page order · ' + e.fallback,
    ].filter(Boolean).join(' · ')],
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
  document.body.classList.toggle('font-scope', name === 'chat' || name === 'trajectory');
  view.scrollTop = 0;
  if (name === 'chat') renderChat();
  else if (name === 'trajectory') renderTrajectory();
  else if (name === 'widgets') renderWidgets(view, { liveWidgets, withBridge, killWidgetFrame });
  else if (name === 'skills') renderSkills(view);
  else if (name === 'memory') renderMemory(view);
  else renderSettings(view, { onChange: paintModel });
}

function paintModel() {
  const { providerId, model } = S.run?.selection || S.settings.current;
  const p = providerById(providerId);
  $('btn-model').textContent = model ? `${p?.name || '?'} · ${model}` : 'Choose a model';
}

function paintHeader() {
  $('conv-title').textContent = S.conv.messages.length ? S.conv.title : 'New chat';
  const run = S.run;
  const running = !!run;
  paintModel();
  $('btn-model').disabled = running;
  document.body.classList.toggle('paused', !!run?.paused);
  const waiting = [...S.runs.values()].filter((r) => r !== run && r.approval).length;
  $('btn-history').textContent = waiting ? '☰ ' + waiting + '!' : '☰';
  $('btn-history').title = waiting ? waiting + ' chats need approval' : 'Conversations';
  $('btn-pause').hidden = !running;
  $('btn-pause').textContent = run?.paused ? 'Resume' : 'Pause';
  $('btn-steer').hidden = $('btn-queue').hidden = !running || (!input.value.trim() && !attachments.length);
  const queue = run?.queue || held.get(S.conv.id) || [];
  const steers = run?.steers || [];
  $('pending').replaceChildren(...[...steers, ...queue].map((item) =>
    h('div', null, (steers.includes(item) ? 'Steer · ' : run ? 'Queued · ' : 'Held for retry · ') + item.text.slice(0, 72),
      h('button', { onclick: () => {
        const list = steers.includes(item) ? steers : queue;
        if (list.includes(item)) list.splice(list.indexOf(item), 1);
        paintHeader();
      } }, 'Remove'))));
  if (!$('drawer').hidden) paintDrawer();
  $('btn-send').textContent = running ? 'Stop' : 'Send';
  $('btn-send').classList.toggle('danger', running);
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

/** Run the agent (fn receives the AgentRun) with the UI wired up. */
async function withRun(fn, retry = false) {
  const conv = S.conv;
  const run = new AgentRun(conv, {
    onMessage: (m) => { if (S.conv === conv) putMsg(m); },
    onUpdate: () => { if (S.conv === conv) putLive(run); },
    approve: (req) => approve(run, req),
    changed: paintHeader,
    onNotice: (t) => toast(conv.title + ' · ' + t, 'error'),
  });
  if (retry) {
    run.queue = held.get(conv.id) || [];
    held.delete(conv.id);
  }
  S.runs.set(conv.id, run);
  paintHeader();
  try {
    await fn(run);
    while (!run.ac.signal.aborted && (run.steers.length || run.queue.length)) {
      if (conv.messages.at(-1)?._error) {
        held.set(conv.id, [...run.steers, ...run.queue]);
        break;
      }
      await run.checkpoint();
      const item = run.steers.shift() || run.queue.shift();
      if (!item) break;
      run.finished = false;
      await run.run(item.text, item.shots);
    }
  } catch (e) {
    if (!run.ac.signal.aborted) toast(conv.title + ' · ' + e.message, 'error');
  } finally {
    S.runs.delete(conv.id);
    paintHeader();
    if (S.conv === conv) {
      if (current === 'chat') renderChat(); else if (current === 'trajectory') renderTrajectory();
    }
  }
}

function send(mode) {
  if (S.run && !mode) { S.run.stop(); return; }
  const text = input.value.trim() || (attachments.length ? '(see attached images)' : '');
  if (!text) return;
  if (!S.run && !S.settings.current.model) { toast('Choose a model first', 'error'); openModelPicker(paintModel); return; }
  if (!S.run && held.get(S.conv.id)?.length) {
    toast('Retry the failed request or remove held messages before sending.', 'error');
    return;
  }
  const shots = attachments;
  input.value = '';
  attachments = [];
  paintAttachments();
  autosize();
  rememberSession();
  if (S.run) {
    if (mode === 'steers') S.run.steer({ text, shots });
    else S.run.queue.push({ text, shots });
    paintHeader();
  } else withRun((run) => run.run(text, shots));
}

// Drag & drop and paste images into the chat.
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
document.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); if (++dragDepth === 1) document.body.classList.add('dragging'); });
document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener('dragleave', (e) => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
document.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  addFiles(e.dataTransfer.files);
});
input.addEventListener('paste', (e) => {
  const imgs = [...(e.clipboardData?.items || [])].filter((it) => it.type.startsWith('image/')).map((it) => it.getAsFile()).filter(Boolean);
  if (imgs.length) { e.preventDefault(); addFiles(imgs); }
});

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

function openConv(conv) {
  if (input.value || attachments.length) drafts.set(S.conv.id, {
    text: input.value, attachments, unsent: S.conv.messages.length ? null : S.conv,
    selection: { ...S.settings.current },
  });
  else drafts.delete(S.conv.id);
  S.conv = conv;
  if (conv.providerId && providerById(conv.providerId) && conv.model) {
    S.settings.current = { providerId: conv.providerId, model: conv.model };
  }
  const draft = drafts.get(conv.id);
  if (draft?.unsent && providerById(draft.selection.providerId)) S.settings.current = draft.selection;
  drafts.delete(conv.id);
  input.value = draft?.text || '';
  attachments = draft?.attachments || [];
  paintAttachments();
  autosize();
  conv.trajectory ||= [];
  conv.usage ||= { prompt: 0, completion: 0 };
  paintHeader();
  show(current === 'trajectory' ? 'trajectory' : 'chat');
  rememberSession();
}

// ---------- drawer ----------
function paintDrawer() {
  const q = $('drawer-search').value.trim().toLowerCase();
  const active = [...S.runs.values()].map((r) => r.conv);
  const unsent = [...drafts.values()].filter((d) => d.unsent).map((d) => ({
    ...d.unsent, title: d.text.trim().slice(0, 70) || 'Image attachment', draft: true,
  }));
  const items = [...active, ...unsent, ...S.index.filter((c) => !S.runs.has(c.id))].filter((c) => !q || c.title.toLowerCase().includes(q));
  $('drawer-list').replaceChildren(
    ...items.map((c) => h('div', { class: `conv${c.id === S.conv.id ? ' on' : ''}`, onclick: async () => {
      const conv = drafts.get(c.id)?.unsent || S.runs.get(c.id)?.conv || (S.conv.id === c.id ? S.conv : await loadConv(c.id));
      if (!conv) { toast('Conversation file is missing', 'error'); return; }
      $('drawer').hidden = true;
      openConv(conv);
    } },
    h('div', { class: 'ctitle' }, c.title),
    h('div', { class: 'csub' }, c.draft ? 'Draft · ' : S.runs.has(c.id) ? (S.runs.get(c.id).approval ? 'Approval needed · ' : S.runs.get(c.id).paused ? 'Paused · ' : 'Running · ') : '', `${fmtTime(c.updatedAt)}${c.model ? ` · ${c.model}` : ''}`),
    h('button', { class: 'icon del', disabled: S.runs.has(c.id), title: 'Delete', onclick: async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete “${c.title}”?`)) return;
      if (!c.draft) await deleteConv(c.id);
      if (c.id === S.conv.id) openConv(newConv());
      drafts.delete(c.id);
      held.delete(c.id);
      paintDrawer();
    } }, '🗑'))),
    ...(items.length ? [] : [h('p', { class: 'muted pad' }, q ? 'No matches.' : 'No conversations yet.')]));
}

// ---------- composer attachments ----------
const attachRow = h('div', { class: 'attach-row', hidden: true });
let attachments = []; // data URLs
$('composer').querySelector('.row').before(attachRow);

function paintAttachments() {
  paintHeader();
  attachRow.hidden = !attachments.length;
  attachRow.replaceChildren(...attachments.map((url, i) =>
    h('span', { class: 'attach' },
      h('img', { src: url, alt: `Attachment ${i + 1}`, title: 'Click to remove', onclick: () => { attachments.splice(i, 1); paintAttachments(); } }))));
}

async function addFiles(files) {
  const imgs = [...files].filter((f) => f.type.startsWith('image/'));
  if (!imgs.length) { toast('Only image files can be attached.', 'error'); return; }
  if (attachments.length + imgs.length > 4) { toast('Up to 4 images per message.', 'error'); return; }
  const target = attachments;
  for (const f of imgs) {
    try { target.push(await fileToDataURL(f)); }
    catch { toast(`Could not read ${f.name}`, 'error'); }
  }
  paintAttachments();
}

// ---------- boot ----------
async function boot() {
  await loadSettings();
  await loadIndex();
  S.conv = newConv();
  await seedBuiltinSkills();
  syncWebMcpShim().catch(() => {});
  applyFont(S.settings.font || 'default'); // restore the saved conversation-view font

  $('tabs').addEventListener('click', (e) => { if (e.target.dataset.view) { show(e.target.dataset.view); rememberSession(); } });
  $('btn-new').addEventListener('click', () => { openConv(newConv()); show('chat'); input.focus(); });
  $('btn-history').addEventListener('click', () => { $('drawer').hidden = false; paintDrawer(); $('drawer-search').focus(); });
  $('btn-drawer-close').addEventListener('click', () => { $('drawer').hidden = true; });
  $('drawer').addEventListener('mousedown', (e) => { if (e.target === $('drawer')) $('drawer').hidden = true; });
  $('drawer-search').addEventListener('input', paintDrawer);
  $('btn-model').addEventListener('click', () => openModelPicker(paintModel));
  $('btn-send').addEventListener('click', () => send());
  $('btn-steer').addEventListener('click', () => send('steers'));
  $('btn-queue').addEventListener('click', () => send('queue'));
  $('btn-pause').addEventListener('click', () => S.run?.setPaused(!S.run.paused));
  input.addEventListener('input', () => { paintHeader(); autosize(); rememberSession(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(S.run ? 'queue' : null); }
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
