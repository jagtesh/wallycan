// Signing in to ChatGPT and OpenRouter, driven through the real buttons in the real browser.
// The providers are played by a local server: host page requests to them are pointed at it.
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
export function idToken(claims, header = { alg: 'RS256', kid: 'k1' }) {
  const body = `${b64(header)}.${b64(claims)}`;
  return `${body}.${sign('sha256', Buffer.from(body), privateKey).toString('base64url')}`;
}

export async function testConnections({ panel, host, until, modelServer }) {
  const seen = { authorize: [], token: [], responses: [], revoked: [], openrouter: [] };
  const next = { authorize: '', responses: '' }; // what the next request should do instead of succeeding
  const codes = new Map();
  let issued = 0, access = '';
  const tokens = (nonce) => {
    issued++;
    access = `SECRET-access-${issued}`;
    return { access_token: access, refresh_token: `SECRET-refresh-${issued}`, token_type: 'Bearer', expires_in: 3600,
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      id_token: idToken({ iss: 'https://auth.openai.com', aud: 'oaiapp_issued', sub: 'user-1', email: 'sam@example.com', exp: Date.now() / 1000 + 600, nonce }) };
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let raw = '';
    for await (const c of req) raw += c;
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const q = url.searchParams;
    if (url.pathname === '/auth/api/accounts/authorize') {
      seen.authorize.push(Object.fromEntries(q));
      const how = next.authorize;
      next.authorize = '';
      if (how === 'wait') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<title>Sign in</title>'); }
      const back = new URL(q.get('redirect_uri'));
      back.searchParams.set('state', how === 'forged' ? 'nope' : q.get('state'));
      if (how === 'deny') back.searchParams.set('error', 'access_denied');
      else {
        codes.set('code-1', { challenge: q.get('code_challenge'), nonce: q.get('nonce') });
        back.searchParams.set('code', 'code-1');
        back.searchParams.set('client_id', 'oaiapp_issued');
      }
      // Real sign-in pages leave by a server redirect or by script. Cover both.
      if (q.get('client_id') === 'dynamic_agent_client') { res.writeHead(302, { location: back.href }); return res.end(); }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<script>location.href = ${JSON.stringify(back.href)}</script>`);
    }
    if (url.pathname === '/auth/api/accounts/oauth/token') {
      const f = Object.fromEntries(new URLSearchParams(raw));
      seen.token.push(f);
      if (f.grant_type === 'refresh_token') return f.refresh_token === `SECRET-refresh-${issued}` ? json(200, tokens()) : json(400, { error: 'invalid_grant' });
      const c = codes.get(f.code);
      codes.delete(f.code);
      if (!c || createHash('sha256').update(f.code_verifier).digest('base64url') !== c.challenge) return json(400, { error: 'invalid_grant' });
      return json(200, tokens(c.nonce));
    }
    if (url.pathname === '/auth/api/accounts/oauth/revoke') { seen.revoked.push(raw); return res.end(); }
    if (url.pathname === '/auth/.well-known/jwks.json') return json(200, { keys: [jwk] });
    if (url.pathname.startsWith('/api/') && req.headers.authorization !== `Bearer ${access}`) return json(401, { detail: 'bad token' });
    if (url.pathname === '/api/v1/models') return json(200, { models: [{ slug: 'hidden', display_name: 'Hidden', visibility: 'hide' }, { slug: 'gpt-best', display_name: 'GPT Best', visibility: 'list' }, { slug: 'gpt-small', display_name: 'GPT Small', visibility: 'list' }] });
    if (url.pathname === '/api/v1/responses') {
      const body = JSON.parse(raw);
      seen.responses.push(body);
      if (next.responses === 'limit') { next.responses = ''; return json(429, { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } }); }
      res.writeHead(200); // the real route may omit the content type
      const ev = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'ENCRYPTED' };
      if (body.input.some((i) => i.type === 'function_call_output')) {
        ev('response.output_text.delta', { delta: 'Tabs ' }); ev('response.output_text.delta', { delta: 'counted.' });
      } else {
        const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'tabs_list', status: 'completed' };
        ev('response.reasoning_summary_text.delta', { delta: 'Looking' });
        ev('response.output_item.done', { output_index: 0, item: reasoning });
        ev('response.output_item.added', { output_index: 1, item: { ...call, arguments: '' } });
        ev('response.function_call_arguments.delta', { output_index: 1, delta: '{}' });
        ev('response.output_item.done', { output_index: 1, item: { ...call, arguments: '{}' } });
      }
      ev('response.completed', { response: { usage: { input_tokens: 11, output_tokens: 7 } } });
      return res.end();
    }
    if (url.pathname === '/openrouter/auth') {
      seen.openrouter.push(Object.fromEntries(q));
      const back = new URL(q.get('callback_url'));
      back.searchParams.set('code', 'or-code');
      back.searchParams.set('state', q.get('state'));
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === '/openrouter/api/v1/auth/keys') { seen.openrouter.push(JSON.parse(raw)); return json(200, { key: 'sk-or-new' }); }
    if (url.pathname === '/openrouter/api/v1/models') return json(200, { data: [{ id: 'a/b', name: 'B' }, { id: 'openrouter/auto', name: 'Auto Router' }] });
    json(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fake = `http://127.0.0.1:${server.address().port}`;
  // The code must never be delivered to whatever is listening on the callback port.
  let delivered = 0;
  const listener = http.createServer((req, res) => { delivered++; res.end(); });
  await new Promise((r) => { listener.on('error', r); listener.listen(1455, r); });

  await host.evaluate(`(() => {
    const to = (u) => String(u).replace('https://auth.openai.com', ${JSON.stringify(fake)} + '/auth').replace('https://api.openai.com', ${JSON.stringify(fake)} + '/api').replace('https://openrouter.ai', ${JSON.stringify(fake)} + '/openrouter');
    const { fetch } = window, { update } = chrome.tabs;
    window.fetch = (u, o) => fetch(to(u), o);
    chrome.tabs.update = (id, o) => update(id, o.url ? { ...o, url: to(o.url) } : o);
    window.unpatch = () => { window.fetch = fetch; chrome.tabs.update = update; };
  })()`);

  const text = (sel) => panel.evaluate(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`);
  const press = (label) => panel.evaluate(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)} && x.offsetParent); if (!b) throw new Error('no button ' + ${JSON.stringify(label)}); b.click(); })()`);
  const say = (t) => panel.evaluate(`(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(t)}; i.dispatchEvent(new Event('input')); document.getElementById('btn-send').click(); })()`);
  const tabCount = () => host.evaluate('chrome.tabs.query({}).then((t) => t.length)');
  const settings = () => panel.evaluate(`__import('js/state.js').then(({ S }) => S.settings)`);
  const idle = () => until(() => panel.evaluate(`__import('js/state.js').then(({ S }) => !S.runs.size)`), 'run to finish');

  // --- first run: three ways to connect, none of them needing setup elsewhere ---
  assert.deepEqual(await panel.evaluate(`[...document.querySelectorAll('.setup .way > button')].map((b) => b.textContent)`), ['Continue with ChatGPT', 'Continue with OpenRouter', 'Use an API key or local server']);
  assert.equal(await text('#btn-model'), 'Connect an AI');
  const tabs = await tabCount();

  next.authorize = 'deny';
  await press('Continue with ChatGPT');
  await until(async () => /Nothing was changed/.test(await text('.connect .error')), 'declined sign-in');
  next.authorize = 'forged';
  await press('Continue with ChatGPT');
  await until(async () => /did not match/.test(await text('.connect .error')), 'forged state refused');
  next.authorize = 'wait';
  await press('Continue with ChatGPT');
  await until(async () => (await tabCount()) === tabs + 1 && /Finish signing in/.test(await text('.connect')), 'sign-in tab');
  await until(() => Promise.resolve(seen.authorize.length === 3), 'sign-in page');
  await press('Cancel');
  await until(async () => /cancelled/.test(await text('.connect .error')), 'cancelled sign-in');
  assert.equal(seen.token.length, 0, 'no code was exchanged');
  assert.equal(await tabCount(), tabs, 'sign-in tabs are closed');

  await press('Continue with ChatGPT');
  await until(async () => /using your ChatGPT plan/.test(await text('.note')), 'signed in');
  const [a, , , d] = seen.authorize;
  assert.equal(d.client_id, 'dynamic_agent_client');
  assert.equal(d.agent_name_hint, 'WallyCan');
  assert.equal(d.redirect_uri, 'http://127.0.0.1:1455/auth/callback');
  assert.match(d.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(d.ext_agent_host_id, a.ext_agent_host_id, 'one host ID per install');
  assert.notEqual(d.state, a.state);
  assert.equal(seen.token[0].client_id, 'oaiapp_issued');
  await press('Got it');
  assert.equal(await panel.evaluate(`!!document.querySelector('.setup')`), false, 'ready to chat');
  assert.equal(await text('#btn-model'), 'ChatGPT plan · gpt-best');
  console.log('✓ ChatGPT: declined, forged, cancelled and completed sign-in; first message can be sent right away');

  // --- a run with a tool call, then errors ---
  await say('Count my tabs');
  await idle();
  assert.match(await text('.msgs'), /Tabs counted\./);
  const [first, second] = seen.responses;
  assert.equal(first.store, false);
  assert.equal(first.stream, true);
  assert.equal(first.input[0].type, 'additional_tools');
  assert.ok(first.instructions && !first.tools && !JSON.stringify(first.input).includes('"system"'));
  assert.deepEqual(second.input.slice(2).map((i) => i.type), ['reasoning', 'function_call', 'function_call_output'], 'reasoning is replayed with its call');
  assert.equal(second.input[2].encrypted_content, 'ENCRYPTED');
  assert.equal(second.input[3].arguments, '{}');

  access = 'revoked-elsewhere'; // the saved token stops working: renew once and carry on
  await say('Again');
  await idle();
  assert.equal(seen.token.at(-1).grant_type, 'refresh_token');
  assert.equal(await panel.evaluate(`document.querySelectorAll('.msgs .error').length`), 0);
  next.responses = 'limit';
  await say('Too much');
  await idle();
  assert.match(await text('.msgs .error'), /usage limit reached[\s\S]*Manage usage[\s\S]*Retry/);

  // --- tokens stay in the host ---
  const leaks = await host.evaluate(`import('/host/store.js').then(async (fs) => (await fs.walk()).filter((f) => new TextDecoder().decode(f.data).includes('SECRET-')).map((f) => f.path))`);
  assert.deepEqual(leaks, [], 'no token in the app’s files or in exports');
  assert.equal(JSON.stringify(await panel.evaluate(`HOST.rpc('account')`)), '{"connected":true,"email":"sam@example.com"}');
  console.log('✓ ChatGPT: tools, reasoning replay, token renewal, usage limit, tokens kept from the app');

  // --- recovery mode's assistant asks for a plain answer ---
  const plain = await host.evaluate(`import('/host/chatgpt.js').then(async (m) => (await m.chatgptFetch('chatgpt:/chat/completions', { body: JSON.stringify({ model: 'gpt-best', messages: [{ role: 'user', content: 'hi' }] }) })).json())`);
  assert.equal(plain.choices[0].message.tool_calls[0].function.name, 'tabs_list');

  // --- sign out, and back in to the same registration ---
  await panel.evaluate(`window.confirm = () => true; document.querySelector('[data-view=settings]').click()`);
  assert.match(await text('.settings'), /Using the plan of sam@example\.com/);
  await press('Sign out');
  await until(async () => /Signs in as sam@example\.com/.test(await text('.connect')), 'signed out');
  assert.match(seen.revoked[0], /SECRET-refresh/);
  await press('Continue with ChatGPT');
  await until(async () => /Using the plan of/.test(await text('.settings')), 'signed in again');
  assert.equal(seen.authorize.at(-1).client_id, 'oaiapp_issued');
  assert.equal(seen.authorize.at(-1).agent_name_hint, undefined);
  assert.equal(await panel.evaluate(`!!document.querySelector('.note')`), false, 'the plan note is shown once');
  await press('Sign out');
  await until(async () => /Signs in as/.test(await text('.connect')), 'signed out again');

  assert.equal(await text('#btn-model'), 'Connect an AI', 'a signed-out model is not offered');

  // --- OpenRouter ---
  await press('Continue with OpenRouter');
  await until(async () => (await settings()).current.model === 'openrouter/auto', 'OpenRouter connected');
  assert.equal((await settings()).providers.find((p) => p.id === 'openrouter').apiKey, 'sk-or-new');
  const [ask, exchange] = seen.openrouter;
  assert.equal(createHash('sha256').update(exchange.code_verifier).digest('base64url'), ask.code_challenge);
  assert.equal(ask.key_label, 'WallyCan');
  await press('Disconnect');
  assert.equal((await settings()).current.model, '');
  assert.equal(delivered, 0, 'no sign-in code left the browser');
  assert.equal(await tabCount(), tabs);
  console.log('✓ OpenRouter: one click to a working model, disconnect; no code reached the callback port');

  // --- API key / local server ---
  await press('Use an API key or local server');
  const fill = (service, url, key) => panel.evaluate(`(() => { const f = document.querySelector('.keyform'); const s = f.querySelector('select'); s.value = ${JSON.stringify(service)}; s.dispatchEvent(new Event('change')); if (${JSON.stringify(url)}) f.querySelector('input[type=url]').value = ${JSON.stringify(url)}; f.querySelector('input[type=password]').value = ${JSON.stringify(key)}; return !f.querySelector('input[type=url]').offsetParent; })()`);
  assert.equal(await fill('claude', '', ''), true, 'a known service needs no address');
  assert.equal(await fill('other', 'http://127.0.0.1:9/v1', ''), false);
  await press('Connect');
  await until(async () => /Nothing answered/.test(await text('.keyform')), 'unreachable server');
  await fill('other', `${modelServer}/v1`, 'k');
  await press('Connect');
  await until(async () => /3000 models/.test(await text('.mp-panel')), 'model list opens');
  await panel.evaluate(`document.querySelector('.mp-panel input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  assert.equal((await settings()).current.model, 'vendor0/model-0');
  console.log('✓ API key form: known services, unreachable server, custom server');

  // Leave a clean install for the tests that follow.
  await panel.evaluate(`(async () => { const st = await __import('js/state.js'); await st.deleteAllConvs(); Object.assign(st.S.settings, { providers: st.S.settings.providers.slice(0, 2), current: { providerId: '', model: '' }, recents: [] }); st.saveSettings(); document.getElementById('btn-new').click(); document.getElementById('toast')?.remove(); await new Promise((r) => setTimeout(r, 400)); })()`);
  await host.evaluate('unpatch()');
  server.close(); server.closeAllConnections();
  listener.close();
}
