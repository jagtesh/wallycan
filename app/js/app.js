// Side panel shell: chat, conversation drawer, trajectory view, view switching.
import { h, md, toast, download, fileToDataURL, fmtTime, fmtMs, fmtNum, ask, glide, empty, copyButton } from './dom.js';
import { icon, logo, fillIcons } from './icons.js';
import { describe, outcome, argPreview } from './activity.js';
import { S, loadSettings, loadIndex, newConv, loadConv, deleteConv, providerById, seedBuiltinSkills, loadSession, saveSession } from './state.js';
import { AgentRun } from './agent.js';
import { openModelPicker } from './modelpicker.js';
import { cachedModels } from './providers.js';
import { renderSettings, syncWebMcpShim } from './settings.js';
import { applyFont } from './fonts.js';
import { renderSkills } from './skills.js';
import { renderMemory } from './memory.js';
import { renderWidgets } from './widgetgallery.js';
import { groupSteps } from './steps.js';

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
  ['page', 'Summarize the page I am looking at'],
  ['tabs', 'Group my open tabs by topic and name the groups'],
  ['copy', 'Find and close duplicate tabs (tell me which first)'],
  ['memory', 'What do you remember about me?'],
];

/** The two things a new install needs before the first message. Gone once a model is chosen. */
function setupCard() {
  const card = h('div', { class: 'card setup' });
  const step = (n, done, title, text, button) => h('li', { class: done ? 'done' : '' },
    h('span', { class: 'n' }, done ? icon('check') : String(n)),
    h('div', null, h('b', null, title), h('div', { class: 'small muted' }, text)),
    button);
  const paint = (connected) => card.replaceChildren(
    h('ol', null,
      step(1, connected, 'Connect a provider', 'OpenRouter, a local server, or any OpenAI-compatible API.',
        h('button', { class: connected ? '' : 'primary', onclick: () => show('settings') }, connected ? 'Edit' : 'Connect')),
      step(2, false, 'Choose a model', 'It needs to support streaming and tool calls.',
        h('button', { class: connected ? 'primary' : '', onclick: () => openModelPicker(modelPicked) }, 'Choose'))),
    h('p', { class: 'small muted' }, 'Your model receives chat messages and tool results.'));
  paint(false);
  // Connected means a saved key, or a server that has already returned its model list.
  Promise.all(S.settings.providers.map((p) => (p.type === 'openrouter' ? p.apiKey : p.apiKey || cachedModels(p))))
    .then((found) => { if (found.some(Boolean)) paint(true); }).catch(() => {});
  return card;
}

function welcome() {
  return h('div', { class: 'welcome' },
    logo(),
    h('h2', null, 'What should we do?'),
    h('p', { class: 'muted' }, 'WallyCan works in this browser: it can read pages, click and type, manage tabs, and save what it learns as skills.'),
    !S.settings.current.model && setupCard(),
    h('div', { class: 'suggest' }, SUGGESTIONS.map(([name, s]) => h('button', { onclick: () => ask(s) }, icon(name), h('span', null, s)))));
}

/** Arguments as readable rows. Nothing is shortened: approvals rely on seeing all of it. */
const argList = (args) => Object.keys(args).length > 0 && h('dl', { class: 'args' }, Object.entries(args).map(([k, v]) =>
  [h('dt', null, k), h('dd', null, typeof v === 'string' ? v : JSON.stringify(v, null, 2))]));

