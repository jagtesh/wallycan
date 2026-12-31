// Settings view: connections, agent behaviour, tool permissions, MCP servers, data export/import.
import { h, toast, pickFile, fmtBytes, glide } from './dom.js';
import { S, saveSettings, uid, exportAll, importAll, deleteAllConvs, storageEstimate, isConnected } from './state.js';
import { fetchModels } from './providers.js';
import { rpc, info } from './host.js';
import { TOOLS, DEFAULT_MODE, toolMode } from './tools.js';
import { listServerTools } from './mcp.js';
import { FONT_OPTIONS, applyFont } from './fonts.js';
import { icon } from './icons.js';
import { describe } from './activity.js';
import { openModelPicker } from './modelpicker.js';
import { connectPanel, chatgptMark, link, USAGE_URL } from './connections.js';

const SHIM_ID = 'wallycan-webmcp';

/** Register or unregister the page-side WebMCP recorder to match the setting. */
export async function syncWebMcpShim() {
  const have = (await chrome.scripting.getRegisteredContentScripts({ ids: [SHIM_ID] })).length > 0;
  if (S.settings.webmcp && !have) {
    await chrome.scripting.registerContentScripts([{
      id: SHIM_ID, js: ['webmcp-shim.js'], matches: ['<all_urls>'], runAt: 'document_start', world: 'MAIN', persistAcrossSessions: true,
    }]);
  } else if (!S.settings.webmcp && have) {
    await chrome.scripting.unregisterContentScripts({ ids: [SHIM_ID] });
  }
}

const bind = (obj, key, el, { number, after } = {}) => {
  const isCheck = el.type === 'checkbox';
  if (isCheck) el.checked = !!obj[key]; else el.value = obj[key] ?? '';
  el.addEventListener(isCheck || el.tagName === 'SELECT' ? 'change' : 'input', () => {
    obj[key] = isCheck ? el.checked : number ? Math.max(1, Number(el.value) || 1) : el.value;
    saveSettings();
    after?.();
  });
  return el;
};

const section = (title, ...kids) => h('section', { 'data-title': title }, h('h3', null, title), ...kids);

/** A setting that is on or off: label and explanation on the left, switch on the right. */
const toggle = (input, title, help) => h('label', { class: 'switch' },
  h('span', null, title, help && h('span', { class: 'small muted' }, help)), input);

const RISKS = {
  read: ['Look', 'Reads tabs, pages and saved data. Changes nothing.'],
  act: ['Act', 'Clicks, types, opens tabs and saves or deletes items.'],
  code: ['Run code', 'Runs scripts in your browser. Asks first by default.'],
  self: ['Change this app', 'Edits WallyCan’s own code. Asks first by default.'],
};

