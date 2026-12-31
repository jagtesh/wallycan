// "Sign in with ChatGPT" for open-source apps: uses the person's ChatGPT plan, with no API key or secret.
// https://developers.openai.com/siwc/token-sharing-open-source
// Tokens stay in the host, in IndexedDB. The app only sees the account's email address and sends its
// requests to chatgpt:/…, so tokens never reach settings, exports, the agent's file tools or its code.
import { captureRedirect, pkce, randomToken } from './signin.js';
import { toResponses, toChunks, collect, errorText } from './responses.js';

const ISSUER = 'https://auth.openai.com';
const AUTH = `${ISSUER}/api/accounts`;
const API = 'https://api.openai.com/v1';
const REDIRECT = 'http://127.0.0.1:1455/auth/callback';
const NEW_CLIENT = 'dynamic_agent_client'; // registers this install; the callback returns its own client ID
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const EARLY_MS = 3 * 60 * 1000; // renew this long before a token expires
const RECONNECT = 'Your ChatGPT sign-in has ended. Sign in again in Settings → Connections.';
// Refresh errors that no retry can fix.
const DEAD = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

// ---------- storage: { hostId, clientId, sub, email, idToken, declined, access, refresh, expires } ----------
let dbP;
const db = () => (dbP ??= new Promise((resolve, reject) => {
  const r = indexedDB.open('wallycan-accounts', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('accounts');
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => { dbP = null; reject(r.error); };
}));
async function store(mode, op) {
  const tx = (await db()).transaction('accounts', mode);
  const req = op(tx.objectStore('accounts'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
const load = async () => (await store('readonly', (s) => s.get('chatgpt'))) || {};
const save = (rec) => store('readwrite', (s) => s.put(rec, 'chatgpt'));
// Refresh tokens work once, and every open panel is its own page: take turns.
const exclusive = (fn) => navigator.locks.request('wallycan-chatgpt', fn);

/** What the app may know. */
const publicInfo = (r) => ({ connected: !!r.refresh, email: r.email || '' });
export const account = async () => publicInfo(await load());

// ---------- sign-in ----------
const form = (path, fields) => fetch(`${AUTH}/${path}`, { method: 'POST', body: new URLSearchParams(fields), signal: AbortSignal.timeout(60000) });

const fromBase64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const json = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

/** Check an ID token's signature and claims. Returns its claims. */
export async function verifyIdToken(token, { keys, clientId, nonce, now = Date.now() }) {
  const [head, payload, signature] = String(token).split('.');
  const { alg, kid } = json(fromBase64url(head));
  const jwk = keys.find((k) => k.kid === kid);
  if (alg !== 'RS256' || !jwk) throw new Error('unknown signing key');
  const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, algorithm, false, ['verify']);
  if (!await crypto.subtle.verify(algorithm, key, fromBase64url(signature), new TextEncoder().encode(`${head}.${payload}`))) throw new Error('bad signature');
  const c = json(fromBase64url(payload));
  if (c.iss !== ISSUER) throw new Error('wrong issuer');
  if (![c.aud].flat().includes(clientId)) throw new Error('wrong audience');
  if (!(c.exp * 1000 > now - 60000)) throw new Error('expired');
  if (c.nonce !== nonce) throw new Error('wrong nonce');
  if (!c.sub) throw new Error('no subject');
  return c;
}

/** fresh: register again, to use a different account from the one signed in before. */
export async function signIn({ fresh = false, signal } = {}) {
  let rec = await load();
  if (!rec.hostId) await save(rec = { ...rec, hostId: `urn:uuid:${crypto.randomUUID()}` });
  const known = fresh ? null : rec.clientId;
  const { verifier, challenge } = await pkce();
  const state = randomToken();
  const nonce = randomToken();
  const back = await captureRedirect(`${AUTH}/authorize?${new URLSearchParams({
    client_id: known || NEW_CLIENT, ext_agent_host_id: rec.hostId,
    ...(known ? { ...(rec.idToken && { id_token_hint: rec.idToken }), ...(rec.email && { login_hint: rec.email }), ...(rec.declined && { prompt: 'consent' }) } : { agent_name_hint: 'WallyCan' }),
    response_type: 'code', redirect_uri: REDIRECT, resource: API, scope: SCOPE,
    state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
  })}`, REDIRECT, signal);

  if (back.get('state') !== state || (back.has('iss') && back.get('iss') !== ISSUER)) throw new Error('The ChatGPT sign-in did not match this request. Try again.');
  const denied = back.get('error');
  if (denied === 'access_denied') throw new Error('ChatGPT was not connected. Nothing was changed.');
  if (denied) {
    // The saved registration may be gone. Register again on the next attempt.
    if (known) await save({ hostId: rec.hostId });
    throw new Error(`ChatGPT sign-in failed: ${back.get('error_description') || denied}`);
  }
  const clientId = back.get('client_id') || known;
  if (!clientId || clientId === NEW_CLIENT || (known && clientId !== known)) throw new Error('ChatGPT did not finish registering WallyCan. Try again.');

  const res = await form('oauth/token', { grant_type: 'authorization_code', client_id: clientId, code: back.get('code') || '', code_verifier: verifier, redirect_uri: REDIRECT, resource: API });
  const t = await res.json().catch(() => ({}));
  if (!res.ok || !t.access_token || !t.refresh_token) throw new Error(`ChatGPT sign-in failed (${t.error?.code || t.error || `HTTP ${res.status}`}). Try again.`);
  let claims;
  try {
    const { keys } = await (await fetch(`${ISSUER}/.well-known/jwks.json`)).json();
    claims = await verifyIdToken(t.id_token, { keys, clientId, nonce });
    if (known && rec.sub && claims.sub !== rec.sub) throw new Error('different account');
  } catch (e) { throw new Error(`Could not verify the ChatGPT sign-in: ${e.message}. Try again.`); }

  const allowed = String(t.scope || '').split(' ').includes(PLAN_SCOPE);
  const next = { hostId: rec.hostId, clientId, sub: claims.sub, email: claims.email || '', idToken: t.id_token, declined: !allowed };
  if (allowed) Object.assign(next, { access: t.access_token, refresh: t.refresh_token, expires: Date.now() + (t.expires_in || 3600) * 1000 });
  await exclusive(() => save(next));
  if (!allowed) throw new Error('You signed in, but didn’t allow WallyCan to use your ChatGPT plan. Try again and allow it, or connect another way.');
  return publicInfo(next);
}

/** Forget the tokens. The registration stays, so signing in again needs no new approval. */
export const signOut = () => exclusive(async () => {
  const { hostId, clientId, sub, email, refresh } = await load();
  let revoked = !refresh;
  if (refresh) revoked = await form('oauth/revoke', { token: refresh, token_type_hint: 'refresh_token', client_id: clientId }).then((r) => r.ok, () => false);
  await save({ hostId, clientId, sub, email });
  return { revoked };
});

/** A usable access token. rejected: a token the API just refused, so it must be replaced. */
async function accessToken(rejected) {
  const good = (r) => r.access && r.access !== rejected && r.expires - Date.now() > EARLY_MS;
  let rec = await load();
  if (good(rec)) return rec;
  return exclusive(async () => {
    rec = await load();
    if (good(rec)) return rec;
    if (!rec.refresh) throw new Error(RECONNECT);
    const res = await form('oauth/token', { grant_type: 'refresh_token', client_id: rec.clientId, refresh_token: rec.refresh, resource: API });
    const t = await res.json().catch(() => ({}));
    if (!res.ok || !t.access_token) {
      if (!DEAD.has(t.error?.code || t.error)) throw new Error(`ChatGPT could not renew your sign-in (HTTP ${res.status}). Try again shortly.`);
      const { access, refresh, expires, ...rest } = rec;
      await save(rest);
      throw new Error(RECONNECT);
    }
    rec = { ...rec, access: t.access_token, refresh: t.refresh_token || rec.refresh, idToken: t.id_token || rec.idToken, expires: Date.now() + (t.expires_in || 3600) * 1000 };
    await save(rec);
    return rec;
  });
}

// ---------- requests ----------
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Answers chatgpt:/models and chatgpt:/chat/completions like an OpenAI-compatible server. */
export async function chatgptFetch(url, { body, signal } = {}) {
  const path = url.replace(/^chatgpt:\/?/, '');
  const chat = path === 'chat/completions' ? JSON.parse(body) : null;
  if (!chat && path !== 'models') return reply(404, { error: { message: `Unknown ChatGPT address ${path}` } });
  let rec;
  const send = async (rejected) => {
    rec = await accessToken(rejected);
    return fetch(`${API}/${chat ? 'responses' : 'models'}`, {
      signal, redirect: 'error', credentials: 'omit',
      headers: { Authorization: `Bearer ${rec.access}`, ...(chat && { 'Content-Type': 'application/json' }) },
      ...(chat && { method: 'POST', body: JSON.stringify(toResponses(chat, `${rec.clientId}/${chat.model}`)) }),
    });
  };
  let res;
  try {
    res = await send();
    if (res.status === 401) res = await send(rec.access);
  } catch (e) {
    if (signal?.aborted || e.name === 'TypeError') throw e;
    return reply(401, { error: { message: e.message } });
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    return reply(res.status, { error: { message: errorText(j.error || j, res.status) } });
  }
  if (!chat) {
    const { models = [] } = await res.json();
    return reply(200, { data: models.filter((m) => m.visibility === 'list').map((m) => ({ id: m.slug, name: m.display_name, context_length: m.context_window })) });
  }
  const chunks = toChunks(res.body, `${rec.clientId}/${chat.model}`);
  if (!chat.stream) return reply(200, await collect(chunks));
  const enc = new TextEncoder();
  let finished = false;
  return new Response(new ReadableStream({
    async pull(out) {
      const { value, done } = await chunks.next();
      if (value) finished ||= !!value.choices?.[0].finish_reason;
      if (value) out.enqueue(enc.encode(`data: ${JSON.stringify(value)}\n\n`));
      if (!done) return;
      if (finished) out.enqueue(enc.encode('data: [DONE]\n\n'));
      out.close();
    },
    cancel: () => chunks.return(),
  }), { headers: { 'content-type': 'text/event-stream' } });
}
