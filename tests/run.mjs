// node tests/run.mjs — unit tests for the pure modules (no browser needed).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createZip, readZip } from '../host/zip.js';
import { indexModels, searchModels } from '../app/js/search.js';
import { lineDiff } from '../host/vcs.js';
import { describe, outcome, argPreview } from '../app/js/activity.js';
import { groupSteps } from '../app/js/steps.js';

const enc = new TextEncoder(), dec = new TextDecoder();

// zip round trip
{
  const files = [
    { path: 'settings.json', data: enc.encode(JSON.stringify({ a: 1, s: 'x'.repeat(5000) })) },
    { path: 'conversations/ünï.json', data: enc.encode('{}') },
    { path: 'empty.txt', data: new Uint8Array(0) },
  ];
  const zip = await createZip(files);
  const back = await readZip(zip);
  assert.equal(back.length, 3);
  for (let i = 0; i < 3; i++) {
    assert.equal(back[i].path, files[i].path);
    assert.equal(dec.decode(back[i].data), dec.decode(files[i].data));
  }
  assert.ok(zip.length < 1000, 'compresses');
  await assert.rejects(readZip(enc.encode('nope')));
}

// search
{
  const models = indexModels([
    { id: 'openai/gpt-4o', name: 'OpenAI: GPT-4o' },
    { id: 'anthropic/claude-sonnet', name: 'Anthropic: Claude Sonnet' },
    { id: 'meta/llama-3-sonnetish', name: 'Llama' },
    { id: 'x/proclaude', name: 'Other' },
  ]);
  assert.equal(searchModels(models, '').length, 4);
  assert.deepEqual(searchModels(models, 'claude').map((m) => m.id), ['anthropic/claude-sonnet', 'x/proclaude']);
  assert.deepEqual(searchModels(models, 'SONNET anthropic').map((m) => m.id), ['anthropic/claude-sonnet']);
  assert.equal(searchModels(models, 'zzz').length, 0);

  const big = indexModels(Array.from({ length: 20000 }, (_, i) => ({ id: `vendor${i % 50}/model-${i}`, name: `Model ${i}` })));
  const t = performance.now();
  for (const q of ['m', 'mo', 'model-1', 'model-19', 'vendor7 999']) searchModels(big, q);
  const per = (performance.now() - t) / 5;
  console.log(`search over 20k models: ${per.toFixed(2)} ms/query`);
  assert.ok(per < 30);
}

// plain-language activity names
{
  const tools = readFileSync(new URL('../app/js/tools.js', import.meta.url), 'utf8');
  const names = [...tools.matchAll(/^\s+name: '(\w+)', risk: /gm)].map((m) => m[1]);
  assert.ok(names.length > 40);
  for (const n of names) assert.notEqual(describe(n).does, `use ${n}`, `${n} has a plain-language name in app/js/activity.js`);
  assert.deepEqual(describe('mcp_docs_find'), { icon: 'plug', does: 'use mcp_docs_find', doing: 'Using mcp_docs_find', title: 'Use mcp_docs_find' });
  assert.equal(outcome({ content: 'Error: this is page text, not a failure' }), '');
  assert.equal(outcome({ _error: true, content: 'Error: the user declined this action. Do not retry it.' }), 'Declined');
  assert.equal(outcome({ _error: true, content: 'Not run: stopped by the user.' }), 'Stopped');
  assert.equal(outcome({ _error: true, content: 'Error: Interrupted by new user instructions.' }), 'Stopped');
  assert.equal(outcome({ _error: true, content: 'Error: Unknown or stale ref 4.' }), 'Failed');
  assert.equal(argPreview('{"tabId":4,"url":"https://www.example.com/a"}'), 'example.com/a');
  assert.equal(argPreview('{"url":"https://exa'), '', 'arguments still streaming');
}

