// Settings view: providers, agent behaviour, tool permissions, MCP servers, data export/import.
import { h, toast, pickFile, fmtBytes } from './dom.js';
import { S, saveSettings, uid, exportAll, importAll, deleteAllConvs, storageEstimate } from './state.js';
import { fetchModels } from './providers.js';
import { rpc, info } from './host.js';
import { TOOLS, DEFAULT_MODE, toolMode } from './tools.js';
import { listServerTools } from './mcp.js';
import { FONT_OPTIONS, applyFont } from './fonts.js';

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

const section = (title, ...kids) => h('section', null, h('h3', null, title), ...kids);

export function renderSettings(view, { onChange }) {
  const s = S.settings;
  const again = () => { const y = view.scrollTop; renderSettings(view, { onChange }); view.scrollTop = y; };

  // ---- providers ----
  const providerCard = (p) => {
    const status = h('span', { class: 'small muted' });
    const test = async () => {
      status.textContent = 'Checking…';
      try {
        const models = await fetchModels(p);
        status.textContent = `✓ ${models.length} models available`;
        status.className = 'small ok';
      } catch (e) {
        status.textContent = e.message;
        status.className = 'small bad';
      }
    };
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        p.type === 'openrouter' ? h('b', null, 'OpenRouter') : bind(p, 'name', h('input', { type: 'text', class: 'title-input', placeholder: 'Name' }), { after: onChange }),
        p.type !== 'openrouter' && h('button', { class: 'icon push', title: 'Remove provider', onclick: () => {
          if (!confirm(`Remove provider “${p.name}”?`)) return;
          s.providers = s.providers.filter((x) => x !== p);
          if (s.current.providerId === p.id) s.current = { providerId: 'openrouter', model: '' };
          saveSettings(); onChange(); again();
        } }, '✕')),
      p.type === 'openrouter'
        ? h('p', { class: 'small muted' }, 'One key, hundreds of models. Create a key at openrouter.ai/keys.')
        : h('label', null, 'Base URL', bind(p, 'baseUrl', h('input', { type: 'url', placeholder: 'https://api.openai.com/v1', spellcheck: false }))),
      h('label', null, p.type === 'openrouter' ? 'API key' : 'API key (optional for local servers)',
        bind(p, 'apiKey', h('input', { type: 'password', placeholder: p.type === 'openrouter' ? 'sk-or-…' : 'sk-…', autocomplete: 'off' }))),
      p.type !== 'openrouter' && h('label', null, 'Extra headers (one “Name: value” per line)',
        bind(p, 'extraHeaders', h('textarea', { rows: 2, class: 'mono', spellcheck: false }))),
      h('div', { class: 'row' }, h('button', { onclick: test }, 'Test connection'), status));
  };

  const addProvider = () => {
    s.providers.push({ id: `custom-${uid()}`, type: 'openai', name: 'Custom server', baseUrl: '', apiKey: '', extraHeaders: '' });
    saveSettings(); again();
  };

  // ---- tools ----
  const modeSelect = (key, value, fallback) => {
    const sel = h('select', null, ['auto', 'ask', 'off'].map((m) => h('option', { value: m }, m === 'auto' ? 'Allow' : m === 'ask' ? 'Ask first' : 'Off')));
    sel.value = value;
    sel.addEventListener('change', () => {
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
        h('label', { class: 'check push' }, bind(m, 'enabled', h('input', { type: 'checkbox' })), 'On'),
        h('button', { class: 'icon', title: 'Remove', onclick: () => { s.mcpServers = s.mcpServers.filter((x) => x !== m); saveSettings(); again(); } }, '✕')),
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

  view.replaceChildren(h('div', { class: 'page settings' },
    section('Appearance',
      h('label', null, 'Conversation font',
        fontSelect,
        h('span', { class: 'small muted' }, 'Applies to Chat and Trajectory. Google Sans, Roboto, Inter and Noto Sans load from Google.'))),

    section('Providers',
      s.providers.map(providerCard),
      h('button', { onclick: addProvider }, '+ Add OpenAI-compatible server'),
      h('p', { class: 'small muted' }, 'Choose a model that supports streaming and tool calls. Your provider receives messages, tool results and enabled memory. WallyCan stores keys and headers unencrypted in this browser profile.')),

    section('Agent',
      h('label', null, 'Custom instructions', bind(s, 'customInstructions', h('textarea', { rows: 3, placeholder: 'Anything the agent should always know or do.' }))),
      h('div', { class: 'grid2' },
        h('label', null, 'Max steps per run', bind(s, 'maxSteps', h('input', { type: 'number', min: 1, max: 500 }), { number: true })),
        h('label', { title: 'When a conversation grows past this many characters (roughly 3–4 per token), older tool output and scripts are cut down. What was said is kept.' }, 'Compact context above (characters)', bind(s, 'maxContextChars', h('input', { type: 'number', min: 20000, step: 10000 }), { number: true })),
        h('label', null, 'Max tool output (chars)', bind(s, 'maxToolChars', h('input', { type: 'number', min: 1000, step: 1000 }), { number: true }))),
      h('label', { class: 'check' }, bind(s, 'memory', h('input', { type: 'checkbox' })), 'Long-term memory: the agent remembers durable facts across chats (view and edit them in the Memory tab)'),
      h('label', { class: 'check' }, bind(s, 'vision', h('input', { type: 'checkbox' })), 'Send screenshots to the model (needs a vision model)'),
      h('label', { class: 'check' }, bind(s, 'detachAfterRun', h('input', { type: 'checkbox' })), 'Detach the debugger when a run ends (hides Chrome’s “debugging this browser” bar)')),

    section('Tools',
      h('p', { class: 'small muted' }, 'Browser scripts, app edits and remote MCP calls ask first by default. Other tools can act automatically, including listing tab titles and URLs, clicking and typing. Set individual tools to Ask first or Off below.'),
      h('div', { class: 'row' },
        h('button', { onclick: () => preset('ask') }, 'Ask for every action'),
        h('button', { onclick: () => { s.tools = {}; saveSettings(); again(); } }, 'Defaults'),
        h('button', { onclick: () => preset('auto') }, 'Allow everything')),
      h('div', { class: 'tools' }, TOOLS.map((t) => h('div', { class: 'toolrow' },
        h('div', null, h('b', null, t.name), h('span', { class: `badge ${t.risk}` }, t.risk), h('div', { class: 'small muted clamp' }, t.description)),
        modeSelect(t.name, toolMode(s, t), DEFAULT_MODE[t.risk]))),
      h('div', { class: 'toolrow' },
        h('div', null, h('b', null, 'MCP server tools'), h('div', { class: 'small muted' }, 'All tools from the servers below.')),
        modeSelect('mcp:*', s.tools['mcp:*'] || DEFAULT_MODE.mcp, DEFAULT_MODE.mcp)))),

    section('MCP',
      h('label', { class: 'check' }, bind(s, 'webmcp', h('input', { type: 'checkbox' }), { after: () => syncWebMcpShim().catch((e) => toast(e.message, 'error')) }),
        'WebMCP: detect tools that web pages expose to agents (navigator.modelContext)'),
      h('p', { class: 'small muted' }, 'Remote MCP servers add their tools to the agent. OAuth sign-in is not supported; use a header token.'),
      s.mcpServers.map(mcpCard),
      h('button', { onclick: () => { s.mcpServers.push({ id: uid(), name: 'server', url: '', headers: '', enabled: true }); saveSettings(); again(); } }, '+ Add MCP server')),

    section('Your data',
      h('p', { class: 'small muted' }, 'WallyCan saves chats, skills, widgets, memory and settings in this browser profile. Searches, websites and connected services receive requests as you use them. Backups can contain sensitive chat and page data. ', usage),
      h('label', { class: 'check' }, includeSecrets, 'Include provider keys, extra headers and MCP headers in the export'),
      h('label', { class: 'check' }, includeCode, 'Include the app’s own code and its version history'),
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
        h('span', { class: 'small muted' }, `Extension v${info.version}`)))));
}
