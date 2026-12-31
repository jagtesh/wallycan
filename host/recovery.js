// Recovery mode. Part of the immutable host, so it works no matter what state the app's
// code is in. Offers one-click repairs, a download of everything, and a deliberately small
// chat agent that can read and fix the app's files in OPFS.
import * as fs from './store.js';
import * as vcs from './vcs.js';
import { exportZip, importZip, downloadBytes, exportName } from './data.js';
import { chatgptFetch } from './chatgpt.js';

const el = (tag, props, ...kids) => {
  const e = Object.assign(document.createElement(tag), props || {});
  e.append(...kids.flat().filter((k) => k != null && k !== false));
  return e;
};

/** ctx: { reason, error, tryBoot() → {ok, error}, start() } */
export async function showRecovery(root, ctx) {
  const status = el('span', { className: 'small muted' });
  const say = (t) => { status.textContent = t; };
  const versions = el('div');

  const act = (label, fn, cls = '') => el('button', { className: cls, onclick: async (e) => {
    e.target.disabled = true;
    try { await fn(); } catch (err) { say(`Failed: ${err.message}`); }
    e.target.disabled = false;
  } }, label);

  async function paintVersions() {
    const r = await vcs.refs();
    const seen = new Set();
    const rows = [];
    for (const from of ['HEAD', 'good', 'upstream']) {
      if (!r[from]) continue;
      for (const c of await vcs.log(15, from)) { if (!seen.has(c.id)) { seen.add(c.id); rows.push(c); } }
    }
    for (const id of r.broken || []) {
      const c = await vcs.getCommit(id);
      if (c && !seen.has(id)) rows.push({ id, short: id.slice(0, 8), message: c.message, author: c.author, time: new Date(c.time).toISOString(), marks: ['kept: failed to start'] });
    }
    rows.sort((a, b) => b.time.localeCompare(a.time));
    versions.replaceChildren(...rows.map((c) => el('div', { className: 'ver' },
      el('div', null,
        el('div', { className: 'msg' }, c.message, ...c.marks.map((m) => el('span', { className: 'mark' }, m === 'upstream' ? 'factory' : m === 'good' ? 'last working' : m === 'HEAD' ? 'current' : m))),
        el('div', { className: 'small muted' }, `${c.short} · ${c.author} · ${new Date(c.time).toLocaleString()}`)),
      act('Restore', async () => { await vcs.restore(c.id, 'user'); say(`Restored ${c.short}. Press “Start the app”.`); await paintVersions(); }))));
  }

  const restoreAndStart = async (ref, label) => {
    const st = await vcs.status();
    if (st.dirty) await vcs.commit({ message: 'Saved before restore (recovery)', author: 'user' });
    await vcs.restore(ref, 'user');
    say(`${label} restored. Starting…`);
    await ctx.start();
  };

  root.replaceChildren(el('div', { className: 'wrap' },
    el('h1', null, 'WallyCan recovery'),
    el('p', { className: 'muted' }, ctx.reason, ' Your conversations, skills, memory and settings are untouched; only the app’s code is involved here.'),
    ctx.error && el('pre', { className: 'err' }, ctx.error),

    el('h2', null, 'Repair'),
    el('div', { className: 'row' },
      act('Start the app', () => ctx.start(), 'primary'),
      act('Restore last working version', () => restoreAndStart('good', 'Last working version')),
      act('Reset code to factory', () => restoreAndStart('upstream', 'Factory code'), 'danger')),
    el('div', { className: 'row' }, status),

    el('h2', null, 'Your data'),
    el('div', { className: 'row' },
      act('Download everything (.zip)', async () => { downloadBytes(exportName(), await exportZip({ includeSecrets: false, includeCode: true }), 'application/zip'); say('Downloaded: data, app code and its full history (API keys left out).'); }),
      act('Download with API keys', async () => downloadBytes(exportName(), await exportZip({ includeSecrets: true, includeCode: true }), 'application/zip')),
      act('Restore from a backup .zip (data and code)', async () => {
        const input = el('input', { type: 'file', accept: '.zip' });
        input.onchange = async () => {
          if (!input.files[0]) return;
          try {
            const c = await importZip(new Uint8Array(await input.files[0].arrayBuffer()), { includeCode: true });
            if (c.code && (await vcs.status()).dirty) await vcs.commit({ message: `Code restored from backup ${input.files[0].name}`.slice(0, 120), author: 'user' });
            say(`Restored ${c.conversations} conversations, ${c.skills} skills, ${c.memories} memories, ${c.widgets} widgets, ${c.code} code files.`);
            await paintVersions();
          } catch (err) { say(`Failed: ${err.message}`); }
        };
        input.click();
      })),

    el('h2', null, 'Versions of the app code'),
    versions,

    el('h2', null, 'Repair assistant'),
    el('p', { className: 'small muted' }, 'A minimal agent that can read and edit the app’s files and try starting it. It uses the model selected in your settings.'),
    chatBox(ctx, paintVersions)));
  await paintVersions();
}