// runs of tool calls that can fold into one line
{
  const call = (id) => ({ id, function: { name: 'read_page', arguments: '{}' } });
  const step = (id, content = '') => ({ role: 'assistant', content, tool_calls: [call(id)] });
  const done = (id, extra) => ({ role: 'tool', tool_call_id: id, content: 'ok', ...extra });
  const ids = (messages) => groupSteps(messages).map((g) => g.calls.map((c) => c.call.id).join(''));
  const user = { role: 'user', content: 'hi' };
  assert.deepEqual(ids([user, step('a'), done('a'), step('b', 'Next page.'), done('b'), { role: 'assistant', content: 'Done' }]), ['ab'], 'short remarks do not split a run');
  assert.deepEqual(ids([user, step('a'), done('a'), step('b', 'x'.repeat(400)), done('b')]), ['a', 'b'], 'a long answer starts a new run, so it is never folded away');
  assert.deepEqual(ids([user, step('a'), done('a'), user, step('b'), done('b')]), ['a', 'b'], 'each user message starts afresh');
  assert.deepEqual(ids([user, step('a'), done('a'), { role: 'user', _synthetic: true, content: [] }, step('b')]), ['ab'], 'screenshots belong to the run');
  const reused = groupSteps([user, step('a'), done('a'), step('a')])[0].calls;
  assert.deepEqual(reused.map((c) => !!c.result), [true, false], 'a reused call id is still running');
  assert.deepEqual(ids([user, step('a'), done('a', { _widget: true }), step('b'), done('b')]), ['b'], 'widgets are not counted');
}

// line diff
{
  const a = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const b = [...a]; b[4] = 'CHANGED'; b.splice(20, 0, 'added');
  const d = lineDiff(a.join('\n'), b.join('\n'));
  assert.ok(d.includes('@@ -2,7 +2,7 @@'), d);
  assert.ok(d.includes('-line 5\n+CHANGED'));
  assert.ok(d.includes('@@ -18,6 +18,7 @@') && d.includes('+added'));
  assert.equal(d.split('\n').filter((l) => l.startsWith('+') || l.startsWith('-')).length, 3);
  assert.equal(lineDiff('same\ntext', 'same\ntext'), '');
  assert.equal(lineDiff('', 'a\nb'), '@@ -1,1 +1,2 @@\n-\n+a\n+b');
}

