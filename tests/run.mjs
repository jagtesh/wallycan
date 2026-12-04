// node tests/run.mjs — unit tests for the pure modules (no browser needed).
import assert from 'node:assert/strict';
import { createZip, readZip } from '../js/zip.js';
import { indexModels, searchModels } from '../js/search.js';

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

// markdown + prepareMessages need browser globals stubbed
globalThis.document = { createElement: () => ({}) };
globalThis.chrome = { debugger: { onDetach: { addListener() {} } }, runtime: { getURL: (x) => x } };
globalThis.addEventListener = () => {};
globalThis.location = { origin: 'chrome-extension://x' };
const { md } = await import('../js/dom.js');
{
  const html = md('# Hi\n<script>alert(1)</script> **b** `c<d`\n\n- one\n- two\n\n```js\nlet a = "<x>";\n```\n[l](https://e.com/?a=1&b=2) [bad](javascript:alert(1))');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('<b>b</b>') && html.includes('<code>c&lt;d</code>'));
  assert.ok(html.includes('<ul><li>one</li><li>two</li></ul>'));
  assert.ok(html.includes('<pre><code>let a = &quot;&lt;x&gt;&quot;;</code></pre>'));
  assert.ok(html.includes('href="https://e.com/?a=1&amp;b=2"'));
  assert.ok(!html.includes('href="javascript'));
}
const { prepareMessages } = await import('../js/agent.js');
{
  const img = (n) => ({ role: 'user', _synthetic: true, content: [{ type: 'text', text: 't' }, { type: 'image_url', image_url: { url: `data:${n}` } }] });
  const msgs = [
    { role: 'user', content: 'go', _t: 1 },
    { role: 'assistant', content: '', _ms: 5, tool_calls: [{ id: 'a', type: 'function', function: { name: 'x', arguments: '' } }] },
    { role: 'tool', tool_call_id: 'a', content: 'y'.repeat(5000), _name: 'x' },
    img(1), img(2), img(3),
    { role: 'assistant', content: '', _error: 'boom' },
    { role: 'assistant', content: 'done' },
    ...Array.from({ length: 6 }, () => ({ role: 'user', content: 'pad' })),
  ];
  const out = prepareMessages(msgs, { maxContextChars: 1000 });
  assert.equal(out.length, msgs.length - 1, 'error-only message dropped');
  assert.equal(out[1].content, null);
  assert.equal(out[1].tool_calls[0].function.arguments, '{}');
  assert.ok(!('_ms' in out[1]) && !('_t' in out[0]));
  assert.ok(out[2].content.length < 600, 'old tool output trimmed');
  assert.equal(typeof out[3].content, 'string', 'oldest image dropped');
  assert.ok(Array.isArray(out[4].content) && Array.isArray(out[5].content));
}
console.log('all tests passed');
