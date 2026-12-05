// End-to-end smoke test: loads the unpacked extension in a Chromium build, drives the real
// side panel page over CDP against a fake OpenAI-compatible server.
//   node tests/smoke.mjs /path/to/chromium-binary
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = process.argv[2];
if (!bin) { console.error('usage: node tests/smoke.mjs <chromium binary>'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fake model server + test page ----------
const seen = { origins: [], bodies: [] };
const PAGE = `<!doctype html><title>Test page</title>
<label>Name <input id="name" placeholder="Your name"></label>
<select id="color"><option>Red</option><option>Green</option></select>
<button onclick="document.getElementById('out').textContent = 'Hello ' + document.getElementById('name').value + ' / ' + document.getElementById('color').value">Greet</button>
<div id="out">nothing yet</div>
<script>
  navigator.modelContext?.registerTool({ name: 'add', description: 'Add numbers', inputSchema: { type: 'object' },
    execute: async ({ a, b }) => ({ content: [{ type: 'text', text: String(a + b) }] }) });
</script>`;

const server = http.createServer(async (req, res) => {
  if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(PAGE); }
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: Array.from({ length: 3000 }, (_, i) => ({ id: `vendor${i % 40}/model-${i}`, name: `Model ${i}`, context_length: 128000, pricing: { prompt: '0.000001', completion: '0.000002' } })) }));
  }
  if (req.url === '/v1/chat/completions') {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    seen.origins.push(req.headers.origin ?? null);
    seen.bodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, extra = {}) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}\n\n`);
    const toolMsgs = body.messages.filter((m) => m.role === 'tool');
    if (!toolMsgs.length) {
      send({ role: 'assistant', content: 'Let me look.' });
      send({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'tabs_list', arguments: '' } }] });
      send({ tool_calls: [{ index: 0, function: { arguments: '{}' } }] });
      send({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'browser_js', arguments: '{"code":"const t = await chrome.tabs' } }] });
      send({ tool_calls: [{ index: 1, function: { arguments: '.query({}); console.log(\\"hi\\"); return t.length;"}' } }] });
      send({}, { finish_reason: 'tool_calls' });
    } else {
      for (const w of ['All ', 'done: ', '**ok**']) send({ content: w });
      send({}, { finish_reason: 'stop' });
    }
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\ndata: [DONE]\n\n`);
    return res.end();
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---------- browser ----------
const profile = mkdtempSync(path.join(tmpdir(), 'wallycan-smoke-'));
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(bin, [
  '--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
  `--disable-extensions-except=${root}`, `--load-extension=${root}`,
  '--no-first-run', '--no-default-browser-check', `${base}/page`,
], { stdio: 'ignore' });

const targets = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  const errors = [];
  let id = 0;
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return new Promise((resolve) => { ws.onopen = () => resolve({ send, evaluate, errors, close: () => ws.close() }); });
}

async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(150);
  }
}