// markdown + prepareMessages need the app's globals stubbed
globalThis.document = { createElement: () => ({}) };
globalThis.HOST = { rpc: async () => null, info: { version: 'test' } };
const { md } = await import('../app/js/dom.js');
{
  const html = md('# Hi\n<script>alert(1)</script> **b** `c<d`\n\n- one\n- two\n\n```js\nlet a = "<x>";\n```\n[l](https://e.com/?a=1&b=2) [bad](javascript:alert(1))');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('<b>b</b>') && html.includes('<code>c&lt;d</code>'));
  assert.ok(html.includes('<ul><li>one</li><li>two</li></ul>'));
  assert.ok(html.includes('<pre><code>let a = &quot;&lt;x&gt;&quot;;</code></pre>'));
  assert.ok(html.includes('href="https://e.com/?a=1&amp;b=2"'));
  assert.ok(!html.includes('href="javascript'));
}
{
  const html = md('> **Quote**\r\n>\r\n> > nested\r\n\r\nName | Value\r\n:--- | ---:\r\nA \\| B | `**code**`\r\n<script> | ~~old~~');
  assert.match(html, /<blockquote><p><b>Quote<\/b><\/p><blockquote><p>nested<\/p><\/blockquote><\/blockquote>/);
  assert.match(html, /<thead>.*text-align:right">Value/);
  assert.match(html, /A \| B.*<code>\*\*code\*\*<\/code>/);
  assert.match(html, /&lt;script&gt;.*<del>old<\/del>/);
  assert.match(md('| a | b |\n| :-: | --- |\n| c | d |'), /text-align:center">c/);
  assert.doesNotMatch(md('a | b\n--- | plain'), /<table>/);
  assert.doesNotMatch(md('~~~\n> text\na|b\n---|---\n~~~'), /<blockquote>|<table>/);
  assert.match(md('A | B\n---|---\nx | y\n> A | B\ncontinued'), /<\/table><\/div><blockquote><p>A \| B<br>continued<\/p><\/blockquote>/);
  assert.match(md('A | B\n---|---\nx | y\n# A | B'), /<\/table><\/div><h3>A \| B<\/h3>/);
  assert.equal(md('foo__bar__baz foo_bar_baz _yes_ __also__'), '<p>foo__bar__baz foo_bar_baz <i>yes</i> <b>also</b></p>');
}
{
  const { searchURL, matchesSearch, readerInput, resultList } = await import('../app/js/websearch.js');
  assert.equal(searchURL('a + b', 'brave'), 'https://search.brave.com/search?q=a+%2B+b');
  assert.equal(searchURL('a & b', 'duckduckgo'), 'https://duckduckgo.com/?q=a+%26+b');
  assert.throws(() => searchURL('x', 'unknown'));
  assert.throws(() => searchURL(' '));
  const expected = searchURL('sample & test');
  assert.equal(expected, 'https://www.google.com/search?q=sample+%26+test');
  assert.ok(matchesSearch(expected + '&hl=en', expected));
  for (const other of [expected + '&q=other', searchURL('other'), searchURL('sample & test', 'brave'), 'https://www.google.com/']) {
    assert.equal(matchesSearch(other, expected), false);
  }
  const rows = Array.from({ length: 8 }, (_, i) => ({
    title: 'Entry ' + i, url: 'https://example.org/' + i, snippet: 'a'.repeat(105),
  }));
  assert.equal(resultList(rows, '0'), '');
  assert.equal(resultList(rows, '[2,2,1,99]').split('\n').length, 2);
  assert.match(resultList(rows, 'https://made-up.invalid'), /^- Entry 0/);
  assert.doesNotMatch(resultList(rows, 'https://made-up.invalid'), /made-up/);
  const long = rows.map(r => ({...r, url:r.url + '?ref=' + 'z'.repeat(1300)}));
  assert.ok(readerInput('q'.repeat(400), 'google', long).length < 1900);
  const formatted = resultList(long, '1,2,3,4,5');
  assert.ok(formatted.length <= 2000 && formatted.includes(long[0].url));
  const custom = readerInput('q','brave', long, true);
  assert.ok(custom.length <= 2400);
  assert.deepEqual(JSON.parse(custom).page.links, [[long[0].title, long[0].url]]);
}
{
  const { chat } = await import('../app/js/providers.js');
  const original = HOST.rpc;
  const stream = (data) => {
    HOST.rpc = async () => ({ status: 200, headers: [['content-type', 'text/event-stream']], body: new Response(data).body });
    return chat({ provider: {}, model: 'test', messages: [] });
  };
  try {
    const answer = 'data: {"choices":[{"delta":{"content":"ok"}}]}';
    assert.equal((await stream(answer + '\n\ndata: [DONE]')).message.content, 'ok');
    assert.equal((await stream(answer + '\ndata: {"choices":[{"finish_reason":"stop"}]}')).finish, 'stop');
    await assert.rejects(stream(answer), /ended early/);
    await assert.rejects(stream(answer + '\ndata: {bad}\ndata: [DONE]'), /Invalid response stream/);
    await assert.rejects(stream('data: [DONE]'), /no response/);
    await assert.rejects(stream('data: {"choices":[{"delta":{"tool_calls":[{"index":0}]}}]}\ndata: [DONE]'), /no response/);
  } finally {
    HOST.rpc = original;
  }
}
const { prepareMessages } = await import('../app/js/agent.js');
// A run keeps the tool list it advertised to the model. Revocation must still take effect.
{
  const { S, newConv } = await import('../app/js/state.js');
  const { AgentRun } = await import('../app/js/agent.js');
  const original = S.settings;
  try {
    S.settings = { current: {}, tools: { example: 'ask' }, memory: true };
    let calls = 0;
    const tool = { name: 'example', risk: 'act', run: () => ++calls };
    const run = new AgentRun(newConv(), { approve: async () => {
      S.settings.tools.example = 'off';
      return 'once';
    } });
    const execute = () => run.execute({ id: 'test', function: { name: tool.name } }, new Map([[tool.name, tool]]), 1, []);
    assert.match((await execute()).content, /disabled in Settings/);
    assert.match((await execute()).content, /disabled in Settings/);
    S.settings.tools.example = 'auto';
    tool.group = 'memory';
    S.settings.memory = false;
    assert.match((await execute()).content, /disabled in Settings/);
    assert.equal(calls, 0);
    S.settings.memory = true;
    await execute();
    assert.equal(calls, 1);
  } finally {
    S.settings = original;
  }
}
{
  const img = (n) => ({ role: 'user', _synthetic: true, content: [{ type: 'text', text: 't' }, { type: 'image_url', image_url: { url: `data:${n}` } }] });
  const msgs = [
    { role: 'user', content: 'go', _t: 1 },
    { role: 'assistant', content: '', _ms: 5, tool_calls: [{ id: 'a', type: 'function', function: { name: 'x', arguments: '' } }] },
    { role: 'tool', tool_call_id: 'a', content: 'y'.repeat(5000), _name: 'x' },
    img(1), img(2), img(3),
    { role: 'assistant', content: '', _error: 'boom' },
    { role: 'assistant', content: 'done' },
    ...Array.from({ length: 2 }, () => ({ role: 'user', content: 'pad' })),
  ];
  const out = prepareMessages(msgs, { maxContextChars: 1000 });
  assert.equal(out.length, msgs.length - 1, 'error-only message dropped');
  assert.equal(out[1].content, null);
  assert.equal(out[1].tool_calls[0].function.arguments, '{}');
  assert.ok(!('_ms' in out[1]) && !('_t' in out[0]));
  assert.ok(out[2].content.length < 600, 'old tool output trimmed');
  assert.equal(typeof out[3].content, 'string', 'oldest image dropped');
  assert.ok(Array.isArray(out[4].content) && Array.isArray(out[5].content));

  // a tool call left without a result (interrupted run) gets one synthesized
  const cut = prepareMessages([
    { role: 'user', content: 'x' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', function: { name: 'p', arguments: '{}' } }, { id: 'b', function: { name: 'q', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a', content: 'ok' },
    { role: 'user', content: 'next' },
  ]);
  assert.deepEqual(cut.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(cut[3].tool_call_id, 'b');
}
// compaction: the cutoff jumps once, then the prefix stays byte-identical until the next jump
{
  const { compactionCutoff } = await import('../app/js/agent.js');
  const conv = { messages: [{ role: 'user', content: 'start' }] };
  const step = (i) => {
    conv.messages.push({ role: 'assistant', content: `thinking ${i}`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'browser_js', arguments: JSON.stringify({ code: `// ${i}\n${'x = 1;\n'.repeat(300)}` }) } }] });
    conv.messages.push({ role: 'tool', tool_call_id: `c${i}`, content: `result ${i} ${'r'.repeat(3000)} end${i}` });
  };
  const budget = 120000;
  const sent = [];
  for (let i = 0; i < 120; i++) { step(i); { const msgs = prepareMessages(conv.messages, { maxContextChars: budget }, conv); sent.push({ cut: conv.compactBefore || 0, drop: conv.dropBefore || 0, msgs }); } }
  const chars = (ms) => ms.reduce((n, m) => n + (m.content?.length || 0) + (m.tool_calls || []).reduce((k, t) => k + t.function.arguments.length, 0), 0);
  assert.ok(conv.compactBefore > 0, 'compaction happened');
  assert.ok(Math.max(...sent.map((s) => chars(s.msgs))) < budget * 1.2, 'stays near the budget');
  const key = (s) => `${s.cut}/${s.drop}`;
  const jumps = sent.filter((s, i) => i && key(s) !== key(sent[i - 1])).length;
  assert.ok(jumps >= 2 && jumps < 24, `cutoffs move rarely (${jumps} times in 120 steps)`);
  // between jumps, everything previously sent is an exact prefix of what is sent next
  let stable = 0;
  for (let i = 1; i < sent.length; i++) {
    if (key(sent[i]) !== key(sent[i - 1])) continue;
    assert.equal(JSON.stringify(sent[i].msgs.slice(0, sent[i - 1].msgs.length)), JSON.stringify(sent[i - 1].msgs), 'prefix unchanged between compactions');
    stable++;
  }
  assert.ok(stable > 90, `${stable} stable steps`);
  const last = sent.at(-1).msgs;
  assert.ok(conv.dropBefore > 0, 'the oldest slimmed history was dropped');
  assert.equal(last[0].content, 'start', 'the first request is kept');
  assert.match(last[1].content, /earlier messages of this conversation were removed/);
  assert.equal(last[2].role, 'assistant');
  const oldCall = last[2].tool_calls[0].function.arguments;
  assert.ok(oldCall.length < 800 && JSON.parse(oldCall).code.includes('trimmed to save context'), 'old tool-call arguments are slimmed and still valid JSON');
  assert.ok(last[3].content.length < 1000 && /^result \d+ r/.test(last[3].content) && /end\d+$/.test(last[3].content), 'old results keep head and tail');
  assert.match(last[2].content, /^thinking \d+$/, 'what was said is kept');
  assert.ok(last.at(-1).content.length > 3000, 'recent results are untouched');
  assert.equal(compactionCutoff(conv.messages.slice(0, 5), budget, { compactBefore: 99 }).cut, 5, 'cutoff is clamped when messages were removed');
}

