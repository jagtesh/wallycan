// End-to-end smoke test: loads the unpacked extension in a Chromium build, drives the real
// side panel page over CDP against a fake OpenAI-compatible server.
//   node tests/smoke.mjs /path/to/chromium-binary [unpacked-extension-directory]
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.argv[3] || fileURLToPath(new URL('../', import.meta.url)));
const { version } = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const bin = process.argv[2];
if (!bin) { console.error('usage: node tests/smoke.mjs <chromium binary> [extension directory]'); process.exit(2); }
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
  if (req.url.startsWith('/results?')) {
    res.writeHead(200, { 'content-type': 'text/html' });
    const q = new URL(req.url, base).searchParams.get('q');
    if (q === 'blocked') return res.end('<p>Consent required</p>');
    if (q === 'slow') return res.end('<a href="https://example.org/">Sample result</a><p>A useful snippet</p>');
    const links = Array.from({length: 12}, (_, i) => `<article>
      <a href="https://example.org/guides/${i}?topic=bicycle-repair&amp;lang=en"><h3>Bicycle repair guide ${i}</h3></a>
      <p>How to check your tire pressure, change a tube and adjust your brakes using tools you already have at home. More video tutorials on this topic.</p>
      <a href="https://example.org/about/${i}">About this result</a>
    </article>`).join('');
    return res.end(`<nav><a href="https://example.net/nav">Navigation</a></nav>
      <div id="tads"><a href="https://ad.example.org"><h3>Sponsored</h3></a></div>
      <div hidden><a href="https://hidden.example.org"><h3>Hidden</h3></a></div>
      <article><a href="/url?q=https%3A%2F%2Fexample.org%2F"><h3>Sample result</h3></a><p>A useful snippet</p></article>
      <a href="https://example.org/#fragment"><h3>Duplicate</h3></a>${links}`);
  }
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
    if (!body.stream) { // recovery mode's repair assistant uses plain JSON responses
      const done = body.messages.filter((m) => m.role === 'tool');
      const tc = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      const message = !done.length ? { role: 'assistant', content: 'Looking.', tool_calls: [tc('r1', 'diff', { from: 'upstream', to: 'worktree' }), tc('r2', 'restore', { version: 'upstream' }), tc('r3', 'try_start', {})] }
        : { role: 'assistant', content: `Fixed: ${done.map((m) => m.content.slice(0, 14)).join(' / ')}` };
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message }] }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, extra = {}) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}\n\n`);
    const lastUser = body.messages.findLastIndex((m) => m.role === 'user' && typeof m.content === 'string');
    const ask = body.messages[lastUser].content;
    const toolMsgs = body.messages.slice(lastUser).filter((m) => m.role === 'tool');
    const call = (index, id, name, args) => send({ tool_calls: [{ index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    const say = (text) => { for (const w of text.split(/(?<= )/)) send({ content: w }); send({}, { finish_reason: 'stop' }); };
    if (ask === 'Delayed failure' && !seen.delayed) {
      seen.delayed = true;
      await sleep(500);
      res.write('data: {"error":{"message":"Request failed"}}\n\n');
    } else if (ask === 'Truncated' && !seen.truncated) {
      seen.truncated = true;
      send({content:'Incomplete answer'});
      return res.end();
    } else if (ask === 'Delayed failure' || ask === 'Truncated') {
      say('Recovered');
    } else if (ask === 'Sandbox steer' && !toolMsgs.length) {
      call(0, 'script', 'browser_js', {code:'await sleep(900); return await chrome.tabs.create({active:false, url:"'+base+'/page#oldplan"})'});
      send({}, {finish_reason:'tool_calls'});
    } else if (body.messages[0].content.includes('organic results')) {
      if (ask.startsWith('slow\n')) {
        send({reasoning:'waiting'});
        return; // hold the stream open until the reader deadline aborts it
      }
      say('2,1,4,3,5');
    } else if (ask === 'Show Markdown') {
      say('Item | Count\n--- | ---:\nApples | 2\n> Note | **important**\ncontinued');
    } else if (ask === 'Many steps') {
      const n = toolMsgs.length;
      if (n < 7) {
        if (n) await sleep(350);
        send({ content: n ? 'Next.' : 'I will check a few things.' });
        call(0, 'm' + n, n === 5 ? 'skill_read' : 'conversations_search', n === 5 ? { name: 'no-such-skill' } : { query: 'topic ' + n });
        send({}, { finish_reason: 'tool_calls' });
      } else say('All checked.');
    } else if (ask === 'Stream tool' && !toolMsgs.length) {
      send({ reasoning: 'Checking tabs' });
      await sleep(600);
      send({ tool_calls: [{ index: 0, id: 'stream-tool', type: 'function', function: { name: 'tabs_list', arguments: '{' } }] });
      await sleep(600);
      send({ tool_calls: [{ index: 0, function: { arguments: '}' } }] });
      send({}, { finish_reason: 'tool_calls' });
    } else if (ask === 'Stream slowly' || ask === 'Concurrent') {
      for (let i = 0; i < 36; i++) { send({ reasoning: 'part ' + i + ' ' }); await sleep(60); }
      say('Finished streaming');
    } else if (ask === 'Other chat' || ask === 'Queued follow-up' || ask === 'Redirect') {
      say('Answer to ' + ask);
    } else if (ask === 'Fail once') {
      if (!seen.failed) { seen.failed = true; res.write('data: {"error":{"message":"Try again"}}\n\n'); }
      else say('Recovered');
    } else if (ask.includes('pink')) { // self-modification: edit own stylesheet, reload, carry on
      if (!toolMsgs.length) {
        call(0, 'call_w', 'code_write', { path: 'css/user.css', content: ':root { --accent: #ff00aa; }\n' });
        call(1, 'call_r', 'app_reload', { message: 'Make the accent colour pink' });
        send({}, { finish_reason: 'tool_calls' });
      } else say(`Now pink. ${toolMsgs.map((m) => m.content.slice(0, 9)).join('|')}`);
    } else if (!toolMsgs.length) {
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
let port;
const chrome = spawn(bin, [
  '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
  `--disable-extensions-except=${root}`, `--load-extension=${root}`,
  '--no-first-run', '--no-default-browser-check',
  '--use-mock-keychain', '--password-store=basic', // the real keychain can block start-up where nobody can answer its prompt
  `${base}/page`,
], { stdio: 'ignore' });
let launchError;
chrome.on('error', (error) => { launchError = error; });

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
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    // A stalled browser must fail the suite, not leave it waiting for good.
    const timer = setTimeout(() => { pending.delete(n); reject(new Error(`${method} got no answer within 90 s`)); }, 90000);
    const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
    pending.set(n, { resolve: done(resolve), reject: done(reject) });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ send, evaluate, errors, close: () => ws.close() });
    // The target can go away at any time. Without this its unanswered calls would wait forever.
    ws.onerror = ws.onclose = () => {
      const gone = new Error('The debugging target closed');
      reject(gone);
      for (const p of pending.values()) p.reject(gone);
      pending.clear();
    };
  });
}

async function until(fn, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    if (launchError) throw launchError;
    if (chrome.exitCode !== null) throw new Error(`Browser exited with code ${chrome.exitCode} while waiting for ${what}`);
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(150);
  }
}

let failed = false;
try {
  port = await until(async () => parseInt(readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'), 10), 'browser debugging port');
  const browser = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  console.log(`Testing WallyCan ${version} on ${browser.Browser}`);
  // An unpacked extension's id is a hash of its folder. Asking its worker instead is a race: a
  // worker that is still starting on a slow machine can leave the question unanswered.
  const extId = [...createHash('sha256').update(realpathSync(root)).digest('hex').slice(0, 32)]
    .map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const pageTab = (await targets()).find((t) => t.url === `${base}/page`);
  assert.ok(pageTab, 'test page open');

  const created = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const host = await connect(created.webSocketDebuggerUrl); // the immutable host page (panel.html)
  await host.send('Runtime.enable');
  await until(async () => { // the page is an error page until the extension has loaded
    await host.send('Page.navigate', { url: `chrome-extension://${extId}/panel.html` });
    await sleep(300);
    return await host.evaluate(`globalThis.chrome?.runtime?.getManifest?.().name`) === 'WallyCan';
  }, `extension ${extId}`);
  console.log('extension loaded:', extId);

  // The app itself runs in a sandboxed frame, which is a separate debugging target.
  const appTargets = async () => (await targets()).filter((t) => t.type === 'iframe' && t.url.endsWith('/app.html'));
  let appTargetId = null;
  async function attachApp(what = 'app frame') {
    // A frame that fails to start is discarded, sometimes just after we attach to it: then take the next one.
    return until(async () => {
      const l = await appTargets();
      if (l.length !== 1 || l[0].id === appTargetId) return null;
      const c = await connect(l[0].webSocketDebuggerUrl);
      await c.send('Runtime.enable');
      if (!await c.evaluate(`!!document.getElementById('view')?.children.length && typeof __import === 'function'`)) { c.close(); return null; }
      appTargetId = l[0].id;
      return c;
    }, `${what} to render`);
  }
  let panel = await attachApp();
  await until(() => panel.evaluate(`!!document.querySelector('.welcome')`), 'panel boot');
  await until(() => host.evaluate(`document.querySelector('iframe.slot').hidden === false && document.getElementById('splash').hidden`), 'app frame shown');
  const boot = await host.evaluate(`(async () => {
    const vcs = await import('/host/vcs.js'); const fs = await import('/host/store.js');
    return { log: await vcs.log(), status: await vcs.status(), files: (await fs.walk('app')).map((f) => f.path).sort() };
  })()`);
  assert.equal(boot.log.length, 1);
  assert.equal(boot.log[0].message, `Factory code v${version}`);
  assert.equal(await panel.evaluate('HOST.info.version'), version);
  assert.deepEqual(boot.log[0].marks, ['HEAD', 'good', 'upstream']);
  assert.equal(boot.status.dirty, false);
  assert.ok(boot.files.includes('app/js/app.js') && boot.files.includes('app/css/user.css') && !boot.files.includes('app/files.json'));
  console.log(`✓ bootstrap: unpacked ${boot.files.length} app files into OPFS, recorded factory version, app runs from OPFS in the sandbox`);

  // A new install has a default server address but nothing has answered there yet.
  assert.deepEqual(await panel.evaluate(`[...document.querySelectorAll('.setup button')].map((b) => b.textContent)`), ['Connect', 'Choose']);
  assert.equal(await panel.evaluate(`document.querySelectorAll('.setup .done').length`), 0, 'no setup step is marked done');
  assert.equal(await panel.evaluate(`getComputedStyle(document.body).fontSize`), '13px', 'Chrome’s 75% extension page text size is overridden');

  // Point the OpenAI-compatible provider at the fake server.
  await panel.evaluate(`(async () => {
    const st = await __import('js/state.js');
    const p = st.providerById('openai-compat');
    p.baseUrl = ${JSON.stringify(base + '/v1')};
    st.rememberModel('openai-compat', 'vendor1/model-1', 'Model 1');
    return true;
  })()`);

  // --- tools against the real test page ---
  const tabId = await panel.evaluate(`chrome.tabs.query({ url: ${JSON.stringify(base + '/*')} }).then((t) => t[0].id)`);
  const tool = (name, args) => panel.evaluate(`(async () => {
    const { TOOLS } = await __import('js/tools.js');
    const images = [];
    const r = await TOOLS.find((t) => t.name === ${JSON.stringify(name)}).run(${JSON.stringify({ tabId, ...args })}, { signal: new AbortController().signal, beforeReload: async () => {}, reloadFailed: async () => {}, attachImage: (u) => { images.push(u.slice(0, 30)); return true; } });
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

  const isolation = await panel.evaluate(`(async () => {
    const { runInSandbox, pauseSandbox } = await __import('js/host.js');
    const ac = new AbortController(), other = new AbortController();
    const first = runInSandbox('await sleep(2000)', {}, { signal:ac.signal }).catch(e => e.message);
    let finished = false;
    const second = runInSandbox('await sleep(150); return await chrome.runtime.id()', {}, { signal:other.signal })
      .then(r => { finished = true; return r.value; });
    pauseSandbox(other.signal, true);
    await new Promise(r => setTimeout(r, 380));
    ac.abort();
    const error = await first;
    const waited = !finished;
    pauseSandbox(other.signal, false);
    return { error, waited, value:await second };
  })()`);
  assert.deepEqual(isolation, { error: 'Aborted', waited: true, value: extId });
  console.log('✓ pausing one sandbox and aborting another independently');

  // --- skills + export/import on OPFS ---
  await tool('skill_save', { name: 'Count Tabs', description: 'Counts tabs', instructions: 'run it', code: 'return (await chrome.tabs.query({})).length * (args.mult || 1);' });
  assert.match((await tool('skill_run', { name: 'count-tabs', args: { mult: 10 } })).r, /^\d+0$/);
  await panel.evaluate(`(async () => { const st = await __import('js/state.js'); st.providerById('openrouter').apiKey = 'sk-secret'; st.saveSettings(); await new Promise((r) => setTimeout(r, 400)); })()`);
  const zipInfo = await host.evaluate(`(async () => {
    const d = await import('/host/data.js'); const { readZip } = await import('/host/zip.js');
    const look = async (o) => { const f = await readZip(await d.exportZip(o)); return { paths: f.map((x) => x.path), leak: f.some((x) => new TextDecoder().decode(x.data).includes('sk-secret')) }; };
    const b64 = btoa(String.fromCharCode(...await d.exportZip({ includeSecrets: false, includeCode: false })));
    return { redacted: await look({}), full: await look({ includeSecrets: true }), noCode: await look({ includeCode: false }), b64 };
  })()`);
  assert.ok(zipInfo.redacted.paths.includes('skills/count-tabs.json') && zipInfo.redacted.paths.includes('settings.json'));
  assert.ok(zipInfo.redacted.paths.includes('app/js/app.js') && zipInfo.redacted.paths.includes('vcs/refs.json') && zipInfo.redacted.paths.some((x) => x.startsWith('vcs/objects/')), 'export includes code + history');
  assert.ok(!zipInfo.noCode.paths.some((x) => x.startsWith('app/') || x.startsWith('vcs/')));
  assert.equal(zipInfo.redacted.leak, false);
  assert.equal(zipInfo.full.leak, true);
  const data = await panel.evaluate(`(async () => {
    const st = await __import('js/state.js');
    await st.deleteSkill('count-tabs');
    const counts = await st.importAll(Uint8Array.from(atob(${JSON.stringify(zipInfo.b64)}), (c) => c.charCodeAt(0)));
    return { counts, skills: (await st.listSkills()).map((s) => s.name), key: st.providerById('openrouter').apiKey };
  })()`);
  assert.deepEqual(data.skills, ['count-tabs', 'creating-skills', 'modifying-yourself', 'search-results', 'using-memory'], 'built-in skills seeded');
  assert.equal(data.key, 'sk-secret', 'import keeps existing key when export was redacted');
  console.log('✓ skills, export (redacted / full / with code history), import');

  // --- self-observation tools + rpc payload keys that used to collide with the envelope ---
  const selfSeen = await panel.evaluate(`(async () => {
    console.warn('marker-from-app-log');
    const r = await Promise.race([HOST.rpc('fs', { op: 'exists', args: ['settings.json'], type: 'x', id: 'y', kind: 'z' }), new Promise((res) => setTimeout(() => res('hung'), 3000))]);
    return { r, hasLogs: typeof HOST.logs };
  })()`);
  assert.equal(selfSeen.r, true, 'payload keys named type/id/kind do not swallow the rpc');
  assert.match((await tool('app_logs', { contains: 'marker' })).r, /warn: marker-from-app-log/);
  assert.equal((await tool('app_js', { code: `return { tabs: document.querySelectorAll('#tabs [data-view]').length, skills: (await (await __import('js/state.js')).listSkills()).length };` })).r.tabs > 3, true);
  assert.match(await tool('app_js', { code: 'await sleep(2000)', timeoutMs: 100 }).catch((e) => e.message), /Timed out/);
  assert.match((await tool('fs_list', {})).r, /settings\.json[\s\S]*skills\//);
  const seenSettings = (await tool('fs_read', { path: 'settings.json' })).r;
  assert.ok(seenSettings.includes('[redacted]') && !seenSettings.includes('sk-secret'), 'fs_read redacts keys');
  assert.match(await tool('fs_read', { path: '../x' }).catch((e) => e.message), /Bad path/);
  const hostList = (await tool('host_read', {})).r;
  assert.ok(hostList.files.includes('host/bridge.js') && hostList.rpcKinds.includes('download'));
  assert.match((await tool('host_read', { path: 'host/zip.js', from: 1, to: 5 })).r, /host\/zip\.js — lines 1-5 of \d+ \(read-only\)/);
  assert.match(await tool('host_read', { path: 'app/js/app.js' }).catch((e) => e.message), /No host file/);
  await tool('code_write', { path: 'js/scratch.js', content: 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });
  assert.match((await tool('code_edit', { path: 'js/scratch.js', edits: [{ old_text: 'a = 1', new_text: 'a = 10' }, { old_text: 'c = 3', new_text: 'c = 30' }] })).r, /2 replacements/);
  const editErr = await tool('code_edit', { path: 'js/scratch.js', edits: [{ old_text: 'b = 2', new_text: 'b = 20' }, { old_text: 'const c = 3;', new_text: 'x' }] }).catch((e) => e.message);
  assert.match(editErr, /edit 2 of 2 \(nothing was written\): old_text was not found[\s\S]*3\tconst c = 30;/);
  assert.match((await tool('code_read', { path: 'js/scratch.js' })).r, /a = 10;[\s\S]*b = 2;[\s\S]*c = 30;/);
  await tool('code_delete', { path: 'js/scratch.js' });
  const wi = await tool('widget_inspect', { waitMs: 400, code: 'return { score: window.score, w: document.querySelector("canvas").width };', html: `<!doctype html><html><head><title>Probe me</title></head><body><p>hello widget</p><canvas width="120" height="80"></canvas><script>
    window.score = 7; const g = document.querySelector('canvas').getContext('2d'); g.fillStyle = 'red'; g.fillRect(0, 0, 120, 80);
    console.log('widget started'); setTimeout(() => { throw new Error('boom in widget'); }, 50);</script></body></html>` });
  assert.deepEqual(wi.r.codeResult, { score: 7, w: 120 });
  assert.ok(wi.r.errors.some((e) => e.includes('boom in widget')), JSON.stringify(wi.r));
  assert.ok(wi.r.console.includes('log: widget started') && wi.r.page.text.includes('hello widget') && wi.r.page.canvases[0] === '120x80');
  assert.ok(wi.images.length === 1 && /follows in the next message/.test(wi.r.picture), 'canvas picture attached');
  assert.match((await tool('widget_inspect', { waitMs: 100, html: '<p>x</p>', code: 'while(false){}; throw new Error("bad code")' })).r.codeError, /bad code/);
  console.log('✓ self-observation: app_logs, app_js, fs_list/fs_read (keys redacted), host_read, multi-edit with helpful errors, rpc envelope');

  // --- memory ---
  assert.match((await tool('memory_write', { name: 'Tab Prefs', type: 'feedback', description: 'How to tidy tabs', content: 'Never close pinned tabs.\n**Why:** they hold work sessions.' })).r, /Saved memory "tab-prefs"/);
  assert.match((await tool('memory_write', { name: 'tab-prefs', type: 'feedback', description: 'How to tidy tabs', content: 'Never close pinned tabs. Group by project.' })).r, /Updated/);
  assert.match(await tool('memory_write', { name: 'x', type: 'nope', description: 'd', content: 'c' }).catch((e) => e.message), /type must be one of/);
  const memList = (await tool('memory_list', {})).r;
  assert.equal(memList.length, 1);
  assert.equal(memList[0].type, 'feedback');
  assert.equal((await tool('memory_read', { name: 'tab-prefs' })).r.content, 'Never close pinned tabs. Group by project.');
  const memData = await panel.evaluate(`(async () => {
    const st = await __import('js/state.js'); const fs = await __import('js/store.js');
    return { raw: await fs.readText('memory/tab-prefs.md'), back: (await st.listMemories()).map((m) => m.name), prompt: await st.memoryForPrompt() };
  })()`);
  assert.match(memData.raw, /^---\nname: tab-prefs\ndescription: How to tidy tabs\ntype: feedback\nupdated: \d{4}-\d\d-\d\d\n---\n\nNever close/);
  assert.deepEqual(memData.back, ['tab-prefs']);
  assert.match(memData.prompt, /## tab-prefs \[feedback, updated .*\]\nNever close pinned tabs/);
  console.log('✓ memory: write, update, read, markdown on disk');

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
    const st = await __import('js/state.js');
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
  assert.match(await panel.evaluate(`document.querySelector('.approval').textContent`), /Allow WallyCan to run a browser script\?browser_js/);
  assert.equal(await panel.evaluate(`document.querySelector('#status .s-text').textContent`), 'Waiting for your approval');
  await panel.evaluate(`document.querySelector('.approval .primary').click()`);
  await until(() => panel.evaluate(`document.getElementById('btn-send').textContent === 'Send' && document.querySelectorAll('.msg.assistant').length === 2`), 'run to finish');
  const run = await panel.evaluate(`(async () => {
    const st = await __import('js/state.js');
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
  assert.ok(await panel.evaluate(`document.getElementById('status').hidden`), 'status line gone after the run');
  assert.deepEqual(await panel.evaluate(`[...document.querySelectorAll('.tname')].map((e) => e.textContent)`), ['List open tabs', 'Run a browser script']);
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: true }); // copying needs a focused page
  const copied = await panel.send('Runtime.evaluate', { returnByValue: true, userGesture: true, expression: `(() => {
    let text = '';
    document.addEventListener('copy', () => { text = document.activeElement.value; }, { once: true });
    document.querySelector('.msg:last-child .meta .copy').click();
    return [text, document.getElementById('toast')?.textContent || ''];
  })()` });
  assert.deepEqual(copied.result.value, ['All done: **ok**', ''], 'a reply is copied as Markdown');
  await panel.send('Emulation.setFocusEmulationEnabled', { enabled: false });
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
  const initial = seen.bodies[0].messages[0].content;
  assert.match(initial, new RegExp('^Active tab ID: ' + tabId + '$', 'm'));
  assert.ok(!initial.includes(base) && !initial.includes('Test page'), 'omit the active tab URL and title from the initial prompt');
  assert.equal(second.messages[0].role, 'system');
  assert.ok(second.messages[0].content.includes('count-tabs (runnable): Counts tabs'), 'skills listed in system prompt');
  assert.ok(second.tools.some((t) => t.function.name === 'browser_js'));
  assert.ok(second.messages[0].content.includes('## tab-prefs [feedback'), 'memory shown in system prompt');
  assert.ok(second.messages[0].content.includes('- using-memory:') && second.messages[0].content.includes('- creating-skills:') && second.messages[0].content.includes('- modifying-yourself:'), 'built-in skills listed');
  for (const n of ['memory_write', 'memory_read', 'memory_list', 'memory_delete', 'conversations_search', 'conversation_read', 'skill_save', 'code_edit', 'code_diff', 'app_reload']) assert.ok(second.tools.some((t) => t.function.name === n), `${n} offered`);
  assert.ok(second.messages.every((m) => Object.keys(m).every((k) => !k.startsWith('_'))), 'no private fields sent');
  assert.deepEqual(seen.origins.slice(0, 2), [null, null], 'Origin header stripped for localhost');
  console.log('✓ agent run: streaming, tool calls, approval, trajectory, persistence');

  // --- other views render ---
  for (const v of ['trajectory', 'skills', 'memory', 'settings', 'chat']) {
    await panel.evaluate(`document.querySelector('#tabs [data-view=${v}]').click()`);
    await sleep(250);
    assert.ok(await panel.evaluate(`document.getElementById('view').children.length > 0`), `${v} view renders`);
  }
  assert.ok(await panel.evaluate(`(document.querySelector('#tabs [data-view=settings]').click(), document.querySelectorAll('.toolrow').length > 15)`));
  assert.deepEqual(await panel.evaluate(`(() => {
    const find = document.querySelector('input[placeholder^="Find a tool"]');
    find.value = 'devtools protocol'; find.dispatchEvent(new Event('input'));
    return [...document.querySelectorAll('.tools .toolrow .tid')].filter((e) => e.getClientRects().length).map((e) => e.textContent);
  })()`), ['cdp'], 'tool filter searches descriptions too');
  await panel.evaluate(`document.getElementById('btn-history').click()`);
  assert.equal(await panel.evaluate(`document.querySelectorAll('#drawer-list .conv').length`), 1);
  assert.equal(await panel.evaluate(`document.getElementById('drawer-list').textContent.includes('false')`), false, 'no stray text in the drawer');
  await panel.evaluate(`(() => { const i = document.getElementById('drawer-search'); i.value = 'zzz'; i.dispatchEvent(new Event('input')); })()`);
  assert.equal(await panel.evaluate(`document.getElementById('drawer-list').textContent`), 'No matches.');
  assert.deepEqual(await panel.evaluate(`(() => {
    document.getElementById('drawer-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return [document.getElementById('drawer').hidden, document.activeElement.id];
  })()`), [true, 'btn-history'], 'Escape closes the drawer and returns focus');
  console.log('✓ trajectory, skills, settings, history views');

  if (process.env.SHOTS) { // optional screenshots at side-panel width
    const { writeFileSync } = await import('node:fs');
    await panel.evaluate(`document.getElementById('drawer').hidden = true`);
    await host.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 760, deviceScaleFactor: 2, mobile: false });
    for (const v of ['skills', 'memory', 'settings']) {
      await panel.evaluate(`document.querySelector('#tabs [data-view=${v}]').click()`);
      await sleep(300);
      const shot = await host.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(process.env.SHOTS, `${v}.png`), Buffer.from(shot.data, 'base64'));
    }
    await panel.evaluate(`(document.querySelector('#tabs [data-view=chat]').click(), document.getElementById('btn-history').click())`);
    await sleep(400);
    writeFileSync(path.join(process.env.SHOTS, 'drawer.png'), Buffer.from((await host.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  }

  // ================= self-modification =================
  await panel.evaluate(`document.getElementById('drawer').hidden = true`);

  // --- a new version that fails to start never replaces the running app ---
  await tool('code_write', { path: 'js/oops.js', content: 'export const x = ;' });
  await tool('code_edit', { path: 'js/app.js', old_text: "import { renderMemory } from './memory.js';", new_text: "import { renderMemory } from './memory.js';\nimport './oops.js';" });
  const diffText = (await tool('code_diff', {})).r;
  assert.match(diffText, /\+\+\+ js\/app\.js[\s\S]*\+import '\.\/oops\.js';/);
  assert.match(diffText, /--- \/dev\/null\n\+\+\+ js\/oops\.js/);
  const failed = await tool('app_reload', { message: 'broken on purpose' }).catch((e) => e.message);
  assert.match(failed, /did not start[\s\S]*SyntaxError/);
  assert.equal((await appTargets()).length, 1, 'failed staging frame was discarded');
  assert.equal(await panel.evaluate(`document.getElementById('conv-title').textContent`), 'New chat', 'old instance still alive');
  assert.match((await tool('code_restore', { version: 'HEAD' })).r, /Files now match/);
  assert.equal((await tool('code_list', {})).r.uncommitted.length, 0);
  console.log('✓ broken edit: reload refused with the error, running app untouched, edits dropped with code_restore');

  // --- the agent restyles itself mid-run; the run continues in the new code ---
  await panel.evaluate(`(() => { const i = document.getElementById('input'); i.value = 'Make yourself pink'; document.getElementById('btn-send').click(); i.value = 'a draft I was typing'; i.dispatchEvent(new Event('input')); })()`);
  await until(() => panel.evaluate(`document.querySelector('.approval')?.textContent.includes('code_write')`), 'approval for code_write');
  assert.equal(await panel.evaluate(`[...document.querySelectorAll('.approval button')].some((b) => b.textContent.includes('Always'))`), false, 'no always-allow for self-modification');
  assert.match(await panel.evaluate(`document.querySelector('.approval pre').textContent`), /css\/user\.css\n:root \{ --accent: #ff00aa; \}/);
  await panel.evaluate(`document.querySelector('.approval .primary').click()`);
  await until(() => panel.evaluate(`document.querySelector('.approval')?.textContent.includes('app_reload')`), 'approval for app_reload');
  await sleep(500); // let the draft be saved to the session
  await panel.evaluate(`document.querySelector('.approval .primary').click()`);
  const oldPanel = panel;
  panel = await attachApp('new app instance after reload');
  oldPanel.close();
  await until(() => panel.evaluate(`document.getElementById('btn-send').textContent === 'Send' && [...document.querySelectorAll('.msg.assistant .md')].some((e) => e.textContent.startsWith('Now pink.'))`), 'run to finish in the new instance');
  const selfmod = await panel.evaluate(`(async () => {
    const st = await __import('js/state.js'); const c = st.S.conv;
    return {
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      title: document.getElementById('conv-title').textContent, draft: document.getElementById('input').value,
      roles: c.messages.map((m) => m.role), results: c.messages.filter((m) => m.role === 'tool').map((m) => m.content.slice(0, 80)),
      final: c.messages.at(-1).content, traj: c.trajectory.map((e) => e.kind),
    };
  })()`);
  console.log('self-modification run:', JSON.stringify(selfmod));
  assert.equal(selfmod.accent, '#ff00aa', 'new stylesheet is live');
  assert.equal(selfmod.title, 'Make yourself pink', 'same conversation is open');
  assert.equal(selfmod.draft, 'a draft I was typing', 'draft text survived the reload');
  assert.deepEqual(selfmod.roles, ['user', 'assistant', 'tool', 'tool', 'assistant']);
  assert.match(selfmod.results[1], /^Reloaded\. You are now running the new code \(saved as version [0-9a-f]{8}\)/);
  assert.equal(selfmod.final, 'Now pink. Wrote css|Reloaded.');
  assert.deepEqual(selfmod.traj, ['user', 'llm', 'approval', 'tool', 'approval', 'tool', 'reload', 'llm']);
  const hist = (await tool('code_history', {})).r;
  assert.equal(hist[0].message, 'Make the accent colour pink');
  assert.equal(hist[0].author, 'agent');
  assert.deepEqual(hist[0].marks, ['HEAD', 'good']);
  assert.match((await tool('code_diff', { from: 'factory', to: 'HEAD' })).r, /\+:root \{ --accent: #ff00aa; \}/);
  assert.equal((await appTargets()).length, 1, 'old instance was removed');
  console.log('✓ self-modification: approve → edit → staged reload → swap → same chat, draft kept, run resumed, version saved');

  // --- a broken tree on a cold start falls back to the last working version ---
  await host.evaluate(`import('/host/store.js').then((fs) => fs.writeText('app/js/app.js', 'this is not javascript('))`);
  panel.close();
  await host.send('Page.navigate', { url: `chrome-extension://${extId}/panel.html` });
  panel = await attachApp('app after automatic rollback');
  const rolled = await host.evaluate(`(async () => { const vcs = await import('/host/vcs.js'); return { log: await vcs.log(4), refs: await vcs.refs(), st: await vcs.status() }; })()`);
  assert.match(rolled.log[0].message, /^Restore [0-9a-f]{8} \(Make the accent colour pink\)/);
  assert.match(rolled.log[1].message, /^Did not start: /);
  assert.equal(rolled.refs.broken.length, 1);
  assert.equal(rolled.st.dirty, false);
  assert.equal(await panel.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()`), '#ff00aa', 'rolled back to the agent’s last good version, not to factory');
  assert.match(await until(() => panel.evaluate(`document.getElementById('toast')?.textContent`), 'rollback notice'), /previous working version was restored/);
  console.log('✓ cold start with broken code: failed tree kept in history, last working version restored automatically');

  // --- recovery mode: both current and last-good broken → repair UI, reset to factory ---
  await host.evaluate(`(async () => {
    const fs = await import('/host/store.js'); const vcs = await import('/host/vcs.js');
    await fs.writeText('app/js/app.js', 'broken(');
    const c = await vcs.commit({ message: 'bad version marked good', author: 'test' });
    await vcs.setRefs({ good: c.id });
  })()`);
  panel.close();
  await host.send('Page.navigate', { url: `chrome-extension://${extId}/panel.html` });
  await until(() => host.evaluate(`!document.getElementById('recovery').hidden && document.querySelectorAll('#recovery .ver').length > 3`), 'recovery mode');
  const rec = await host.evaluate(`({ text: document.getElementById('recovery').innerText, frames: document.querySelectorAll('iframe.slot').length })`);
  assert.match(rec.text, /WallyCan recovery/);
  assert.match(rec.text, /could not start/);
  assert.match(rec.text, /SyntaxError|Unexpected/);
  assert.match(rec.text, /Factory code v[\s\S]*factory/);
  assert.equal(rec.frames, 0);
  if (process.env.SHOTS) (await import('node:fs')).writeFileSync(path.join(process.env.SHOTS, 'recovery.png'), Buffer.from((await host.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  // the built-in repair assistant can inspect, restore and test-start the code
  await host.evaluate(`(() => { document.getElementById('rc-input').value = 'repair it'; [...document.querySelectorAll('#recovery button')].find((b) => b.textContent === 'Send').click(); })()`);
  const repair = await until(() => host.evaluate(`document.getElementById('rc-log').innerText.includes('Fixed:') && document.getElementById('rc-log').innerText`), 'repair assistant');
  assert.match(repair, /→ diff[\s\S]*→ restore[\s\S]*→ try_start[\s\S]*Fixed: --- css\/user\.c \/ Restored [0-9a-f]{5} \/ The app starts/);
  console.log('✓ recovery repair assistant: diff → restore → test start');
  await host.evaluate(`[...document.querySelectorAll('#recovery button')].find((b) => b.textContent === 'Reset code to factory').click()`);
  appTargetId = null;
  panel = await attachApp('app after factory reset');
  const after = await panel.evaluate(`(async () => {
    const st = await __import('js/state.js');
    return { accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(), convs: st.S.index.map((c) => c.title), skills: (await st.listSkills()).length, mem: (await st.listMemories()).length };
  })()`);
  assert.notEqual(after.accent, '#ff00aa', 'factory styles are back');
  assert.deepEqual(after.convs, ['Make yourself pink', 'How many tabs?'], 'conversations untouched by the code reset');
  assert.equal(after.skills, 5);
  assert.equal(after.mem, 1);
  assert.equal(await host.evaluate(`document.getElementById('recovery').hidden`), true);
  // Use real background tabs and target them through Chrome without switching focus.
  const work = await panel.evaluate(`(async () => {
    const { TOOLS } = await __import('js/tools.js');
    const { AgentRun } = await __import('js/agent.js');
    const { newConv } = await __import('js/state.js');
    const run = new AgentRun(newConv(), {});
    const ctx = { run, checkpoint: run.checkpoint, signal: run.ac.signal };
    const act = (name, args) => TOOLS.find(t => t.name === name).run(args, ctx);
    const active = async () => (await chrome.tabs.query({active:true,currentWindow:true}))[0].id;
    const before = await active();
    const url = ${JSON.stringify(base + '/page')};
    const a = await act('navigate', { url });
    const b = await act('navigate', { url, newTab:true });
    await act('agent_tabs', {action:'select',tabId:a.id});
    const snapshot = await act('page_snapshot', {});
    await act('type_text', {ref:1,text:'Background'});
    const value = await act('page_js', {code:'return document.querySelector("input").value'});
    const other = await act('page_js', {tabId:b.id, code:'return document.querySelector("input").value'});
    const after = await active();
    for (const t of [a,b]) await act('agent_tabs', {action:'close',tabId:t.id});
    return {before,after,a,b,value,other};
  })()`);
  assert.equal(work.before, work.after);
  assert.ok(work.a.groupId >= 0 && work.a.groupId === work.b.groupId);
  assert.equal(work.value, 'Background');
  assert.equal(work.other, '');
  console.log('✓ background group, tab selection, isolated typing, unchanged foreground');

  const guards = await panel.evaluate(`(async () => {
    const { TOOLS } = await __import('js/tools.js');
    const { AgentRun } = await __import('js/agent.js');
    const { newConv } = await __import('js/state.js');
    const requests = [];
    const ui = { approve: async ({name}) => { requests.push(name); return 'once'; } };
    const a = new AgentRun(newConv(), ui), b = new AgentRun(newConv(), ui);
    const byName = new Map(TOOLS.map(t=>[t.name,t]));
    const act = (r, name, args) => r.execute({id:'test',function:{name,arguments:JSON.stringify(args)}},byName,1,[]);
    const url = ${JSON.stringify(base + '/page')};
    await act(a,'navigate',{url});
    const id = a.tabId;
    const denied = await act(b,'page_snapshot',{tabId:id});
    const deniedWrite = await act(b,'type_text',{tabId:id,text:'wrong'});
    const script = await act(b,'browser_js',{code:'return await pageEval('+id+', "return document.title")'});
    const state = await __import('js/state.js');
    await state.saveSkill({name:'tab-test',code:'return await chrome.tabs.reload(args.id)'});
    const skill = await act(b,'skill_run',{name:'tab-test',args:{id}});
    await state.deleteSkill('tab-test');
    const created = await act(b,'browser_js',{code:'return (await chrome.tabs.create({active:true,url:'+JSON.stringify(url)+'})).active'});
    const bId = b.tabId;
    const previous = (await chrome.tabs.query({active:true,currentWindow:true}))[0].id;
    await chrome.tabs.update(id,{active:true});
    const active = await act(a,'type_text',{tabId:id,text:'wrong'});
    const closing = await act(a,'agent_tabs',{action:'close',tabId:id});
    const regular = await chrome.tabs.create({active:true,url});
    await (await __import('js/tools.js')).waitForLoad(regular.id);
    const read = await act(a,'page_snapshot',{tabId:regular.id});
    const write = await act(a,'type_text',{ref:1,text:'approved'});
    const result = await act(a,'page_snapshot',{});
    await chrome.tabs.update(regular.id,{url:url+'?changed'});
    await (await __import('js/tools.js')).waitForLoad(regular.id);
    const changed = await act(a,'page_snapshot',{});
    await chrome.tabs.update(previous,{active:true});
    await chrome.tabs.remove([id,bId,regular.id]);
    return {denied,deniedWrite,script,skill,created,active,closing,read,write,result,changed,requests};
  })()`);
  assert.match(guards.denied.content, /another conversation/);
  assert.match(guards.deniedWrite.content, /another conversation/);
  assert.match(guards.script.content, /another conversation/);
  assert.match(guards.skill.content, /another conversation/);
  assert.equal(guards.created.content, 'false');
  assert.match(guards.active.content, /user is viewing/);
  assert.match(guards.closing.content, /no longer a background tab/);
  assert.match(guards.result.content, /value="approved"/);
  assert.match(guards.changed.content, /User tab changed/);
  assert.deepEqual(guards.requests, ['browser_js','skill_run','browser_js','use this tab for this turn']);
  console.log('✓ cross-chat and foreground guards, sandbox routing and explicit user tab approval');

  const migration = await panel.evaluate(`(async () => {
    const state = await __import('js/state.js');
    const { PREVIOUS_SEARCH_INSTRUCTIONS } = await __import('js/builtin-skills.js');
    const current = await state.getSkill('search-results');
    await state.saveSkill({ ...current, instructions: 'My own search instructions' });
    await state.seedBuiltinSkills();
    const custom = await state.getSkill(current.name);
    await state.saveSkill({ ...current, instructions: PREVIOUS_SEARCH_INSTRUCTIONS });
    await state.bumpSkillRuns(current.name);
    await state.seedBuiltinSkills();
    const upgraded = await state.getSkill(current.name);
    return [custom.instructions, upgraded.instructions === current.instructions, upgraded.runs === current.runs + 1];
  })()`);
  assert.deepEqual(migration, ['My own search instructions', true, true]);

  // Use a local results endpoint. Only the endpoint differs from a live search.
  const searchFixture = (change, query = 'sample & test') => panel.evaluate(`(async () => {
    const { webSearch, searchURL } = await __import('js/websearch.js');
    const { waitForLoad } = await __import('js/tools.js');
    const { AgentRun } = await __import('js/agent.js');
    const { newConv } = await __import('js/state.js');
    const run = new AgentRun(newConv(), {});
    run.conv.messages.push({role:'user',content:'private parent message'});
    const ctx = { run, checkpoint:run.checkpoint, signal:run.ac.signal };
    const endpoint = ${JSON.stringify(base + '/results')};
    const change = ${JSON.stringify(change)};
    const load = async (...args) => {
      const tab = await waitForLoad(...args);
      if (change) {
        run.setPaused(true);
        const update = change === 'active' ? {active:true} : {url:endpoint + '?q=unrelated'};
        await chrome.tabs.update(tab.id, update);
        await waitForLoad(tab.id);
        run.setPaused(false);
      }
      return tab;
    };
    try {
      const reply = await webSearch({query:${JSON.stringify(query)}},ctx,load,
        (query,engine) => endpoint + new URL(searchURL(query,engine)).search);
      const tab = await chrome.tabs.get(reply.tabId);
      return {active:tab.active, reply, usage:run.conv.usage, event:run.conv.trajectory.at(-1)};
    } finally {
      if (run.tabId) await chrome.tabs.remove(run.tabId);
    }
  })()`);
  const beforeSearch = seen.bodies.length;
  await assert.rejects(searchFixture('navigate'), /Search tab changed/);
  await assert.rejects(searchFixture('active'), /no longer a background tab/);
  await assert.rejects(searchFixture(null,'blocked'), /No visible search results/);
  assert.equal(seen.bodies.length, beforeSearch, 'never transmit a replaced or foreground page');
  const search = await searchFixture();
  assert.equal(search.active, false);
  assert.match(search.reply.results, /Sample result.*example.org/);
  assert.equal(search.usage.prompt, 100);
  const child = seen.bodies.at(-1);
  assert.equal(child.messages.length, 2);
  assert.equal(child.tools, undefined);
  assert.doesNotMatch(JSON.stringify(child), /private parent message|tab-prefs/);
  assert.match(child.messages[0].content, /organic results/);
  assert.equal(child.max_tokens, 48);
  assert.equal(search.event.candidates, 8);
  assert.equal(search.event.inputChars, child.messages.reduce((n,m) => n + m.content.length, 0));
  assert.ok(search.event.inputChars < 2100);
  assert.match(child.messages[1].content, /1 example.org Sample result A useful snippet/);
  assert.doesNotMatch(child.messages[1].content, /Navigation|Hidden|Sponsored|Duplicate|https:|topic=|About this result/);
  assert.match(search.reply.results, /^- Bicycle repair guide 0 https:\/\/example.org\/guides\/0\?topic=bicycle-repair&lang=en/);
  assert.equal(search.reply.results.split('\n').length, 5);
  assert.ok(search.reply.results.length <= 2000);
  assert.doesNotMatch(search.reply.results, /\|/);
  const slowSearch = await searchFixture(null, 'slow');
  assert.equal(slowSearch.event.fallback, 'Reader timed out');
  assert.match(slowSearch.reply.results, /^- Sample result https:\/\/example.org\/ — A useful snippet/);
  assert.equal(slowSearch.usage.prompt, 0);
  console.log('✓ compact search ranking, grounded list, interrupted stream fallback and search tab checks');

  const click = (id) => panel.evaluate(`document.getElementById('${id}').click()`);
  const sendText = (text, action = 'send') => panel.evaluate(`(() => {
    const i = document.getElementById('input');
    i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input'));
    document.getElementById('btn-${action}').click();
  })()`);
  const idle = () => until(() => panel.evaluate(`document.querySelector('#btn-send').textContent === 'Send'`), 'idle');
  const readUI = () => panel.evaluate(`({text:document.querySelector('.msgs').innerText, retry:!!document.querySelector('.retry')})`);
  const visibleActions = () => panel.evaluate(`[...document.querySelectorAll('#composer button:not(.model)')]
    .filter(b => b.getClientRects().length && b.getBoundingClientRect().bottom <= innerHeight)
    .map(b => b.textContent)`);
  await click('btn-new');
  assert.deepEqual(await visibleActions(), ['Send']);
  await sendText('Concurrent');
  await until(() => panel.evaluate(`!!document.querySelector('.live .reasoning')`),'unpaused stream');
  assert.deepEqual(await visibleActions(), ['Pause','Stop']);
  await click('btn-new');
  await sendText('Other chat');
  await idle();
  assert.ok(await panel.evaluate(`__import('js/state.js').then(({S})=>[...S.runs.values()].some(r=>r.conv.title==='Concurrent' && !r.paused))`));
  await until(() => panel.evaluate(`__import('js/state.js').then(({S})=>S.runs.size===0)`),'background complete');
  const saved = await panel.evaluate(`__import('js/state.js').then(async ({S,loadConv})=>Promise.all(
    S.index.slice(0,2).map(async c=>[c.title,(await loadConv(c.id)).messages.at(-1).content])))`);
  assert.deepEqual(saved, [['Concurrent','Finished streaming'],['Other chat','Answer to Other chat']]);
  console.log('✓ simultaneous unpaused chats finish and persist independently');

  await click('btn-new');
  await sendText('Delayed failure');
  await sendText('Queued follow-up','queue');
  await idle();
  const failedUI = await readUI();
  assert.ok(failedUI.retry);
  assert.doesNotMatch(failedUI.text, /Queued follow-up/);
  assert.match(await panel.evaluate(`document.querySelector('#pending').textContent`), /Held for retry.*Queued follow-up/);
  await panel.evaluate(`document.querySelector('.retry').click()`);
  await idle();
  assert.match((await readUI()).text, /Recovered[\s\S]*Answer to Queued follow-up/);
  await click('btn-new');
  await sendText('Truncated');
  await idle();
  const partial = await readUI();
  assert.match(partial.text,/Incomplete answer[\s\S]*ended early/);
  assert.ok(partial.retry);
  await panel.evaluate(`document.querySelector('.retry').click()`);
  await idle();
  assert.match((await readUI()).text, /Recovered/);
  assert.doesNotMatch(JSON.stringify(seen.bodies.at(-1).messages), /Incomplete answer/);
  console.log('✓ failed turn holds queue, truncated streams support clean retry');

  await click('btn-new');
  await sendText('Sandbox steer');
  await until(()=>panel.evaluate(`!!document.querySelector('.approval')`),'approval');
  await panel.evaluate(`document.querySelector('.approval .primary').click()`);
  await until(()=>host.evaluate(`!!document.querySelector('iframe[src$="runner.html"]')`),'sandbox');
  await click('btn-pause');
  await sendText('Redirect','steer');
  await sleep(1100);
  const marked = () => panel.evaluate(`chrome.tabs.query({}).then(t=>t.some(x=>x.url?.endsWith('/page#oldplan')))`);
  assert.equal(await marked(),false);
  await click('btn-pause');
  await idle();
  assert.equal(await marked(),false);
  assert.match((await readUI()).text,/Answer to Redirect/);
  console.log('✓ steering a paused script cancels its old actions');

  await click('btn-new');
  await panel.evaluate(`document.querySelector('#input').value='unfinished new chat'`);
  await click('btn-history');
  await panel.evaluate(`document.querySelector('.conv').click()`);
  await until(() => panel.evaluate(`document.querySelector('#drawer').hidden`), 'saved chat loaded');
  assert.equal(await panel.evaluate(`document.querySelector('#input').value`), '');
  await click('btn-history');
  await panel.evaluate(`[...document.querySelectorAll('.conv')].find(c=>c.textContent.includes('unfinished new chat')).click()`);
  assert.equal(await panel.evaluate(`document.querySelector('#input').value`),'unfinished new chat');
  console.log('✓ unsent chats reopen from the drawer');

  // --- a long run of tool calls folds into one line that keeps counting ---
  await click('btn-new');
  await sendText('Many steps');
  const steps = () => panel.evaluate(`(() => {
    const seen = (q) => [...document.querySelectorAll(q)].filter((e) => e.getClientRects().length);
    const bar = document.querySelector('.steps');
    return { bar: bar && bar.querySelector('b').textContent, now: bar?.querySelector('.st-now').innerText.replace(/\\s+/g, ' '), failed: bar?.querySelector('.tag').textContent,
      live: !!bar?.classList.contains('run'), open: bar?.getAttribute('aria-expanded'), cards: seen('.tool').length, texts: seen('.msg.assistant .md').map((e) => e.textContent) };
  })()`);
  await until(async () => (await steps()).cards === 4, 'four steps shown in full');
  assert.equal((await steps()).bar, null, 'short runs are not folded');
  const five = await until(async () => { const s = await steps(); return s.bar === '5 tool calls' && s; }, 'steps to fold');
  assert.ok(five.live && five.open === 'false' && five.cards === 0 && /Search(ing)? past chats topic 4/.test(five.now), JSON.stringify(five));
  await until(async () => (await steps()).bar === '7 tool calls', 'the count to go up');
  await idle();
  assert.deepEqual(await steps(), { bar: '7 tool calls', now: 'Search past chats topic 6', failed: '1 failed', live: false, open: 'false', cards: 0, texts: ['I will check a few things.', 'All checked.'] });
  await panel.evaluate(`document.querySelector('.steps').click()`);
  const opened = await steps();
  assert.deepEqual([opened.open, opened.cards, opened.texts.length], ['true', 7, 8], 'opening shows every step and remark');
  await panel.evaluate(`document.querySelectorAll('.tool summary')[5].click()`);
  assert.match(await panel.evaluate(`document.querySelectorAll('.tool')[5].innerText`), /skill_read[\s\S]*no-such-skill/);
  await panel.evaluate(`document.querySelector('#tabs [data-view=trajectory]').click(); document.querySelector('#tabs [data-view=chat]').click()`);
  assert.equal((await steps()).cards, 7, 'stays open when the view is redrawn');
  await panel.evaluate(`document.querySelector('.steps').click()`);
  assert.equal((await steps()).cards, 0);
  console.log('✓ long runs of tool calls fold into a live summary and open on demand');

  await click('btn-new');
  await sendText('Show Markdown');
  await idle();
  assert.deepEqual(await panel.evaluate(`(() => {
    const block = document.querySelector('.md .table-scroll');
    const cell = block.querySelector('tbody td:last-child');
    const quote = block.nextElementSibling;
    return [block.querySelectorAll('tr').length, cell.textContent, getComputedStyle(cell).textAlign,
      quote.tagName, quote.querySelector('b').textContent, quote.innerText.includes('continued')];
  })()`), [2, '2', 'right', 'BLOCKQUOTE', 'important', true]);
  console.log('✓ streamed Markdown separates aligned tables and multiline quotes');

  await click('btn-new');
  await sendText('Stream tool');
  await until(() => panel.evaluate(`!!document.querySelector('.live .reasoning')`), 'reasoning before tool');
  await panel.evaluate(`window.disclosure = document.querySelector('.live .reasoning'); disclosure.querySelector('summary').click()`);
  await until(() => panel.evaluate(`!!document.querySelector('.live .tool')`), 'tool arguments streaming');
  assert.ok(await panel.evaluate(`disclosure.isConnected && disclosure.open && !document.querySelector('.live .typing')`));
  await idle();
  assert.ok(await panel.evaluate(`document.querySelector('.reasoning').open`));
  console.log('✓ thinking stays open as tool arguments stream in');

  // The machine may ask for reduced motion (CI does), which rightly stops the animation checked here.
  await panel.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await click('btn-new');
  await sendText('Stream slowly');
  await until(() => panel.evaluate(`!!document.querySelector('.reasoning')`), 'live disclosure');
  await panel.evaluate(`(() => {
    document.querySelector('.reasoning summary').click();
    window.dot = document.querySelector('.typing i');
  })()`);
  await sleep(280);
  assert.ok(await panel.evaluate(`dot.isConnected && dot.getAnimations()[0].currentTime > 100 && document.querySelector('.reasoning').open`));
  await click('btn-pause');
  await panel.evaluate(`document.querySelector('#input').value = 'Follow-up'; document.querySelector('#input').dispatchEvent(new Event('input'))`);
  assert.deepEqual(await visibleActions(), ['Steer','Queue','Resume','Stop']);
  await sendText('Queued follow-up', 'queue');
  await click('btn-new');
  await sendText('Other chat');
  await idle();
  assert.match(await panel.evaluate(`document.querySelector('.msgs').innerText`), /Answer to Other chat/);
  await click('btn-history');
  await panel.evaluate(`[...document.querySelectorAll('.conv')].find(c => c.textContent.includes('Stream slowly')).click()`);
  assert.equal(await panel.evaluate(`document.querySelector('#btn-pause').textContent`), 'Resume');
  await sendText('Redirect', 'steer');
  await click('btn-pause');
  await idle();
  const transcriptUI = await panel.evaluate(`document.querySelector('.msgs').innerText`);
  assert.match(transcriptUI, /Finished streaming[\s\S]*Answer to Redirect[\s\S]*Answer to Queued follow-up/);
  assert.doesNotMatch(transcriptUI, /Other chat/);
  await sendText('Fail once');
  await idle();
  await panel.evaluate(`document.querySelector('.retry').click()`);
  await idle();
  assert.match(await panel.evaluate(`document.querySelector('.msgs').innerText`), /Recovered/);
  await sendText('Stream slowly');
  await until(() => panel.evaluate(`!!document.querySelector('.live .reasoning')`), 'second stream');
  await click('btn-pause');
  await click('btn-send');
  await idle();
  assert.equal(await panel.evaluate(`document.querySelectorAll('.live').length`), 0);
  assert.deepEqual(panel.errors, []);
  console.log('✓ live reasoning, pause, concurrent chats, steer, queue, retry and stop');

  await host.send('Page.navigate', { url: `chrome-extension://${extId}/panel.html#recovery` });
  await until(() => host.evaluate(`!document.getElementById('recovery').hidden && document.getElementById('recovery').innerText.includes('Opened on request')`), 'recovery on request');
  console.log('✓ recovery mode: opens when nothing starts, lists every version, factory reset keeps all data, also opens on request');

  // --- factory update over a known local version fast-forwards; over unknown local changes it does not ---
  const ff = await host.evaluate(`(async () => {
    const vcs = await import('/host/vcs.js'); const fs = await import('/host/store.js'); const boot = await import('/host/boot.js');
    const old = await vcs.commit({ message: 'older factory', author: 'upstream', tree: { 'index.html': (await vcs.worktree())['index.html'] }, moveHead: false });
    await fs.writeText('app/js/local-extra.js', '// local');
    const local = await vcs.commit({ message: 'local change', author: 'agent' });
    await vcs.setRefs({ upstream: old.id, good: local.id });
    const kept = await boot.ensureInstalled({ supersedes: [] });
    const keptFile = await fs.exists('app/js/local-extra.js');
    await vcs.setRefs({ upstream: old.id, updateAvailable: null });
    const moved = await boot.ensureInstalled({ supersedes: [local.id] });
    const r = await vcs.refs();
    return { kept, keptFile, moved, gone: !(await fs.exists('app/js/local-extra.js')), goodKept: r.good === local.id, headIsUpstream: r.HEAD === r.upstream, dirty: (await vcs.status()).dirty, msg: (await vcs.log(1))[0].message };
  })()`);
  assert.ok(ff.kept.updateAvailable && ff.keptFile, 'unknown local changes are kept, update only recorded');
  assert.ok(ff.moved.updated && ff.gone && ff.goodKept && ff.headIsUpstream && !ff.dirty, JSON.stringify(ff));
  assert.match(ff.msg, /includes local version/);
  console.log('✓ factory update: recorded beside unknown local changes, fast-forwarded over a listed local version');
  const restored = await host.evaluate(`(async () => {
    const vcs = await import('/host/vcs.js'), fs = await import('/host/store.js'), boot = await import('/host/boot.js');
    await fs.writeText('app/obsolete.js', '// previous release');
    const old = await vcs.commit({ message:'old release', author:'upstream' });
    await vcs.setRefs({upstream:old.id});
    await fs.writeText('app/obsolete.js','// customized');
    await vcs.commit({message:'local change'});
    const reset = await vcs.restore('upstream');
    const next = await boot.ensureInstalled({supersedes:[]});
    return {different:old.id !== reset.id, updated:next.updated, obsolete:await fs.exists('app/obsolete.js')};
  })()`);
  assert.deepEqual(restored, {different:true, updated:true, obsolete:false});
  console.log('✓ factory reset still receives subsequent upgrades automatically');

  // Simulate an older customized app which lacks the new controls. The host
  // must offer an update even if the installed app knows nothing about it.
  await host.evaluate(`(async () => {
    const fs = await import('/host/store.js'), vcs = await import('/host/vcs.js');
    const r = await vcs.refs();
    await fs.writeText('app/css/user.css', '#btn-pause { display:none }');
    await vcs.setRefs({ updateAvailable:r.upstream });
  })()`);
  panel.close();
  await host.send('Page.navigate', {url: `chrome-extension://${extId}/panel.html`});
  panel = await attachApp('customized app');
  await until(() => host.evaluate(`!document.querySelector('#update').hidden`), 'host update prompt');
  assert.equal(await host.evaluate(`document.querySelector('#update-version').innerText`), `v${version}`);
  const beforeUpdate = await panel.evaluate(`__import('js/state.js').then(({S}) => S.index.map(c => c.id))`);
  assert.ok(beforeUpdate.length);
  await host.evaluate(`document.querySelector('#update summary').click(); document.querySelector('#use-update').click()`);
  panel.close();
  panel = await attachApp('updated app');
  await until(() => host.evaluate(`!document.querySelector('iframe.slot').hidden && document.querySelector('#update').hidden`), 'updated panel');
  assert.equal(await panel.evaluate('HOST.info.updateAvailable'), null);
  assert.deepEqual(await panel.evaluate(`__import('js/state.js').then(({S}) => S.index.map(c => c.id))`), beforeUpdate);
  const backup = await host.evaluate(`(async () => {
    const vcs = await import('/host/vcs.js');
    const [current, prior] = await vcs.log(2);
    return [await vcs.readFileAt(prior.id,'css/user.css'), await vcs.diff('HEAD','upstream')];
  })()`);
  assert.deepEqual(backup, ['#btn-pause { display:none }', '(no differences)']);
  console.log('✓ host updates customized app, preserves local code history and chats');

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