// ---------- minimal repair agent ----------
const TOOLS = {
  list_files: { d: 'List the app’s code files (paths relative to app/).', p: {}, run: async () => (await fs.walk(vcs.TREE)).map((f) => `${f.path.slice(4)} (${f.data.length} bytes)`).join('\n') },
  read_file: { d: 'Read a code file. Optional 1-based line range.', p: { path: 'string', from: 'integer', to: 'integer' }, req: ['path'], run: async ({ path, from, to }) => {
    const t = await fs.readText(`app/${path}`);
    if (t == null) throw new Error(`No file ${path}`);
    const lines = t.split('\n');
    const a = Math.max(1, from || 1);
    const b = Math.min(lines.length, to || a + 399);
    return `${path} lines ${a}-${b} of ${lines.length}\n${lines.slice(a - 1, b).map((l, i) => `${a + i}\t${l}`).join('\n')}`;
  } },
  edit_file: { d: 'Replace an exact, unique piece of text in a code file.', p: { path: 'string', old_text: 'string', new_text: 'string' }, req: ['path', 'old_text', 'new_text'], run: async ({ path, old_text, new_text }) => {
    const t = await fs.readText(`app/${path}`);
    if (t == null) throw new Error(`No file ${path}`);
    const n = t.split(old_text).length - 1;
    if (n !== 1) throw new Error(`old_text occurs ${n} times; it must occur exactly once`);
    await fs.writeText(`app/${path}`, t.replace(old_text, () => new_text));
    return 'Edited.';
  } },
  write_file: { d: 'Create or overwrite a code file.', p: { path: 'string', content: 'string' }, req: ['path', 'content'], run: async ({ path, content }) => {
    if (path.includes('..')) throw new Error('Bad path');
    await fs.writeText(`app/${path}`, content);
    return 'Written.';
  } },
  history: { d: 'List saved versions of the code, newest first.', p: {}, run: async () => JSON.stringify(await vcs.log(20), null, 1) },
  diff: { d: 'Show differences between two versions. Names: HEAD, good (last working), upstream (factory), worktree (files as they are now), or a commit id.', p: { from: 'string', to: 'string' }, run: async ({ from, to }) => (await vcs.diff(from || 'good', to || 'worktree')).slice(0, 12000) },
  restore: { d: 'Replace the code with a saved version (good, upstream, or a commit id). The current files are saved as a version first.', p: { version: 'string' }, req: ['version'], run: async ({ version }) => {
    if ((await vcs.status()).dirty) await vcs.commit({ message: 'Saved before restore (repair assistant)', author: 'recovery' });
    const r = await vcs.restore(version, 'recovery');
    return `Restored ${r.restored.slice(0, 8)}.`;
  } },
  try_start: { d: 'Try starting the app with the files as they are now. Returns ok, or the error.', p: {}, run: async (_, ctx) => {
    const r = await ctx.tryBoot();
    if (r.ok) await vcs.commit({ message: 'Repaired in recovery mode', author: 'recovery' });
    return r.ok ? 'The app starts. Tell the user to press “Start the app”.' : `Still failing:\n${r.error}`;
  } },
};

const specs = Object.entries(TOOLS).map(([name, t]) => ({
  type: 'function',
  function: { name, description: t.d, parameters: { type: 'object', properties: Object.fromEntries(Object.entries(t.p).map(([k, v]) => [k, { type: v }])), required: t.req || [] } },
}));

function chatBox(ctx, onChange) {
  const log = el('div', { id: 'rc-log' });
  const input = el('textarea', { id: 'rc-input', rows: 2, placeholder: 'e.g. “Work out why the app will not start and fix it.”' });
  const add = (cls, text) => { log.append(el('div', { className: cls }, text)); log.scrollTop = log.scrollHeight; };
  const messages = [{
    role: 'system',
    content: `You are the repair assistant of WallyCan, a Chrome extension whose app code lives in the browser's private file system and can be modified by its own agent. The app's code failed to start, or the user opened recovery mode. Your only job is to get the app starting again while keeping the user's changes where possible.
Situation: ${ctx.reason}${ctx.error ? `\nStart-up error:\n${ctx.error}` : ''}
The entry point is js/app.js (ES modules, relative imports); it must call HOST.ready() once started. index.html is the page body; css/*.css are styles.
Approach: read the error, use diff (good → worktree) to see what changed since it last worked, make the smallest fix, then try_start. If you cannot fix it in a few attempts, restore "good" and say what was lost. Be brief.`,
  }];
  let busy = false;

  async function send() {
    const text = input.value.trim();
    if (!text || busy) return;
    busy = true;
    input.value = '';
    add('u', text);
    messages.push({ role: 'user', content: text });
    try {
      const s = await fs.readJSON('settings.json', {});
      const p = (s.providers || []).find((x) => x.id === s.current?.providerId);
      if (!p || !s.current?.model) throw new Error('No model is configured in settings, so the assistant is unavailable. Use the buttons above.');
      const base = String(p.baseUrl).trim().replace(/\/+$/, '');
      for (let step = 0; step < 25; step++) {
        const res = await (base === 'chatgpt:' ? chatgptFetch : fetch)(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey.trim()}` } : {}) },
          body: JSON.stringify({ model: s.current.model, messages, tools: specs }),
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${j.error?.message || JSON.stringify(j).slice(0, 300)}`);
        const m = j.choices?.[0]?.message;
        if (!m) throw new Error('The model returned no message.');
        messages.push({ role: 'assistant', content: m.content || null, ...(m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}) });
        if (m.content) add('a', m.content);
        if (!m.tool_calls?.length) break;
        for (const call of m.tool_calls) {
          let out;
          try {
            const args = JSON.parse(call.function.arguments || '{}');
            add('t', `→ ${call.function.name} ${JSON.stringify(args).slice(0, 140)}`);
            const tool = TOOLS[call.function.name];
            if (!tool) throw new Error(`Unknown tool ${call.function.name}`);
            out = String(await tool.run(args, ctx));
          } catch (e) { out = `Error: ${e.message}`; }
          messages.push({ role: 'tool', tool_call_id: call.id, content: out.slice(0, 16000) });
        }
        await onChange();
      }
    } catch (e) {
      add('t', e.message);
    }
    busy = false;
  }

  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
  return el('div', null, log, el('div', { className: 'row' }, input), el('div', { className: 'row' }, el('button', { className: 'primary', onclick: send }, 'Send')));
}