// Chat Completions ⇄ Responses, for requests that use a ChatGPT plan
{
  const { toResponses, toChunks, collect, errorText } = await import('../host/responses.js');
  const stream = (events) => new Blob([events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')]).stream();
  const all = async (gen) => { const out = []; for await (const c of gen) out.push(c); return out; };

  const r = toResponses({
    model: 'm', max_tokens: 48, tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'data:x' } }] },
      { role: 'assistant', content: 'ok', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'done' }],
  });
  assert.equal(r.instructions, 'Rules');
  assert.deepEqual(r.input.map((i) => i.type || i.role), ['additional_tools', 'user', 'assistant', 'function_call', 'function_call_output']);
  assert.deepEqual(r.input[1].content, [{ type: 'input_text', text: 'see' }, { type: 'input_image', image_url: 'data:x', detail: 'auto' }]);
  for (const k of ['max_output_tokens', 'max_tokens', 'tools', 'temperature', 'stream_options']) assert.ok(!(k in r), `${k} is not accepted on this route`);

  // Saved output is replayed only to the account and model it came from, with the call's current arguments.
  const saved = { role: 'assistant', content: 'hi', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"b":2}' } }],
    reasoning_details: [{ type: 'openai.responses', source: 'x/m', items: [{ type: 'reasoning', encrypted_content: 'E' }, { type: 'message', role: 'assistant', content: [] }, { type: 'function_call', call_id: 'c1', name: 'f' }] }] };
  assert.deepEqual(toResponses({ model: 'm', messages: [saved] }, 'x/m').input.map((i) => i.arguments || i.type), ['reasoning', 'message', '{"b":2}']);
  assert.deepEqual(toResponses({ model: 'n', messages: [saved] }, 'x/n').input.map((i) => i.type || i.role), ['assistant', 'function_call']);

  const cut = await all(toChunks(stream([{ type: 'response.output_text.delta', delta: 'par' }])));
  assert.ok(!cut.some((c) => c.choices[0].finish_reason), 'a stream that was cut off is not reported as finished');
  await assert.rejects(collect(toChunks(stream([{ type: 'response.output_text.delta', delta: 'par' }]))), /ended early/);
  const long = await all(toChunks(stream([{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }])));
  assert.equal(long.at(-1).choices[0].finish_reason, 'length');
  const bad = await all(toChunks(stream([{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }])));
  assert.match(bad[0].error.message, /^ChatGPT usage limit reached/);
  assert.equal(errorText({ detail: 'Region not supported' }, 403), 'ChatGPT: Region not supported');
}
// ID token checks
{
  const { verifyIdToken } = await import('../host/chatgpt.js');
  const { idToken, jwk } = await import('./connections.mjs');
  const claims = { iss: 'https://auth.openai.com', aud: 'me', sub: 'u', exp: Date.now() / 1000 + 60, nonce: 'n' };
  const want = { keys: [jwk], clientId: 'me', nonce: 'n' };
  assert.equal((await verifyIdToken(idToken(claims), want)).sub, 'u');
  for (const [change, why] of [[{ iss: 'https://evil.example' }, /issuer/], [{ aud: 'other' }, /audience/], [{ nonce: 'x' }, /nonce/], [{ exp: 1 }, /expired/], [{ exp: undefined }, /expired/], [{ sub: '' }, /subject/]]) {
    await assert.rejects(verifyIdToken(idToken({ ...claims, ...change }), want), why);
  }
  const [head, , sig] = idToken(claims).split('.');
  await assert.rejects(verifyIdToken(`${head}.${Buffer.from(JSON.stringify({ ...claims, sub: 'admin' })).toString('base64url')}.${sig}`, want), /signature/);
  await assert.rejects(verifyIdToken(idToken(claims, { alg: 'none', kid: 'k1' }), want), /signing key/);
}
// sign-in callback address and saved output for other providers
{
  const { isCallback } = await import('../host/signin.js');
  assert.ok(isCallback('http://127.0.0.1:1455/auth/callback?code=1', 'http://127.0.0.1:1455/auth/callback'));
  assert.ok(!isCallback('http://127.0.0.1:1455/auth/callback2?code=1', 'http://127.0.0.1:1455/auth/callback'));
  assert.ok(!isCallback('https://e.com/?r=http://127.0.0.1:1455/auth/callback', 'http://127.0.0.1:1455/auth/callback'));
}
// upgrading from 0.4.2: the local server everyone was given goes away only if it was never used
{
  const { loadSettings } = await import('../app/js/state.js');
  const router = { id: 'openrouter', type: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-mine' };
  const local = { id: 'openai-compat', type: 'openai', name: 'OpenAI-compatible', baseUrl: 'http://localhost:11434/v1', apiKey: '', extraHeaders: '' };
  const load = async (saved, listed = false) => {
    const { rpc } = HOST;
    HOST.rpc = async (kind, { op, args } = {}) => (op === 'readJSON' && args[0] === 'settings.json' ? structuredClone(saved) : op === 'exists' ? listed : null);
    try { return await loadSettings(); } finally { HOST.rpc = rpc; }
  };
  const ids = (s) => s.providers.map((p) => p.id);
  const base = { providers: [router, local], current: { providerId: 'openrouter', model: 'm' }, recents: [] };
  const s = await load(base);
  assert.deepEqual(ids(s), ['chatgpt', 'openrouter']);
  assert.equal(s.providers[1].apiKey, 'sk-mine');
  assert.deepEqual(s.current, base.current);
  const kept = ['chatgpt', 'openrouter', 'openai-compat'];
  assert.deepEqual(ids(await load({ ...base, current: { providerId: 'openai-compat', model: 'm' } })), kept, 'in use');
  assert.deepEqual(ids(await load({ ...base, recents: [{ providerId: 'openai-compat', model: 'm' }] })), kept, 'used recently');
  assert.deepEqual(ids(await load(base, true)), kept, 'has answered before');
  assert.deepEqual(ids(await load({ ...base, providers: [router, { ...local, baseUrl: 'http://box:8000/v1' }] })), kept, 'edited');
}
console.log('all tests passed');
