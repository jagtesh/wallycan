// Minimal MCP client over Streamable HTTP (JSON or SSE responses), plus tool discovery for the agent.
import { parseHeaders } from './providers.js';
import { hostFetch, info } from './host.js';

const PROTOCOL = '2025-06-18';

class McpClient {
  constructor(server) {
    this.server = server;
    this.session = null;
    this.version = null;
    this.seq = 0;
    this.initP = null;
  }

  async post(body, signal) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...parseHeaders(this.server.headers),
    };
    if (this.session) h['Mcp-Session-Id'] = this.session;
    if (this.version) h['MCP-Protocol-Version'] = this.version;
    return hostFetch(this.server.url, { method: 'POST', headers: h, body: JSON.stringify(body), signal });
  }

  async rpc(method, params, signal) {
    const id = ++this.seq;
    const res = await this.post({ jsonrpc: '2.0', id, method, params }, signal);
    if (!res.ok) throw new Error(`MCP ${this.server.name}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.session = sid;
    let reply;
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      outer: for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value.replace(/\r\n/g, '\n');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const event = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
          if (!data) continue;
          let j;
          try { j = JSON.parse(data); } catch { continue; }
          if (j.id === id) { reply = j; reader.cancel().catch(() => {}); break outer; }
        }
      }
    } else {
      reply = await res.json();
    }
    if (!reply) throw new Error(`MCP ${this.server.name}: no response to ${method}`);
    if (reply.error) throw new Error(`MCP ${this.server.name}: ${reply.error.message || JSON.stringify(reply.error)}`);
    return reply.result;
  }

  init(signal) {
    return (this.initP ??= (async () => {
      const r = await this.rpc('initialize', {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'wallycan', version: info.version },
      }, signal);
      this.version = r.protocolVersion || PROTOCOL;
      await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal).catch(() => {});
      return r;
    })().catch((e) => { this.initP = null; throw e; }));
  }

  async listTools(signal) {
    await this.init(signal);
    const tools = [];
    let cursor;
    do {
      const r = await this.rpc('tools/list', cursor ? { cursor } : {}, signal);
      tools.push(...(r.tools || []));
      cursor = r.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name, args, signal) {
    await this.init(signal);
    return this.rpc('tools/call', { name, arguments: args || {} }, signal);
  }
}

const clients = new Map();
function clientFor(server) {
  const key = `${server.id}|${server.url}|${server.headers || ''}`;
  if (!clients.has(key)) clients.set(key, new McpClient(server));
  return clients.get(key);
}

export const listServerTools = (server, signal) => clientFor(server).listTools(signal);

const safe = (s) => String(s).replace(/[^a-zA-Z0-9_-]+/g, '_');

/**
 * Tools from every enabled server, shaped like local tools.
 * Returns { tools: [{ name, description, parameters, risk, run }], errors: [string] }.
 */
export async function loadMcpTools(servers, signal) {
  const tools = [];
  const errors = [];
  await Promise.all((servers || []).filter((s) => s.enabled && s.url).map(async (server) => {
    try {
      const client = clientFor(server);
      for (const t of await client.listTools(signal)) {
        tools.push({
          name: `mcp_${safe(server.name || server.id)}_${safe(t.name)}`.slice(0, 64),
          description: `[MCP: ${server.name}] ${t.description || t.name}`.slice(0, 1000),
          parameters: t.inputSchema || { type: 'object', properties: {} },
          risk: 'mcp',
          async run(args, ctx) {
            const r = await client.callTool(t.name, args, ctx.signal);
            const parts = [];
            for (const c of r.content || []) {
              if (c.type === 'text') parts.push(c.text);
              else if (c.type === 'image' && c.data) { ctx.attachImage(`data:${c.mimeType || 'image/png'};base64,${c.data}`); parts.push('[image attached]'); }
              else parts.push(JSON.stringify(c));
            }
            if (r.structuredContent && !parts.length) parts.push(JSON.stringify(r.structuredContent));
            const text = parts.join('\n');
            if (r.isError) throw new Error(text || 'MCP tool reported an error');
            return text;
          },
        });
      }
    } catch (e) {
      errors.push(`${server.name || server.url}: ${e.message}`);
    }
  }));
  return { tools, errors };
}