function toolCard(call, result) {
  let args = {};
  try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = call.function.arguments; }
  const { code, ...rest } = typeof args === 'object' && args ? args : { raw: args };
  const state = !result ? 'run' : result._error ? 'err' : 'ok';
  const { icon: name, title, doing } = describe(call.function.name);
  const why = outcome(result);
  return h('details', {
    class: `tool ${state}`,
    open: openCards.has(call.id),
    ontoggle: (e) => (e.target.open ? openCards.add(call.id) : openCards.delete(call.id)),
  },
  h('summary', null,
    h('span', { class: 'dot' }, icon(name)),
    h('span', { class: 'tname' }, result ? title : doing),
    h('span', { class: 'targs' }, argPreview(call.function.arguments)),
    why && h('span', { class: 'tag' }, why),
    result?._ms != null && !why && h('span', { class: 'tms' }, fmtMs(result._ms)),
    icon('chevron', 'chev')),
  h('div', { class: 'tbody' },
    h('code', { class: 'tid' }, call.function.name),
    code != null && h('pre', null, String(code)),
    argList(rest),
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
      icon('widget', 'widget-ico'),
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

function mdNode(m) {
  const el = h('div', { class: 'md', html: md(m.content) });
  if (!m._live) for (const pre of el.querySelectorAll('pre')) {
    const box = h('div', { class: 'code' });
    pre.replaceWith(box);
    box.append(pre, copyButton('Copy code', () => pre.textContent));
  }
  return el;
}

function msgNode(m) {
  if (m.role === 'user') {
    if (Array.isArray(m.content)) {
      const text = m.content.find((p) => p.type === 'text')?.text;
      const shots = m.content.filter((p) => p.type === 'image_url');
      return h('div', { class: 'msg shots' },
        text && !m._synthetic && h('div', { class: 'msg user', style: 'margin-bottom:6px' }, text),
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
    } }, h('summary', null, icon('chevron', 'chev'), 'Thinking'), h('div', null, m._reasoning)),
    m.content && mdNode(m),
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
      } }, icon('retry'), 'Retry')),
    m._live && !m.content && !m.tool_calls && h('div', { class: 'typing' }, h('i'), h('i'), h('i')),
    !m._live && !m.tool_calls && (m.content || meta.length > 0) && h('div', { class: 'meta' },
      m.content && copyButton('Copy reply', () => m.content), meta.join(' · ')));
  card.append(...widgets);
  return card;
}

const nearBottom = () => view.scrollHeight - view.scrollTop - view.clientHeight < 80;
const toBottom = () => { view.scrollTop = view.scrollHeight; };
const paintLatest = () => { $('latest').hidden = current !== 'chat' || nearBottom(); };

// ---------- collapsed steps ----------
// Past MAX_STEPS, a run of tool calls folds into one line with a live count and the latest call.
// Messages are hidden in place, never moved: moving a widget's iframe would reload it.
const MAX_STEPS = 4;
const stepBars = new WeakMap(); // first message of a group → { el, open }

function stepBar(group) {
  let bar = stepBars.get(group.items[0]);
  if (bar) return bar;
  // Someone reading a call's details when the list grows past the limit keeps the list open.
  bar = { open: group.calls.some(({ call }) => openCards.has(call.id)) };
  bar.el = h('button', { class: 'steps', onclick: () => {
    bar.open = !bar.open;
    syncSteps();
    bar.el.scrollIntoView({ block: 'nearest' });
    paintLatest();
  } },
  h('span', { class: 'dot' }),
  h('span', { class: 'st-main' },
    h('span', { class: 'st-top' }, h('b'), h('span', { class: 'tag' }), h('span', { class: 'tms' })),
    h('span', { class: 'st-now' }, h('span', { class: 'st-title' }), h('span', { class: 'targs' }))),
  icon('chevron', 'chev'));
  stepBars.set(group.items[0], bar);
  return bar;
}

function paintStepBar({ el, open }, group, running) {
  const { calls, items, total } = group;
  const pending = running && calls.find((c) => !c.result);
  const { call, result } = pending || calls.at(-1);
  const { icon: name, doing, title } = describe(call.function.name);
  const failed = calls.filter((c) => outcome(c.result) === 'Failed').length;
  const ms = calls.reduce((n, c) => n + (c.result?._ms || 0), 0) + items.reduce((n, m) => n + (m._ms || 0), 0);
  el.classList.toggle('run', running);
  el.setAttribute('aria-expanded', String(open));
  el.title = open ? 'Hide the steps' : 'Show every step';
  const dot = el.querySelector('.dot');
  if (dot.dataset.icon !== name) { dot.dataset.icon = name; dot.replaceChildren(icon(name)); }
  const put = (q, text) => { const n = el.querySelector(q); if (n.textContent !== text) n.textContent = text; n.hidden = !text; };
  put('b', `${total} tool calls`);
  put('.tag', failed ? `${failed} failed` : '');
  put('.tms', running || !ms ? '' : fmtMs(ms));
  put('.st-title', result ? title : doing);
  put('.targs', argPreview(call.function.arguments));
}

