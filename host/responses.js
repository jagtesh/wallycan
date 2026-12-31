// Chat Completions ⇄ Responses API, for requests that use a ChatGPT plan. The app and recovery mode
// speak Chat Completions; that plan only accepts streamed, unstored Responses requests.
// https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations

export const USAGE_URL = 'https://chatgpt.com/settings/usage';
// Marks the model's own output items (including its encrypted reasoning) on a saved message, so the
// next request can replay them exactly. `source` is the account and model they are valid for.
const REPLAY = 'openai.responses';

const parts = (content) => (typeof content === 'string' ? content : (content || []).map((p) => (p.type === 'image_url'
  ? { type: 'input_image', image_url: p.image_url.url, detail: p.image_url.detail || 'auto' }
  : { type: 'input_text', text: p.text || '' })));
const plain = (content) => (typeof content === 'string' ? content : (content || []).map((p) => p.text || '').join('\n'));

function assistantItems(m, source) {
  const calls = new Map((m.tool_calls || []).map((c) => [c.id, c.function]));
  const out = [];
  const saved = m.reasoning_details?.find((d) => d.type === REPLAY && d.source === source);
  if (saved) {
    for (const item of saved.items) {
      if (item.type !== 'function_call') { out.push(item); continue; }
      const fn = calls.get(item.call_id);
      if (fn) out.push({ ...item, arguments: fn.arguments });
      calls.delete(item.call_id);
    }
  } else if (m.content) out.push({ role: 'assistant', content: plain(m.content) });
  for (const [call_id, fn] of calls) out.push({ type: 'function_call', call_id, name: fn.name, arguments: fn.arguments });
  return out;
}

export function toResponses(body, source = '') {
  const input = [];
  let instructions = '';
  // Top-level function tools are not accepted on this route.
  if (body.tools?.length) {
    input.push({ type: 'additional_tools', role: 'developer', tools: body.tools.map(({ function: f }) => ({
      type: 'function', name: f.name, description: f.description || '', strict: false,
      parameters: f.parameters || { type: 'object', properties: {} },
    })) });
  }
  body.messages.forEach((m, i) => {
    if (m.role === 'system' && i === 0) instructions = plain(m.content);
    else if (m.role === 'system') input.push({ role: 'developer', content: plain(m.content) });
    else if (m.role === 'assistant') input.push(...assistantItems(m, source));
    else if (m.role === 'tool') input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: plain(m.content) });
    else input.push({ role: m.role, content: parts(m.content) });
  });
  return {
    model: body.model, input, store: false, stream: true,
    ...(instructions && { instructions }),
    // Output limits are not accepted here. A caller that sets one wants a short, quick answer.
    reasoning: { summary: 'auto', ...(body.max_tokens && { effort: 'low' }) },
  };
}

/** What to tell the user for an error from the API. */
export function errorText(error, status) {
  const code = error?.code || '';
  const text = error?.message || (typeof error?.detail === 'string' && error.detail) || '';
  if (code === 'subscription_sharing_usage_limit_exceeded') return 'ChatGPT usage limit reached. Your plan or the limit set for WallyCan has run out for now.';
  if (code === 'subscription_sharing_user_not_eligible') return 'This ChatGPT account can’t be used here. It needs a Plus or Pro plan, or your workspace may not allow it.';
  if (/^subscription_sharing_(usage|user)_unavailable$/.test(code)) return 'ChatGPT could not check your plan right now. Try again shortly.';
  if (code === 'subscription_sharing_unsupported_capability') return `Your ChatGPT plan doesn’t support part of this request${error.param ? ` (${error.param})` : ''}. ${text}`.trim();
  return `ChatGPT: ${text || code || `HTTP ${status}`}`;
}

/** Yield the `data:` payloads of an event stream. */
async function* events(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buf += done ? '\n' : value;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('data:') && line !== 'data: [DONE]') yield JSON.parse(line.slice(5));
      }
      if (done) return;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Responses events → Chat Completions chunks. Ends without a finish reason if the stream was cut off. */
export async function* toChunks(stream, source = '') {
  const chunk = (delta, extra) => ({ choices: [{ index: 0, delta, ...extra }] });
  const items = [];
  const calls = new Map(); // output_index → { index, streamed }
  for await (const e of events(stream)) {
    switch (e.type) {
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        yield chunk({ content: e.delta });
        break;
      case 'response.reasoning_summary_text.delta':
        yield chunk({ reasoning: e.delta });
        break;
      case 'response.reasoning_summary_part.added':
        if (e.summary_index > 0) yield chunk({ reasoning: '\n\n' });
        break;
      case 'response.output_item.added':
        if (e.item.type !== 'function_call') break;
        calls.set(e.output_index, { index: calls.size, streamed: false });
        yield chunk({ tool_calls: [{ index: calls.size - 1, id: e.item.call_id, type: 'function', function: { name: e.item.name, arguments: '' } }] });
        break;
      case 'response.function_call_arguments.delta': {
        const call = calls.get(e.output_index);
        if (!call) break;
        call.streamed = true;
        yield chunk({ tool_calls: [{ index: call.index, function: { arguments: e.delta } }] });
        break;
      }
      case 'response.output_item.done': {
        if (e.item.type !== 'function_call') { items.push(e.item); break; }
        const { arguments: args, ...rest } = e.item; // the arguments are already saved with the call
        items.push(rest);
        const call = calls.get(e.output_index);
        if (call && !call.streamed) yield chunk({ tool_calls: [{ index: call.index, function: { arguments: args } }] });
        break;
      }
      case 'response.completed':
      case 'response.incomplete': {
        const { usage, incomplete_details: cut } = e.response;
        if (items.length) yield chunk({ reasoning_details: [{ type: REPLAY, index: 0, source, items }] });
        yield {
          ...chunk({}, { finish_reason: cut ? (cut.reason === 'max_output_tokens' ? 'length' : cut.reason) : calls.size ? 'tool_calls' : 'stop' }),
          ...(usage && { usage: { prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens } }),
        };
        return;
      }
      case 'response.failed':
        yield { error: { message: errorText(e.response?.error) } };
        return;
      case 'error':
        yield { error: { message: errorText(e.error || e) } };
        return;
    }
  }
}

/** Collect chunks into one Chat Completions message, for a caller that did not ask to stream. */
export async function collect(chunks) {
  const message = { role: 'assistant', content: '' };
  let finished = false;
  for await (const c of chunks) {
    if (c.error) throw new Error(c.error.message);
    const { delta: d, finish_reason } = c.choices[0];
    finished ||= !!finish_reason;
    if (d.content) message.content += d.content;
    for (const t of d.tool_calls || []) {
      const call = ((message.tool_calls ||= [])[t.index] ||= { id: t.id, type: 'function', function: { name: t.function.name, arguments: '' } });
      call.function.arguments += t.function.arguments;
    }
  }
  if (!finished) throw new Error('The response ended early. Try again.');
  return { choices: [{ message }] };
}