export function renderSettings(view, { onChange, onReady }) {
  const s = S.settings;
  const again = () => { const y = view.scrollTop; renderSettings(view, { onChange, onReady }); view.scrollTop = y; };

  // ---- providers ----
  const providerCard = (p) => {
    const status = h('span', { class: 'small muted', role: 'status' });
    const choose = h('button', { class: 'primary', hidden: true, onclick: () => openModelPicker(onReady, p.id) }, 'Choose a model');
    const test = async () => {
      status.textContent = 'Checking…';
      status.className = 'small muted';
      choose.hidden = true;
      try {
        const models = await fetchModels(p);
        status.textContent = `✓ ${models.length} model${models.length === 1 ? '' : 's'} available`;
        status.className = 'small ok';
        choose.hidden = !models.length;
      } catch (e) {
        status.textContent = e.message;
        status.className = 'small bad';
      }
    };
    const drop = (label, question, run) => h('button', { class: 'link danger push', onclick: async () => {
      if (!confirm(question)) return;
      await run();
      if (s.current.providerId === p.id) s.current = { providerId: '', model: '' };
      saveSettings(); onChange(); again();
    } }, label);
    const choices = h('div', { class: 'row' }, h('button', { onclick: () => openModelPicker(onReady, p.id) }, 'Choose a model'));
    if (p.type === 'chatgpt') {
      return h('div', { class: 'card' },
        h('div', { class: 'card-head' }, chatgptMark(), h('b', null, 'ChatGPT'), drop('Sign out', 'Sign out of ChatGPT in WallyCan?', async () => {
          const { revoked } = await rpc('signOut');
          S.chatgpt = await rpc('account');
          if (!revoked) toast('Signed out here, but ChatGPT could not be told. You can also disconnect WallyCan in ChatGPT settings.', 'error');
        })),
        h('p', { class: 'small muted' }, `Using the plan of ${S.chatgpt.email || 'your ChatGPT account'}. `, link(USAGE_URL, 'Manage usage')),
        choices);
    }
    if (p.type === 'openrouter') {
      return h('div', { class: 'card' },
        h('div', { class: 'card-head' }, icon('globe'), h('b', null, 'OpenRouter'), drop('Disconnect', 'Disconnect OpenRouter? The key stays in your OpenRouter account until you delete it there.', () => { p.apiKey = ''; })),
        h('p', { class: 'small muted' }, 'You pay OpenRouter for what you use. ', link('https://openrouter.ai/settings/keys', 'Manage keys and limits')),
        choices);
    }
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        bind(p, 'name', h('input', { type: 'text', class: 'title-input', placeholder: 'Name', 'aria-label': 'Name' }), { after: onChange }),
        h('button', { class: 'icon push', title: 'Remove connection', 'aria-label': 'Remove connection', onclick: () => {
          if (!confirm(`Remove “${p.name}”?`)) return;
          s.providers = s.providers.filter((x) => x !== p);
          if (s.current.providerId === p.id) s.current = { providerId: '', model: '' };
          saveSettings(); onChange(); again();
        } }, icon('trash'))),
      h('label', null, 'Base URL', bind(p, 'baseUrl', h('input', { type: 'url', placeholder: 'https://api.openai.com/v1', spellcheck: false }))),
      h('label', null, 'API key (optional for local servers)', bind(p, 'apiKey', h('input', { type: 'password', autocomplete: 'off' }))),
      h('label', null, 'Extra headers (one “Name: value” per line)',
        bind(p, 'extraHeaders', h('textarea', { rows: 2, class: 'mono', spellcheck: false }))),
      h('div', { class: 'row' }, h('button', { onclick: test }, 'Test connection'), choose, status));
  };

  // ---- tools ----
  const modeSelect = (key, value, fallback) => {
    const sel = h('select', { 'aria-label': `Permission for ${key === 'mcp:*' ? 'MCP server tools' : key}` }, ['auto', 'ask', 'off'].map((m) => h('option', { value: m }, m === 'auto' ? 'Allow' : m === 'ask' ? 'Ask first' : 'Off')));
    sel.value = value;
    sel.dataset.mode = value;
    sel.addEventListener('change', () => {
      sel.dataset.mode = sel.value;
      if (sel.value === fallback) delete s.tools[key]; else s.tools[key] = sel.value;
      saveSettings();
    });
    return sel;
  };
  const preset = (mode) => {
    for (const t of TOOLS) if (t.risk !== 'read') s.tools[t.name] = mode;
    s.tools['mcp:*'] = mode;
    saveSettings(); again();
  };

  // ---- MCP ----
  const mcpCard = (m) => {
    const out = h('div', { class: 'small muted' });
    const test = async () => {
      out.textContent = 'Connecting…';
      try {
        const tools = await listServerTools(m);
        out.className = 'small ok';
        out.textContent = `✓ ${tools.length} tools: ${tools.map((t) => t.name).join(', ')}`;
      } catch (e) { out.className = 'small bad'; out.textContent = e.message; }
    };
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        bind(m, 'name', h('input', { type: 'text', class: 'title-input', placeholder: 'Name' })),
        h('label', { class: 'switch' }, bind(m, 'enabled', h('input', { type: 'checkbox', 'aria-label': 'Enabled' }))),
        h('button', { class: 'icon', title: 'Remove server', 'aria-label': 'Remove server', onclick: () => { s.mcpServers = s.mcpServers.filter((x) => x !== m); saveSettings(); again(); } }, icon('trash'))),
      h('label', null, 'Server URL (Streamable HTTP)', bind(m, 'url', h('input', { type: 'url', placeholder: 'https://example.com/mcp', spellcheck: false }))),
      h('label', null, 'Headers (one “Name: value” per line)', bind(m, 'headers', h('textarea', { rows: 2, class: 'mono', spellcheck: false, placeholder: 'Authorization: Bearer …' }))),
      h('div', { class: 'row' }, h('button', { onclick: test }, 'Test'), out));
  };

  // ---- data ----
  const includeSecrets = h('input', { type: 'checkbox' });
  const includeCode = h('input', { type: 'checkbox', checked: true });
  const usage = h('span', { class: 'small muted' });
  storageEstimate().then((e) => { if (e.usage != null) usage.textContent = `${fmtBytes(e.usage)} used locally`; });
  const doExport = async () => {
    try {
      const r = await exportAll({ includeSecrets: includeSecrets.checked, includeCode: includeCode.checked });
      toast(`Downloaded ${r.name}`);
    } catch (e) { toast(`Export failed: ${e.message}`, 'error'); }
  };
  const doImport = async () => {
    const f = await pickFile('.zip,application/zip');
    if (!f) return;
    try {
      const c = await importAll(new Uint8Array(await f.arrayBuffer()));
      toast(`Imported ${c.conversations} conversations, ${c.skills} skills, ${c.memories} memories${c.widgets ? `, ${c.widgets} widgets` : ''}${c.settings ? ', settings' : ''}`);
      await syncWebMcpShim().catch(() => {});
      onChange(); again();
    } catch (e) { toast(`Import failed: ${e.message}`, 'error'); }
  };

  const codeInfo = h('div', { class: 'small' });
  rpc('vcs', { op: 'log', args: [5] }).then(async (log) => {
    const st = await rpc('vcs', { op: 'status' });
    // Raw replaceChildren (unlike h()) turns false/null into text nodes, so drop the falsy notices first.
    codeInfo.replaceChildren(
      ...[
        st.dirty && h('p', { class: 'notice' }, `${(st.changes || []).length} file(s) edited but not yet activated.`),
        info.updateAvailable && h('p', { class: 'notice' }, 'A newer factory version is available. Ask the agent to merge it, or reset to factory in recovery mode.'),
      ].filter(Boolean),
      ...log.map((c) => h('div', { class: 'verrow' }, h('code', null, c.short), ` ${c.message} `, h('span', { class: 'muted' }, `· ${c.author} · ${new Date(c.time).toLocaleString()}`))));
  }).catch(() => {});

  // ---- appearance ----
  const fontSelect = h('select', null, FONT_OPTIONS.map((f) => h('option', { value: f.key }, f.label)));
  fontSelect.value = FONT_OPTIONS.some((f) => f.key === s.font) ? s.font : 'default';
  fontSelect.addEventListener('change', () => applyFont(fontSelect.value));

  // ---- tool list, grouped by what a tool can do ----
  const toolRow = (t) => h('div', { class: 'toolrow', title: t.description },
    h('div', null, h('b', null, describe(t.name).title), h('code', { class: 'tid' }, t.name)),
    modeSelect(t.name, toolMode(s, t), DEFAULT_MODE[t.risk]));
  const toolGroups = Object.entries(RISKS).map(([risk, [title, help]]) => h('div', { class: 'tools' },
    h('div', { class: 'toolhead' }, h('b', null, title), h('span', { class: 'small muted' }, help)),
    TOOLS.filter((t) => t.risk === risk).map(toolRow)));
  const noTools = h('p', { class: 'muted', hidden: true }, 'No tools match.');
  const toolFilter = h('input', { type: 'search', placeholder: 'Find a tool…', 'aria-label': 'Find a tool', oninput: () => {
    const q = toolFilter.value.trim().toLowerCase();
    for (const g of toolGroups) {
      const rows = [...g.querySelectorAll('.toolrow')];
      for (const r of rows) r.hidden = !`${r.textContent} ${r.title}`.toLowerCase().includes(q);
      g.hidden = rows.every((r) => r.hidden);
    }
    noTools.hidden = toolGroups.some((g) => !g.hidden);
  } });

  const page = h('div', { class: 'page settings' },
    section('Connections',
      s.providers.filter((p) => isConnected(p) || !['chatgpt', 'openrouter'].includes(p.type)).map(providerCard),
      h('div', { class: 'card' }, h('b', null, 'Add a connection'),
        connectPanel({ onReady: () => { onChange(); again(); } })),
      h('p', { class: 'small muted' }, 'The AI you use receives messages, tool results and enabled memory. It needs to support streaming and tool calls. WallyCan stores sign-ins, keys and headers unencrypted in this browser profile.')),

    section('Agent',
      h('label', null, 'Custom instructions', bind(s, 'customInstructions', h('textarea', { rows: 3, placeholder: 'Anything the agent should always know or do.' }))),
      h('div', { class: 'grid2' },
        h('label', null, 'Max steps per run', bind(s, 'maxSteps', h('input', { type: 'number', min: 1, max: 500 }), { number: true })),
        h('label', { title: 'When a conversation grows past this many characters (roughly 3–4 per token), older tool output and scripts are cut down. What was said is kept.' }, 'Compact context above (characters)', bind(s, 'maxContextChars', h('input', { type: 'number', min: 20000, step: 10000 }), { number: true })),
        h('label', null, 'Max tool output (chars)', bind(s, 'maxToolChars', h('input', { type: 'number', min: 1000, step: 1000 }), { number: true }))),
      h('div', { class: 'switches' },
        toggle(bind(s, 'memory', h('input', { type: 'checkbox' })), 'Long-term memory', 'Remembers durable facts across chats. View and edit them in the Memory tab.'),
        toggle(bind(s, 'vision', h('input', { type: 'checkbox' })), 'Send screenshots to the model', 'Needs a vision model.'),
        toggle(bind(s, 'detachAfterRun', h('input', { type: 'checkbox' })), 'Detach the debugger when a run ends', 'Hides Chrome’s “debugging this browser” bar.'))),

    section('Tools',
      h('p', { class: 'small muted' }, 'Browser scripts, app edits and remote MCP calls ask first by default. Other tools can act automatically, including listing tab titles and URLs, clicking and typing. Set individual tools to Ask first or Off below.'),
      h('div', { class: 'row' },
        h('button', { onclick: () => preset('ask') }, 'Ask for every action'),
        h('button', { onclick: () => { s.tools = {}; saveSettings(); again(); } }, 'Defaults'),
        h('button', { onclick: () => preset('auto') }, 'Allow everything')),
      toolFilter, toolGroups, noTools,
      h('div', { class: 'tools' }, h('div', { class: 'toolrow' },
        h('div', null, h('b', null, 'MCP server tools'), h('div', { class: 'small muted' }, 'All tools from the servers below.')),
        modeSelect('mcp:*', s.tools['mcp:*'] || DEFAULT_MODE.mcp, DEFAULT_MODE.mcp)))),

    section('MCP',
      h('div', { class: 'switches' }, toggle(bind(s, 'webmcp', h('input', { type: 'checkbox' }), { after: () => syncWebMcpShim().catch((e) => toast(e.message, 'error')) }),
        'WebMCP', 'Detects tools that web pages expose to agents (navigator.modelContext).')),
      h('p', { class: 'small muted' }, 'Remote MCP servers add their tools to the agent. OAuth sign-in is not supported; use a header token.'),
      s.mcpServers.map(mcpCard),
      h('button', { onclick: () => { s.mcpServers.push({ id: uid(), name: 'server', url: '', headers: '', enabled: true }); saveSettings(); again(); } }, icon('plus'), 'Add MCP server')),

    section('Appearance',
      h('label', null, 'Conversation font',
        fontSelect,
        h('span', { class: 'small muted' }, 'Applies to Chat and Trajectory. Google Sans, Roboto, Inter and Noto Sans load from Google.'))),

    section('Your data',
      h('p', { class: 'small muted' }, 'WallyCan saves chats, skills, widgets, memory and settings in this browser profile. Searches, websites and connected services receive requests as you use them. Backups can contain sensitive chat and page data. ', usage),
      h('div', { class: 'switches' },
        toggle(includeSecrets, 'Include keys and headers in the export', 'Provider keys, extra headers and MCP headers, unencrypted. Your ChatGPT sign-in is never exported.'),
        toggle(includeCode, 'Include the app’s own code', 'With its version history.')),
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: doExport }, 'Download everything (.zip)'),
        h('button', { onclick: doImport }, 'Import .zip')),
      h('div', { class: 'row' },
        h('button', { class: 'danger', onclick: async () => {
          if (!confirm('Delete every conversation? Skills, memory and settings are kept.')) return;
          if (S.runs.size) return toast('Stop running chats before deleting all conversations.', 'error');
          await deleteAllConvs();
          toast('Conversations deleted');
          again();
        } }, 'Delete all conversations'),
        h('button', { onclick: () => rpc('openTab', {}) }, 'Open in a full tab'))),

    section('App code',
      h('p', { class: 'small muted' }, 'The app runs from a copy of its code kept in this browser, which the agent can modify on request. Every change is saved as a version. If a change breaks the app, it falls back to the last working version; recovery mode can restore any version or the factory code.'),
      codeInfo,
      h('div', { class: 'row' },
        h('button', { onclick: () => rpc('recovery') }, 'Open recovery mode'),
        h('span', { class: 'small muted' }, `Extension v${info.version}`))));

  // Jump links, because this page is long. The link for the section on screen is highlighted.
  const sections = [...page.querySelectorAll('section')];
  const jump = h('nav', { class: 'jump', 'aria-label': 'Settings sections' }, sections.map((sec) =>
    h('button', { class: 'chip', onclick: () => sec.scrollIntoView({ block: 'start', behavior: glide() }) }, sec.dataset.title)));
  const mark = () => {
    if (!page.isConnected) { view.removeEventListener('scroll', mark); return; }
    const top = view.getBoundingClientRect().top + 90;
    const atEnd = view.scrollTop + view.clientHeight > view.scrollHeight - 4;
    const at = atEnd ? sections.length - 1 : Math.max(0, sections.findLastIndex((sec) => sec.getBoundingClientRect().top <= top));
    [...jump.children].forEach((b, i) => {
      if (b.classList.toggle('on', i === at)) jump.scrollTo({ left: b.offsetLeft - 60 });
    });
  };
  page.prepend(jump, h('p', { class: 'small muted saved' }, 'Changes save as you make them.'));
  view.replaceChildren(page);
  view.addEventListener('scroll', mark, { passive: true });
  mark();
}