/** Fold or unfold every group on screen to match its size and what the user chose. */
function syncSteps() {
  const run = S.run;
  const messages = run?.live ? [...S.conv.messages, run.live] : S.conv.messages;
  const groups = groupSteps(messages);
  const focused = document.activeElement;
  const used = new Set();
  for (const g of groups) {
    const nodes = g.items.map((m) => nodeOf.get(m)).filter((n) => n?.isConnected);
    const first = nodes[0]?.querySelector(':scope > .tool');
    const big = g.calls.length > MAX_STEPS && nodes.length > 0;
    const bar = big && stepBar(g);
    const fold = big && !bar.open;
    if (big) {
      used.add(bar.el);
      // Still going: no call after this group has been answered with text yet.
      paintStepBar(bar, g, !!run && g === groups.at(-1) && !(messages.at(-1).role === 'assistant' && !messages.at(-1).tool_calls && messages.at(-1).content));
      if (first) { if (bar.el.nextSibling !== first) first.before(bar.el); }
      else if (bar.el.parentNode !== nodes[0]) nodes[0].append(bar.el);
    }
    nodes.forEach((node, i) => {
      // The opening remark says what the steps are for, so it stays.
      for (const el of node.children) if (el.matches('.tool') || (i && el.matches('.md, .reasoning'))) el.classList.toggle('folded', fold);
      node.classList.toggle('folded', fold && i > 0 && !node.querySelector(':scope > :is(.widget, .error)'));
    });
  }
  for (const el of msgsEl.querySelectorAll('.steps')) if (!used.has(el)) el.remove();
  if (focused?.matches?.('.steps') && focused.isConnected) focused.focus({ preventScroll: true }); // re-inserting it drops focus
}

function putMsg(m) {
  if (current !== 'chat' || !msgsEl) return;
  const stick = nearBottom() && !playingWidget(); // never scroll a game the user is playing off screen
  drawMsg(m);
  syncSteps();
  if (stick) toBottom();
}

function drawMsg(m) {
  if (m.role === 'tool') {
    m = S.conv.messages.find((x) => x.tool_calls?.some((c) => c.id === m.tool_call_id));
    if (!m) return;
  }
  msgsEl.querySelector('.welcome')?.remove();
  const old = nodeOf.get(m);
  if (old?.isConnected && old.querySelector('.widget')) { // keep the node, and the live frames inside it, in place
    refreshMessage(old, m);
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
    return;
  }
  const node = msgNode(m);
  if (old?.isConnected) {
    // Kill the old node's live frames first: a replaced node would leave running games
    // orphaned but still posting messages — a ghost that keeps overwriting the new card.
    for (const f of old.querySelectorAll('iframe')) killWidgetFrame(f);
    old.replaceWith(node);
  } else {
    if (m.role === 'user') node.classList.add('enter');
    msgsEl.insertBefore(node, msgsEl.querySelector('.approval'));
  }
  nodeOf.set(m, node);
}

