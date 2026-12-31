// OpenAI-compatible chat completions (streaming + tool calls) and model listing.
import * as fs from './store.js';
import { hostFetch } from './host.js';

export function baseUrl(provider) {
  return String(provider.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '');
}

export function parseHeaders(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function headers(provider, json) {
  const h = { ...parseHeaders(provider.extraHeaders) };
  if (json) h['Content-Type'] = 'application/json';
  if (provider.apiKey) h.Authorization = `Bearer ${provider.apiKey.trim()}`;
  if (provider.type === 'openrouter') h['X-Title'] = 'WallyCan';
  if (/^https:\/\/api\.anthropic\.com\//.test(provider.baseUrl)) {
    h['anthropic-dangerous-direct-browser-access'] = 'true';
    if (!json) Object.assign(h, { 'x-api-key': provider.apiKey.trim(), 'anthropic-version': '2023-06-01' }); // its model list is not in the OpenAI format
  }
  return h;
}

function apiError(provider, status, text) {
  let msg = text;
  try {
    const j = JSON.parse(text);
    msg = j.error?.message || j.error || j.message || text;
    if (typeof msg !== 'string') msg = JSON.stringify(msg);
  } catch {}
  if (provider.type === 'chatgpt') return new Error(msg); // already worded for the user by the host
  const hint = status === 401 ? ' (check the connection in Settings → Connections)' : '';
  return new Error(`HTTP ${status}: ${String(msg).slice(0, 600)}${hint}`);
}

// ---------- models ----------
const perM = (v) => (v == null || v === '' || isNaN(+v) ? null : +v * 1e6);

function normalizeModel(m) {
  if (typeof m === 'string') m = { id: m };
  const id = m.id || m.name || m.model;
  if (!id) return null;
  return {
    id,
    name: m.name && m.name !== id ? m.name : '',
    ctx: m.context_length || m.context_window || m.max_context_length || null,
    inPrice: perM(m.pricing?.prompt),
    outPrice: perM(m.pricing?.completion),
    tools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes('tools') : null,
  };
}

const cachePath = (p) => `cache/models-${p.id}.json`;

export async function fetchModels(provider) {
  const res = await hostFetch(`${baseUrl(provider)}/models`, { headers: headers(provider, false) });
  if (!res.ok) throw apiError(provider, res.status, await res.text());
  const j = await res.json();
  const raw = Array.isArray(j) ? j : j.data || j.models || [];
  const models = raw.map(normalizeModel).filter(Boolean);
  await fs.writeJSON(cachePath(provider), { at: Date.now(), baseUrl: baseUrl(provider), models });
  return models;
}

/** Cached models (possibly stale) or null. */
export async function cachedModels(provider) {
  const c = await fs.readJSON(cachePath(provider), null);
  if (!c || c.baseUrl !== baseUrl(provider)) return null;
  return c;
}

// ---------- chat ----------
function mergeReasoningDetails(list, incoming) {
  for (const d of incoming) {
    const prev = list.find((x) => x.index === d.index && x.type === d.type && d.index != null);
    if (!prev) { list.push({ ...d }); continue; }
    for (const k of ['text', 'summary', 'data']) if (typeof d[k] === 'string') prev[k] = (prev[k] || '') + d[k];
    for (const k of ['signature', 'id', 'format']) if (d[k]) prev[k] = d[k];
  }
}

/**
 * Stream one assistant turn. onDelta(msg) fires as the message grows.
 * Resolves to { message, usage, finish }.
 */
export async function chat({ provider, model, messages, tools, signal, onDelta, checkpoint, maxTokens }) {
  // Output saved for replay to ChatGPT (host/responses.js) means nothing to another provider.
  if (provider.type !== 'chatgpt') {
    messages = messages.map((m) => {
      if (!m.reasoning_details?.some((d) => d.type === 'openai.responses')) return m;
      const { reasoning_details, ...rest } = m;
      return rest;
    });
  }
  const body = { model, messages, stream: true, stream_options: { include_usage: true } };
  if (maxTokens) body.max_tokens = maxTokens;
  if (tools?.length) { body.tools = tools; body.tool_choice = 'auto'; }
  const post = () => hostFetch(`${baseUrl(provider)}/chat/completions`, {
    method: 'POST', headers: headers(provider, true), body: JSON.stringify(body), signal,
  });

  let res = await post();
  if (res.status === 400) {
    const t = await res.text();
    if (!/stream_options/i.test(t)) throw apiError(provider, 400, t);
    delete body.stream_options;
    res = await post();
  }
  if (!res.ok) throw apiError(provider, res.status, await res.text());

  const msg = { role: 'assistant', content: '' };
  let usage = null;
  let finish = null;

  const absorb = (j) => {
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    if (j.usage) usage = j.usage;
    const ch = j.choices?.[0];
    if (!ch) return;
    if (ch.finish_reason) finish = ch.finish_reason;
    const d = ch.delta || ch.message || {};
    if (typeof d.content === 'string') msg.content += d.content;
    const r = d.reasoning ?? d.reasoning_content;
    if (typeof r === 'string' && r) msg._reasoning = (msg._reasoning || '') + r;
    if (Array.isArray(d.reasoning_details)) mergeReasoningDetails((msg.reasoning_details ||= []), d.reasoning_details);
    for (const tc of d.tool_calls || []) {
      const calls = (msg.tool_calls ||= []);
      let cur = tc.index != null ? calls[tc.index] : (tc.id ? calls.find((c) => c.id === tc.id) : calls[calls.length - 1]);
      if (!cur) {
        cur = { id: tc.id || '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.index != null) calls[tc.index] = cur; else calls.push(cur);
      }
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.function.name = tc.function.name;
      if (typeof tc.function?.arguments === 'string') cur.function.arguments += tc.function.arguments;
    }
    onDelta?.(msg);
  };

  if ((res.headers.get('content-type') || '').includes('application/json')) {
    const json = await res.json();
    await checkpoint?.();
    absorb(json);
  } else {
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '', ended = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        await checkpoint?.();
        buf += done ? '\n' : value;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data) continue;
          if (data === '[DONE]') { ended = true; break; }
          let j;
          try { j = JSON.parse(data); } catch { throw new Error('Invalid response stream. Retry the request.'); }
          absorb(j);
        }
        if (done || ended) break;
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    if (!ended && !finish) throw new Error('The response stream ended early. Retry the request.');
  }

  if (msg.tool_calls) {
    msg.tool_calls = msg.tool_calls.filter((c) => c && c.function.name);
    msg.tool_calls.forEach((c, i) => { if (!c.id) c.id = `call_${Date.now().toString(36)}_${i}`; });
    if (!msg.tool_calls.length) delete msg.tool_calls;
  }
  if (!msg.content && !msg.tool_calls?.length && !msg._reasoning) throw new Error('The model returned no response.');
  return { message: msg, usage, finish };
}