let failed = false;
try {
  // Chromium ships component extensions too; find ours by manifest name.
  const extId = await until(async () => {
    for (const t of (await targets()).filter((x) => x.type === 'service_worker')) {
      const c = await connect(t.webSocketDebuggerUrl);
      const name = await c.evaluate('chrome.runtime.getManifest().name').catch(() => '');
      c.close();
      if (name === 'WallyCan') return new URL(t.url).host;
    }
  }, 'extension service worker');
  console.log('extension loaded:', extId);
  const pageTab = (await targets()).find((t) => t.url === `${base}/page`);
  assert.ok(pageTab, 'test page open');

  const created = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const panel = await connect(created.webSocketDebuggerUrl);
  await panel.send('Runtime.enable');
  await panel.send('Page.navigate', { url: `chrome-extension://${extId}/panel.html` });
  await until(() => panel.evaluate(`!!document.querySelector('.welcome')`), 'panel boot').catch(async (e) => {
    console.error('panel url:', await panel.evaluate('location.href'), '\nbody:', await panel.evaluate('document.body.innerText.slice(0, 500)'), '\nerrors:', panel.errors);
    throw e;
  });
  console.log('✓ panel boots');

  // Point the OpenAI-compatible provider at the fake server.
  await panel.evaluate(`(async () => {
    const st = await import('/js/state.js');
    const p = st.providerById('openai-compat');
    p.baseUrl = ${JSON.stringify(base + '/v1')};
    st.rememberModel('openai-compat', 'vendor1/model-1', 'Model 1');
    return true;
  })()`);

  // --- tools against the real test page ---
  const tabId = await panel.evaluate(`chrome.tabs.query({ url: ${JSON.stringify(base + '/*')} }).then((t) => t[0].id)`);
  const tool = (name, args) => panel.evaluate(`(async () => {
    const { TOOLS } = await import('/js/tools.js');
    const images = [];
    const r = await TOOLS.find((t) => t.name === ${JSON.stringify(name)}).run(${JSON.stringify({ tabId, ...args })}, { signal: new AbortController().signal, attachImage: (u) => { images.push(u.slice(0, 30)); return true; } });
    return { r, images };
  })()`);

  await panel.evaluate(`chrome.tabs.reload(${tabId})`); // so the WebMCP shim (registered at boot) is injected
  await sleep(800);
  const snap = (await tool('page_snapshot', {})).r;
  console.log(snap);
  const ref = (label) => Number(snap.split('\n').find((l) => l.includes(label)).match(/^\[(\d+)\]/)[1]);
  assert.match(snap, /input:text "Name"/);
  await tool('type_text', { ref: ref('input:text'), text: 'Wally' });
  assert.match((await tool('type_text', { ref: ref('select'), text: 'green' })).r, /selected "Green"/);
  await tool('click', { ref: ref('button "Greet"') });
  const read = (await tool('read_page', { selector: '#out' })).r;
  assert.equal(read.text, 'Hello Wally / Green');
  console.log('✓ snapshot → type → select → click → read');

  assert.equal((await tool('page_js', { code: 'return document.title + 1' })).r, 'Test page1');
  await tool('type_text', { ref: ref('input:text'), text: 'Bob', clear: true });
  assert.equal((await tool('page_js', { code: 'return document.getElementById("name").value' })).r, 'Bob');
  await tool('press_key', { key: 'Control+a' });
  await tool('press_key', { key: 'Backspace' });
  assert.equal((await tool('page_js', { code: 'return document.getElementById("name").value' })).r, '');
  console.log('✓ page_js, clear, key presses');

  const shot = await tool('screenshot', {});
  assert.match(shot.r, /Captured \d+x\d+/);
  assert.equal(shot.images[0].startsWith('data:image/jpeg;base64,'), true);
  console.log('✓ screenshot');

  const wm = (await tool('webmcp_list_tools', {})).r;
  assert.deepEqual(wm.tools.map((t) => t.name), ['add']);
  assert.equal((await tool('webmcp_call_tool', { name: 'add', arguments: { a: 2, b: 3 } })).r, '5');
  console.log('✓ WebMCP list + call');

  const bjs = (await tool('browser_js', { code: `
    const tabs = await chrome.tabs.query({});
    const id = await chrome.runtime.id();
    const title = await pageEval(${tabId}, 'return document.title');
    const f = await xfetch(${JSON.stringify(base + '/page')});
    console.log('tabs', tabs.length);
    return { n: tabs.length, id, title, status: f.status, a: args };` })).r;
  assert.match(bjs, /"title": "Test page"/);
  assert.match(bjs, /"status": 200/);
  assert.match(bjs, new RegExp(extId));
  assert.match(bjs, /--- console ---\ntabs \d/);
  const bad = await tool('browser_js', { code: 'await chrome.nope.thing()' }).catch((e) => e.message);
  assert.match(bad, /chrome\.nope\.thing is not available/);
  const slow = await tool('browser_js', { code: 'await sleep(5000)', timeoutMs: 300 }).catch((e) => e.message);
  assert.match(slow, /Timed out/);
  assert.match((await tool('browser_js', { code: 'return 1 + 1' })).r, /^2$/);
  console.log('✓ browser_js bridge (chrome.*, pageEval, xfetch, console, errors, timeout recovery)');

  // --- skills + export/import on OPFS ---
  await tool('skill_save', { name: 'Count Tabs', description: 'Counts tabs', instructions: 'run it', code: 'return (await chrome.tabs.query({})).length * (args.mult || 1);' });
  assert.match((await tool('skill_run', { name: 'count-tabs', args: { mult: 10 } })).r, /^\d+0$/);
  const data = await panel.evaluate(`(async () => {
    const st = await import('/js/state.js');
    const { readZip } = await import('/js/zip.js');
    st.providerById('openrouter').apiKey = 'sk-secret';
    const names = async (o) => { const f = await readZip(await st.exportAll(o)); return { paths: f.map((x) => x.path).sort(), leak: f.some((x) => new TextDecoder().decode(x.data).includes('sk-secret')) }; };
    const redacted = await names({});
    const full = await names({ includeSecrets: true });
    const zip = await st.exportAll({});
    await st.deleteSkill('count-tabs');
    const counts = await st.importAll(zip);
    return { redacted, full, counts, skills: (await st.listSkills()).map((s) => s.name), key: st.providerById('openrouter').apiKey };
  })()`);
  assert.ok(data.redacted.paths.includes('skills/count-tabs.json') && data.redacted.paths.includes('settings.json'));
  assert.equal(data.redacted.leak, false);
  assert.equal(data.full.leak, true);
  assert.deepEqual(data.skills, ['count-tabs', 'creating-skills', 'using-memory'], 'built-in skills seeded');
  assert.equal(data.key, 'sk-secret', 'import keeps existing key when export was redacted');
  console.log('✓ skills, export (redacted + full), import');

  // --- memory ---
  assert.match((await tool('memory_write', { name: 'Tab Prefs', type: 'feedback', description: 'How to tidy tabs', content: 'Never close pinned tabs.\n**Why:** they hold work sessions.' })).r, /Saved memory "tab-prefs"/);
  assert.match((await tool('memory_write', { name: 'tab-prefs', type: 'feedback', description: 'How to tidy tabs', content: 'Never close pinned tabs. Group by project.' })).r, /Updated/);
  assert.match(await tool('memory_write', { name: 'x', type: 'nope', description: 'd', content: 'c' }).catch((e) => e.message), /type must be one of/);
  const memList = (await tool('memory_list', {})).r;
  assert.equal(memList.length, 1);
  assert.equal(memList[0].type, 'feedback');
  assert.equal((await tool('memory_read', { name: 'tab-prefs' })).r.content, 'Never close pinned tabs. Group by project.');
  const memData = await panel.evaluate(`(async () => {
    const st = await import('/js/state.js');
    const { readZip } = await import('/js/zip.js');
    const files = await readZip(await st.exportAll({}));
    const raw = new TextDecoder().decode(files.find((f) => f.path === 'memory/tab-prefs.md').data);
    const zip = await st.exportAll({});
    await st.deleteMemory('tab-prefs');
    const gone = (await st.listMemories()).length;
    const counts = await st.importAll(zip);
    return { raw, gone, memories: counts.memories, back: (await st.listMemories()).map((m) => m.name), prompt: await st.memoryForPrompt() };
  })()`);
  assert.match(memData.raw, /^---\nname: tab-prefs\ndescription: How to tidy tabs\ntype: feedback\nupdated: \d{4}-\d\d-\d\d\n---\n\nNever close/);
  assert.equal(memData.gone, 0);
  assert.equal(memData.memories, 1);
  assert.deepEqual(memData.back, ['tab-prefs']);
  assert.match(memData.prompt, /## tab-prefs \[feedback, updated .*\]\nNever close pinned tabs/);
  console.log('✓ memory: write, update, read, markdown on disk, export/import');

  // --- model picker with 3000 models ---
  await panel.evaluate(`document.getElementById('btn-model').click()`);
  await until(() => panel.evaluate(`document.querySelector('.mp-foot span').textContent.startsWith('3000')`), 'model list');
  const picker = await panel.evaluate(`(async () => {
    const input = document.querySelector('.mp-panel input');
    const recent = document.querySelector('.mp-header').textContent;
    const domRows = document.querySelectorAll('.mp-row').length;
    const t = performance.now();
    for (const q of ['m', 'mo', 'model-2', 'model-29', 'vendor7 287']) { input.value = q; input.dispatchEvent(new Event('input')); }
    const ms = (performance.now() - t) / 5;
    const first = document.querySelector('.mp-row .mp-sub').textContent;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const st = await import('/js/state.js');
    return { recent, domRows, ms, first, current: st.S.settings.current.model, recents: st.S.settings.recents.map((r) => r.model), open: !!document.querySelector('.mp-panel') };
  })()`);
  console.log('picker:', picker);
  assert.equal(picker.recent, 'Recently used');
  assert.ok(picker.domRows < 40, 'list is virtualized');
  assert.ok(picker.ms < 16, 'search + render under a frame');
  assert.equal(picker.current, 'vendor7/model-287');
  assert.deepEqual(picker.recents, ['vendor7/model-287', 'vendor1/model-1']);
  assert.equal(picker.open, false);
  console.log('✓ model picker (virtualized, fast search, recents)');

  // --- full agent run through the UI, including an approval ---
  await panel.evaluate(`(() => { const i = document.getElementById('input'); i.value = 'How many tabs?'; document.getElementById('btn-send').click(); })()`);
  await until(() => panel.evaluate(`!!document.querySelector('.approval')`), 'approval card');
  assert.match(await panel.evaluate(`document.querySelector('.approval').textContent`), /browser_js/);
  await panel.evaluate(`document.querySelector('.approval .primary').click()`);
  await until(() => panel.evaluate(`document.getElementById('btn-send').textContent === 'Send' && document.querySelectorAll('.msg.assistant').length === 2`), 'run to finish');
  const run = await panel.evaluate(`(async () => {
    const st = await import('/js/state.js');
    const c = st.S.conv;
    const saved = await st.loadConv(c.id);
    return {
      roles: c.messages.map((m) => m.role), tools: c.messages.filter((m) => m.role === 'tool').map((m) => [m._name, m._error || false, m.content.slice(0, 40)]),
      final: document.querySelectorAll('.msg.assistant')[1].querySelector('.md').innerHTML,
      cards: document.querySelectorAll('.tool.ok').length, traj: c.trajectory.map((e) => e.kind), usage: c.usage,
      savedMsgs: saved.messages.length, index: st.S.index.map((x) => x.title),
    };
  })()`);
  console.log('run:', JSON.stringify(run));
  assert.deepEqual(run.roles, ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.equal(run.tools[0][1], false);
  assert.equal(run.tools[1][1], false);
  assert.match(run.tools[1][2], /^\d+\n--- console ---\nhi/);
  assert.match(run.final, /All done: <b>ok<\/b>/);
  assert.equal(run.cards, 2);
  assert.deepEqual(run.traj, ['user', 'llm', 'tool', 'approval', 'tool', 'llm']);
  assert.deepEqual(run.usage, { prompt: 200, completion: 40 });
  assert.equal(run.savedMsgs, 5);
  assert.deepEqual(run.index, ['How many tabs?']);
  // --- searching past conversations (from a new chat, so the one above is "past") ---
  await panel.evaluate(`document.getElementById('btn-new').click()`);
  const today = new Date(); const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const listAll = (await tool('conversations_search', {})).r;
  assert.equal(listAll.total, 1);
  assert.equal(listAll.conversations[0].title, 'How many tabs?');
  const hit = (await tool('conversations_search', { query: 'DONE all' })).r;
  assert.equal(hit.total, 1);
  assert.match(hit.conversations[0].snippets.join('|'), /assistant: All done: \*\*ok\*\*/);
  assert.equal((await tool('conversations_search', { query: 'zebra' })).r.total, 0);
  assert.equal((await tool('conversations_search', { after: ymd(today), before: ymd(today) })).r.total, 1);
  assert.equal((await tool('conversations_search', { before: ymd(new Date(today - 864e5)) })).r.total, 0);
  assert.equal((await tool('conversations_search', { after: ymd(new Date(+today + 864e5)) })).r.total, 0);
  const transcript = (await tool('conversation_read', { id: hit.conversations[0].id })).r;
  assert.match(transcript, /USER: How many tabs\?[\s\S]*tools used: tabs_list, browser_js[\s\S]*ASSISTANT: All done/);
  console.log('✓ conversation list, text search, date filter, read');

  const second = seen.bodies[1];
  assert.equal(second.messages[0].role, 'system');
  assert.ok(second.messages[0].content.includes('count-tabs (runnable): Counts tabs'), 'skills listed in system prompt');
  assert.ok(second.tools.some((t) => t.function.name === 'browser_js'));
  assert.ok(second.messages[0].content.includes('## tab-prefs [feedback'), 'memory shown in system prompt');
  assert.ok(second.messages[0].content.includes('- using-memory:') && second.messages[0].content.includes('- creating-skills:'), 'built-in skills listed');
  for (const n of ['memory_write', 'memory_read', 'memory_list', 'memory_delete', 'conversations_search', 'conversation_read', 'skill_save']) assert.ok(second.tools.some((t) => t.function.name === n), `${n} offered`);
  assert.ok(second.messages.every((m) => Object.keys(m).every((k) => !k.startsWith('_'))), 'no private fields sent');
  assert.deepEqual(seen.origins, [null, null], 'Origin header stripped for localhost');
  console.log('✓ agent run: streaming, tool calls, approval, trajectory, persistence');

  // --- other views render ---
  for (const v of ['trajectory', 'skills', 'memory', 'settings', 'chat']) {
    await panel.evaluate(`document.querySelector('#tabs [data-view=${v}]').click()`);
    await sleep(250);
    assert.ok(await panel.evaluate(`document.getElementById('view').children.length > 0`), `${v} view renders`);
  }
  assert.ok(await panel.evaluate(`(document.querySelector('#tabs [data-view=settings]').click(), document.querySelectorAll('.toolrow').length > 15)`));
  await panel.evaluate(`document.getElementById('btn-history').click()`);
  assert.equal(await panel.evaluate(`document.querySelectorAll('#drawer-list .conv').length`), 1);
  assert.equal(await panel.evaluate(`document.getElementById('drawer-list').textContent.includes('false')`), false, 'no stray text in the drawer');
  await panel.evaluate(`(() => { const i = document.getElementById('drawer-search'); i.value = 'zzz'; i.dispatchEvent(new Event('input')); })()`);
  assert.equal(await panel.evaluate(`document.getElementById('drawer-list').textContent`), 'No matches.');
  console.log('✓ trajectory, skills, settings, history views');

  if (process.env.SHOTS) { // optional screenshots at side-panel width
    const { writeFileSync } = await import('node:fs');
    await panel.evaluate(`document.getElementById('drawer').hidden = true`);
    await panel.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 760, deviceScaleFactor: 2, mobile: false });
    for (const v of ['skills', 'memory', 'settings']) {
      await panel.evaluate(`document.querySelector('#tabs [data-view=${v}]').click()`);
      await sleep(300);
      const shot = await panel.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(process.env.SHOTS, `${v}.png`), Buffer.from(shot.data, 'base64'));
    }
    await panel.evaluate(`(document.querySelector('#tabs [data-view=chat]').click(), document.getElementById('btn-history').click())`);
    await sleep(400);
    writeFileSync(path.join(process.env.SHOTS, 'drawer.png'), Buffer.from((await panel.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  }

  assert.deepEqual(panel.errors, [], 'no console errors or uncaught exceptions in the panel');
  console.log('\nSMOKE TEST PASSED');
} catch (e) {
  failed = true;
  console.error('\nSMOKE TEST FAILED\n', e);
} finally {
  chrome.kill();
  server.close();
  await sleep(300);
  try { rmSync(profile, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
}