function putLive(run) {
  if (run.frame) return;
  run.frame = requestAnimationFrame(() => {
    run.frame = null;
    if (S.run === run && run.live) { putMsg(run.live); paintStatus(); paintLatest(); }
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
  if (S.run?.live) drawMsg(S.run.live);
  syncSteps();
  if (S.run?.approval) msgsEl.append(S.run.approval.el);
  if (!playingWidget()) toBottom();
  paintLatest();
}

// ---------- live status ----------
// One line above the composer that says what the running chat is doing, for how long.
const fmtClock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

function runState(run) {
  if (run.approval) return ['ask', 'Waiting for your approval'];
  if (run.paused) return ['paused', 'Paused'];
  const answered = new Set(run.conv.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
  const call = !run.live && run.conv.messages.findLast((m) => m.tool_calls)?.tool_calls.find((c) => !answered.has(c.id));
  if (call) {
    const what = argPreview(call.function.arguments);
    return ['work', describe(call.function.name).doing + (what ? ` · ${what}` : '')];
  }
  return ['work', run.live?.content ? 'Writing' : 'Thinking'];
}

function paintStatus() {
  const run = S.run;
  const el = $('status');
  el.hidden = !run;
  if (!run) return;
  const [state, text] = runState(run);
  el.className = state;
  const label = el.querySelector('.s-text');
  if (label.textContent !== text) label.textContent = label.title = text; // announced once per change
  const actions = run.conv.messages.slice(run.from).filter((m) => m.role === 'tool').length;
  el.querySelector('.s-meta').textContent = `${actions ? `${actions} tool call${actions === 1 ? '' : 's'} · ` : ''}${fmtClock(Date.now() - run.startedAt)}`;
}
setInterval(() => { if (S.run) paintStatus(); }, 1000);

// ---------- approvals ----------
function approve(run, { name, args, tool }) {
  return new Promise((resolve) => {
    const answer = (a) => { el.remove(); run.approval = null; run.ui.changed(); resolve(a); };
    let { code, ...rest } = args || {};
    if (name === 'code_edit') { const eds = Array.isArray(rest.edits) && rest.edits.length ? rest.edits : [rest]; code = `${rest.path}\n${eds.map((e) => `${String(e?.old_text ?? '').split('\n').map((l) => `- ${l}`).join('\n')}\n${String(e?.new_text ?? '').split('\n').map((l) => `+ ${l}`).join('\n')}`).join('\n@@\n')}`; rest = {}; }
    if (name === 'code_write') { code = `${rest.path}\n${rest.content}`; rest = {}; }
    const el = h('div', { class: 'approval', role: 'group', 'aria-label': 'Approval request' },
      h('div', { class: 'ahead' }, icon('hand'), h('b', null, `Allow WallyCan to ${tool.risk === 'tab' && !/\./.test(name) ? name : describe(name).does}?`)),
      tool.risk !== 'tab' && h('code', { class: 'tid' }, name),
      h('div', { class: 'muted small' }, tool.risk === 'tab' ? 'Requested access outside normal background work. Check the target before allowing.' : tool.risk === 'self' ? 'Changes this app’s own code. Review it before allowing.' : tool.risk === 'code' ? 'Runs code in your browser.' : tool.risk === 'mcp' ? 'Calls an external MCP server.' : 'Acts in your browser.'),
      code != null && h('pre', null, String(code)),
      argList(rest),
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: () => answer('once') }, 'Allow once'),
        tool.risk !== 'self' && tool.risk !== 'tab' && h('button', { onclick: () => answer('always') }, 'Always in this chat'),
        h('button', { class: 'danger push', onclick: () => answer('deny') }, 'Deny')));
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
    reload: () => ['Restarted', 'with new code'],
  };
  const marks = { user: 'chat', search: 'search', llm: 'model', approval: 'hand', error: 'alert', stopped: 'stop', reload: 'retry' };
  if (!ev.length && !c.messages.length) {
    view.replaceChildren(h('div', { class: 'page' }, empty('steps', 'No steps yet', 'Every model turn, tool call and approval of this conversation is recorded here, with timing and token use.')));
    return;
  }
  view.replaceChildren(h('div', { class: 'page' },
    h('div', { class: 'stats' },
      h('div', null, h('b', null, String(llm.length)), ' model turns'),
      h('div', null, h('b', null, String(tools.length)), ' tool calls'),
      h('div', null, h('b', null, fmtNum(c.usage?.prompt || 0)), ' in / ', h('b', null, fmtNum(c.usage?.completion || 0)), ' out tokens'),
      h('div', null, h('b', null, fmtMs(tools.reduce((n, e) => n + (e.ms || 0), 0) + llm.reduce((n, e) => n + (e.ms || 0), 0))), ' working')),
    h('div', { class: 'row' },
      h('button', { disabled: !ev.length, onclick: () => download(`trajectory-${c.id}.json`, JSON.stringify({ id: c.id, title: c.title, model: c.model, usage: c.usage, events: ev }, null, 2), 'application/json') }, 'Download trajectory'),
      h('button', { disabled: !c.messages.length, onclick: () => download(`conversation-${c.id}.json`, JSON.stringify(c, null, 2), 'application/json') }, 'Download conversation')),
    !ev.length && h('p', { class: 'muted' }, 'No steps were recorded for this conversation.'),
    h('div', { class: 'timeline' }, ev.map((e) => {
      const [title, sub] = (label[e.kind] || (() => [e.kind, '']))(e);
      const { t, kind, ...detail } = e;
      return h('details', { class: `ev k-${e.kind}${e.ok === false || e.kind === 'error' ? ' bad' : ''}` },
        h('summary', null,
          h('span', { class: 'emark' }, icon(e.kind === 'tool' ? describe(e.name).icon : marks[e.kind] || 'steps')),
          h('span', { class: 'etitle' }, title),
          h('span', { class: 'when' }, `+${((e.t - t0) / 1000).toFixed(1)}s`),
          e.ms != null && h('span', { class: 'tms' }, fmtMs(e.ms)),
          h('div', { class: 'esub' }, sub)),
        h('pre', null, JSON.stringify(detail, null, 2)));
    }))));
}

// ---------- shell ----------
function show(name) {
  current = name;
  for (const b of $('tabs').children) {
    b.classList.toggle('on', b.dataset.view === name);
    if (b.dataset.view === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  $('composer').hidden = name !== 'chat';
  document.body.classList.toggle('font-scope', name === 'chat' || name === 'trajectory');
  view.scrollTop = 0;
  if (name === 'chat') renderChat();
  else if (name === 'trajectory') renderTrajectory();
  else if (name === 'widgets') renderWidgets(view, { liveWidgets, withBridge, killWidgetFrame });
  else if (name === 'skills') renderSkills(view);
  else if (name === 'memory') renderMemory(view);
  else renderSettings(view, { onChange: paintModel, onReady: () => { modelPicked(); show('chat'); input.focus(); } });
  paintLatest();
}

/** After a model is chosen: refresh the chip, and the setup steps if they are on screen. */
function modelPicked() {
  paintModel();
  if (current === 'chat' && !S.conv.messages.length) renderChat();
}

/** Icon-only button that keeps its name for assistive tech and tooltips. */
function setButton(el, name, label, title = label) {
  if (el.textContent === label) return; // do not swap the node under the pointer
  el.replaceChildren(icon(name), h('span', { class: 'sr' }, label));
  el.title = title;
}

function paintModel() {
  const { providerId, model } = S.run?.selection || S.settings.current;
  const p = providerById(providerId);
  const label = model ? `${p?.name || '?'} · ${model}` : 'Choose a model';
  $('btn-model').classList.toggle('unset', !model);
  $('btn-model').title = model ? `${label} (click to change)` : label;
  $('btn-model').replaceChildren(icon('model'), h('span', null, label), icon('chevron', 'chev'));
}

function paintHeader() {
  $('conv-title').textContent = S.conv.messages.length ? S.conv.title : 'New chat';
  const run = S.run;
  const running = !!run;
  paintModel();
  $('btn-model').disabled = running;
  document.body.classList.toggle('paused', !!run?.paused);
  const waiting = [...S.runs.values()].filter((r) => r !== run && r.approval).length;
  const count = $('btn-history').querySelector('.count');
  count.hidden = !waiting;
  count.textContent = waiting || '';
  $('btn-history').title = waiting ? `Conversations · ${waiting} need${waiting === 1 ? 's' : ''} approval` : 'Conversations';
  $('btn-history').setAttribute('aria-label', $('btn-history').title);
  $('btn-pause').hidden = !running;
  setButton($('btn-pause'), run?.paused ? 'play' : 'pause', run?.paused ? 'Resume' : 'Pause');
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
  setButton($('btn-send'), running ? 'stop' : 'up', running ? 'Stop' : 'Send', running ? 'Stop' : 'Send (Enter)');
  $('btn-send').classList.toggle('stop', running);
  $('btn-send').classList.toggle('idle', !running && !input.value.trim() && !attachments.length);
  paintStatus();
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

/** Run the agent (fn receives the AgentRun) with the UI wired up. */
async function withRun(fn, retry = false) {
  const conv = S.conv;
  const run = new AgentRun(conv, {
    onMessage: (m) => { if (S.conv === conv) { putMsg(m); paintStatus(); paintLatest(); } },
    onUpdate: () => { if (S.conv === conv) putLive(run); },
    approve: (req) => approve(run, req),
    changed: paintHeader,
    onNotice: (t) => toast(conv.title + ' · ' + t, 'error'),
  });
  if (retry) {
    run.queue = held.get(conv.id) || [];
    held.delete(conv.id);
  }
  run.startedAt = Date.now();
  run.from = conv.messages.length;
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
  if (!S.run && !S.settings.current.model) { toast('Choose a model first', 'error'); openModelPicker(modelPicked); return; }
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
function closeDrawer() {
  if ($('drawer').hidden) return;
  $('drawer').hidden = true;
  $('btn-history').focus();
}

/** Heading a saved chat is filed under. */
function dayLabel(t) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 864e5);
  return days < 1 ? 'Today' : days === 1 ? 'Yesterday' : days < 7 ? 'This week' : days < 31 ? 'This month' : 'Older';
}

function paintDrawer() {
  const q = $('drawer-search').value.trim().toLowerCase();
  const active = [...S.runs.values()].map((r) => r.conv);
  const unsent = [...drafts.values()].filter((d) => d.unsent).map((d) => ({
    ...d.unsent, title: d.text.trim().slice(0, 70) || 'Image attachment', draft: true,
  }));
  const items = [...active, ...unsent, ...S.index.filter((c) => !S.runs.has(c.id))].filter((c) => !q || c.title.toLowerCase().includes(q));
  const focused = document.activeElement?.closest?.('.conv')?.dataset.id; // repainted while chats run
  let label = '';
  const heading = (c) => {
    const next = c.draft ? 'Drafts' : S.runs.has(c.id) ? 'Active now' : dayLabel(c.updatedAt);
    if (next === label) return [];
    label = next;
    return [h('div', { class: 'day' }, next)];
  };
  $('drawer-list').replaceChildren(
    ...items.flatMap((c) => [...heading(c), h('div', { class: `conv${c.id === S.conv.id ? ' on' : ''}`, 'data-id': c.id, onclick: async () => {
      const conv = drafts.get(c.id)?.unsent || S.runs.get(c.id)?.conv || (S.conv.id === c.id ? S.conv : await loadConv(c.id));
      if (!conv) { toast('Conversation file is missing', 'error'); return; }
      $('drawer').hidden = true;
      openConv(conv);
    } },
    h('button', { class: 'copen' }, S.runs.has(c.id) && h('span', { class: `live-dot${S.runs.get(c.id).approval ? ' ask' : ''}` }), h('span', { class: 'ctitle' }, c.title)),
    h('div', { class: 'csub' }, c.draft ? 'Draft · ' : S.runs.has(c.id) ? (S.runs.get(c.id).approval ? 'Approval needed · ' : S.runs.get(c.id).paused ? 'Paused · ' : 'Running · ') : '', `${fmtTime(c.updatedAt)}${c.model ? ` · ${c.model}` : ''}`),
    h('button', { class: 'icon del', disabled: S.runs.has(c.id), title: 'Delete', 'aria-label': `Delete ${c.title}`, onclick: async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete “${c.title}”?`)) return;
      if (!c.draft) await deleteConv(c.id);
      if (c.id === S.conv.id) openConv(newConv());
      drafts.delete(c.id);
      held.delete(c.id);
      paintDrawer();
    } }, icon('trash')))]),
    ...(items.length ? [] : [h('p', { class: 'muted pad' }, q ? 'No matches.' : 'No conversations yet.')]));
  if (focused) $('drawer-list').querySelector(`.conv[data-id="${CSS.escape(focused)}"] .copen`)?.focus();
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
      h('img', { src: url, alt: `Attachment ${i + 1}` }),
      h('button', { title: 'Remove image', 'aria-label': `Remove attachment ${i + 1}`, onclick: () => { attachments.splice(i, 1); paintAttachments(); input.focus(); } }, icon('close')))));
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

  fillIcons(document.body);
  $('status').querySelector('.s-mark').append(logo());
  $('tabs').addEventListener('click', (e) => {
    const to = e.target.closest('[data-view]')?.dataset.view;
    if (to) { show(to); rememberSession(); }
  });
  view.addEventListener('scroll', paintLatest, { passive: true });
  $('latest').firstElementChild.addEventListener('click', () => { view.scrollTo({ top: view.scrollHeight, behavior: glide() }); });
  let suggested = ''; // the last suggestion inserted; picking another replaces it
  document.addEventListener('wally-ask', (e) => {
    show('chat');
    const draft = input.value.trim();
    input.value = !draft || draft === suggested ? e.detail : `${draft}\n${e.detail}`; // never lose a draft
    suggested = e.detail;
    input.focus();
    paintHeader(); autosize(); rememberSession();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
  $('btn-new').addEventListener('click', () => { openConv(newConv()); show('chat'); input.focus(); });
  $('btn-history').addEventListener('click', () => { $('drawer').hidden = false; paintDrawer(); $('drawer-search').focus(); });
  $('btn-drawer-close').addEventListener('click', closeDrawer);
  $('drawer').addEventListener('mousedown', (e) => { if (e.target === $('drawer')) closeDrawer(); });
  $('drawer-search').addEventListener('input', paintDrawer);
  $('btn-model').addEventListener('click', () => openModelPicker(modelPicked));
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
