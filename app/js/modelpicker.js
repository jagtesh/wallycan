// Model picker: provider tabs, instant search over thousands of models, virtualized list,
// recently used models pinned on top, free-form model id entry.
import { h, toast, fmtNum } from './dom.js';
import { icon } from './icons.js';
import { S, providerById, isConnected, rememberModel } from './state.js';
import { fetchModels, cachedModels } from './providers.js';
import { indexModels, searchModels } from './search.js';

const ROW = 46;
const STALE_MS = 24 * 3600 * 1000;
const memo = new Map(); // providerId → indexed models (kept for the session so reopening is instant)

export function openModelPicker(onPick, providerId) {
  const opener = document.activeElement;
  const providers = S.settings.providers.filter(isConnected);
  let provider = providers.find((p) => p.id === (providerId || S.settings.current.providerId)) || providers[0];
  let models = [];
  let rows = [];
  let sel = 0;
  let loading = false;

  const input = h('input', { type: 'search', placeholder: 'Search models…', 'aria-label': 'Search models', spellcheck: false, autocomplete: 'off' });
  const tabs = h('div', { class: 'mp-tabs' });
  const spacer = h('div', { class: 'mp-spacer' });
  const slice = h('div', { class: 'mp-slice' });
  const listEl = h('div', { class: 'mp-list', tabIndex: -1 }, spacer, slice);
  const status = h('span', { class: 'muted' });
  const plan = h('div', { class: 'mp-plan' }, h('span', null, 'Using ChatGPT plan'),
    h('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noreferrer noopener' }, 'Manage usage'));
  const refreshBtn = h('button', { class: 'link', onclick: () => load(true) }, 'Refresh');
  const panel = h('div', { class: 'mp-panel', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Choose a model' },
    h('div', { class: 'bar' }, h('strong', null, 'Choose a model'),
      h('button', { class: 'icon', title: 'Close', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    tabs, input, listEl, plan, h('div', { class: 'mp-foot' }, status, refreshBtn));
  const overlay = h('div', { class: 'overlay', onmousedown: (e) => { if (e.target === overlay) close(); } }, panel);

  function close() {
    overlay.remove();
    if (opener?.isConnected) opener.focus();
  }

  function pick(row) {
    if (row.kind === 'header') return;
    rememberModel(row.providerId, row.id, row.name);
    close();
    onPick?.();
  }

  function buildRows() {
    const q = input.value.trim();
    rows = [];
    if (!q) {
      const rec = S.settings.recents.filter((r) => isConnected(providerById(r.providerId)));
      if (rec.length) {
        rows.push({ kind: 'header', label: 'Recently used' });
        for (const r of rec) rows.push({ kind: 'model', providerId: r.providerId, id: r.model, name: r.name !== r.model ? r.name : '', recent: true });
        rows.push({ kind: 'header', label: `${provider.name} — ${models.length} models` });
      }
    }
    const found = searchModels(models, q);
    for (const m of found) rows.push({ kind: 'model', providerId: provider.id, id: m.id, name: m.name, m });
    if (q && !found.some((m) => m.id === q)) rows.push({ kind: 'custom', providerId: provider.id, id: q, name: '' });
    sel = rows.findIndex((r) => r.kind !== 'header');
    if (sel < 0) sel = 0;
    spacer.style.height = `${rows.length * ROW}px`;
    listEl.scrollTop = 0;
    status.textContent = loading ? 'Loading models…' : q ? `${found.length} match${found.length === 1 ? '' : 'es'}` : `${models.length} models`;
    paint();
  }

  function rowEl(r, i) {
    if (r.kind === 'header') return h('div', { class: 'mp-row mp-header' }, r.label);
    const cur = S.settings.current;
    const meta = [];
    if (r.recent) meta.push(providerById(r.providerId)?.name);
    if (r.m?.ctx) meta.push(`${fmtNum(r.m.ctx)} ctx`);
    if (r.m?.inPrice != null) meta.push(r.m.inPrice === 0 && !r.m.outPrice ? 'free' : `$${+r.m.inPrice.toFixed(2)} / $${+(r.m.outPrice ?? 0).toFixed(2)}`);
    if (r.m?.tools === false) meta.push('no tools');
    return h('div', {
      class: `mp-row${i === sel ? ' sel' : ''}${cur.providerId === r.providerId && cur.model === r.id ? ' current' : ''}`,
      onmousedown: (e) => { e.preventDefault(); pick(r); },
      onmousemove: () => { if (sel !== i) { sel = i; paint(); } },
    },
    h('div', { class: 'mp-name' }, h('span', null, r.kind === 'custom' ? `Use “${r.id}”` : r.name || r.id), cur.providerId === r.providerId && cur.model === r.id && icon('check')),
    h('div', { class: 'mp-sub' }, r.kind === 'custom' ? 'Custom model id' : [r.name ? r.id : '', ...meta].filter(Boolean).join(' · ')));
  }

  // Only the rows in view exist in the DOM.
  function paint() {
    const first = Math.max(0, Math.floor(listEl.scrollTop / ROW) - 3);
    const last = Math.min(rows.length, first + Math.ceil(listEl.clientHeight / ROW) + 6);
    slice.style.transform = `translateY(${first * ROW}px)`;
    const frag = document.createDocumentFragment();
    for (let i = first; i < last; i++) frag.append(rowEl(rows[i], i));
    slice.replaceChildren(frag);
  }

  function move(delta) {
    let i = sel;
    do { i += delta; } while (rows[i]?.kind === 'header');
    if (!rows[i]) return;
    sel = i;
    const top = sel * ROW;
    if (top < listEl.scrollTop) listEl.scrollTop = top;
    else if (top + ROW > listEl.scrollTop + listEl.clientHeight) listEl.scrollTop = top + ROW - listEl.clientHeight;
    paint();
  }

  async function load(force) {
    const p = provider;
    if (!force && memo.has(p.id)) { models = memo.get(p.id); buildRows(); return; }
    loading = true;
    let cache = null;
    if (!force) {
      cache = await cachedModels(p);
      if (cache && p === provider) { models = indexModels(cache.models); memo.set(p.id, models); loading = Date.now() - cache.at > STALE_MS; buildRows(); }
      if (cache && Date.now() - cache.at <= STALE_MS) return;
    }
    if (!cache) { models = []; buildRows(); }
    try {
      const fresh = indexModels(await fetchModels(p));
      memo.set(p.id, fresh);
      if (p === provider) { models = fresh; loading = false; buildRows(); }
    } catch (e) {
      loading = false;
      if (p === provider) {
        buildRows();
        status.textContent = cache ? 'Showing cached list (refresh failed)' : 'Could not list models — type a model id';
        if (force) toast(e.message, 'error');
      }
    }
  }

  function paintTabs() {
    plan.hidden = provider.type !== 'chatgpt';
    tabs.replaceChildren(...providers.map((p) => h('button', {
      class: `chip${p === provider ? ' on' : ''}`,
      onclick: () => { provider = p; paintTabs(); input.focus(); load(false); },
    }, p.name)));
  }

  input.addEventListener('input', buildRows);
  listEl.addEventListener('scroll', paint, { passive: true });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); if (rows[sel]) pick(rows[sel]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });

  document.body.append(overlay);
  paintTabs();
  input.focus();
  load(false);
}
