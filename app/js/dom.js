// Small DOM helpers and a safe markdown renderer.
import { download as hostDownload } from './host.js';
import { icon } from './icons.js';

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(Infinity).filter((x) => x != null && x !== false));
  return el;
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ESC[c]);

// Keep code and link destinations out of the emphasis parser.
function inline(text) {
  const tokens = [];
  const token = (html) => '\0' + (tokens.push(html) - 1) + '\0';
  const s = text.replace(/\x00/g, '').replace(/`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_, code, label, url) => token(code ? '<code>' + esc(code) + '</code>'
      : '<a href="' + esc(url) + '" target="_blank" rel="noreferrer noopener">' + esc(label) + '</a>'));
  return esc(s).replace(/\*\*([^*]+)\*\*|(?<![\p{L}\p{N}_])__([^_]+)__(?![\p{L}\p{N}_])/gu, '<b>$1$2</b>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
    .replace(/(?<![\p{L}\p{N}_])_([^_\s][^_]*?)_(?![\p{L}\p{N}_])/gu, '<i>$1</i>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\0(\d+)\0/g, (_, i) => tokens[i]);
}

function cells(line) {
  const parts = line.trim().split(/(?<!\\)\|/);
  if (!parts[0]) parts.shift();
  if (!parts.at(-1)) parts.pop();
  return parts.map((s) => s.trim().replace(/\\\|/g, '|'));
}

const startsBlock = (s) => /^ {0,3}(?:>|#{1,6}\s|[`~]{3,}|(?:[-+*•]|\d+[.)])\s|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(s);

export function md(src, depth = 0) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let list = null;
  let para = [];
  function flush(kind = null) {
    if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; }
    if (list !== kind) {
      if (list) out.push('</' + list + '>');
      if (kind) out.push('<' + kind + '>');
      list = kind;
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = line.match(/^ {0,3}(`{3,}|~{3,})/))) {
      flush();
      const start = i + 1;
      const end = new RegExp('^ {0,3}' + m[1][0] + '{' + m[1].length + ',}\\s*$');
      while (++i < lines.length && !end.test(lines[i])) {}
      out.push('<pre><code>' + esc(lines.slice(start, i).join('\n')) + '</code></pre>');
      continue;
    }
    if (depth < 12 && /^ {0,3}>/.test(line)) {
      flush();
      const quote = [];
      while (i < lines.length) {
        const next = lines[i];
        if (/^ {0,3}>/.test(next)) quote.push(next.replace(/^ {0,3}> ?/, ''));
        else if (next.trim() && quote.at(-1)?.trim() && !startsBlock(next) && !startsBlock(quote.at(-1))) quote.push(next);
        else break;
        i++;
      }
      i--;
      out.push('<blockquote>' + md(quote.join('\n'), depth + 1) + '</blockquote>');
      continue;
    }
    if (line.includes('|') && lines[i + 1]?.includes('|')) {
      const head = cells(line), sep = cells(lines[i + 1]);
      if (head.length && head.length === sep.length && sep.every((s) => /^:?-+:?$/.test(s))) {
        flush();
        const align = sep.map((s) => s.endsWith(':') ? (s.startsWith(':') ? 'center' : 'right') : 'left');
        const row = (tag, values) => '<tr>' + align.map((a, j) =>
          '<' + tag + ' style="text-align:' + a + '">' + inline(values[j] || '') + '</' + tag + '>').join('') + '</tr>';
        out.push('<div class="table-scroll"><table><thead>' + row('th', head) + '</thead><tbody>');
        i++;
        while (lines[i + 1]?.includes('|') && !startsBlock(lines[i + 1])) out.push(row('td', cells(lines[++i])));
        out.push('</tbody></table></div>');
        continue;
      }
    }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flush();
      const tag = 'h' + Math.min(6, m[1].length + 2);
      out.push('<' + tag + '>' + inline(m[2]) + '</' + tag + '>');
    } else if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush(); out.push('<hr>');
    } else if ((m = line.match(/^\s*([-+*•]|\d+[.)])\s+(.*)$/))) {
      flush(/\d/.test(m[1]) ? 'ol' : 'ul');
      out.push('<li>' + inline(m[2]) + '</li>');
    } else if (!line.trim()) flush();
    else { if (list) flush(); para.push(inline(line)); }
  }
  flush();
  return out.join('');
}

/** Save a file to the user's downloads (performed by the host page). */
export const download = (name, data, type) => hostDownload(name, data, type).catch((e) => toast(`Download failed: ${e.message}`, 'error'));

export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, onchange: () => resolve(input.files[0] || null) });
    input.click();
  });
}

/** Downscale an image File/Blob to a data URL (max 1568px on the long edge, JPEG-ish quality). */
export async function fileToDataURL(file, max = 1568) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const hgt = Math.max(1, Math.round(bmp.height * scale));
  const c = document.createElement('canvas');
  c.width = w; c.height = hgt;
  c.getContext('2d').drawImage(bmp, 0, 0, w, hgt);
  bmp.close?.();
  return c.toDataURL('image/jpeg', 0.85);
}

let toastTimer;
export function toast(text, kind = '') {
  let el = document.getElementById('toast');
  if (!el) { el = h('div', { id: 'toast', role: 'status' }); document.body.append(el); }
  el.textContent = text;
  el.className = `show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, kind === 'error' ? 6000 : 2600);
}

/** 'smooth' unless the user asked for less motion. */
export const glide = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

/** Put a suggested message in the composer and show the chat (handled in app.js). */
export const ask = (text) => document.dispatchEvent(new CustomEvent('wally-ask', { detail: text }));

/** What a list view shows before it has anything in it. example: a message the user could send. */
export const empty = (name, title, text, example) => h('div', { class: 'empty' },
  h('span', { class: 'e-icon' }, icon(name)),
  h('b', null, title),
  h('p', { class: 'muted' }, text),
  example && h('button', { onclick: () => ask(example) }, icon('chat'), `Try “${example}”`));

/** Copy text. navigator.clipboard is blocked by permissions policy in the sandboxed app frame. */
function copyText(text) {
  const back = document.activeElement;
  const box = h('textarea', { class: 'sr', value: text, readOnly: true });
  document.body.append(box);
  box.select();
  const ok = document.execCommand('copy');
  box.remove();
  back?.focus({ preventScroll: true });
  return ok;
}

export function copyButton(label, getText) {
  const b = h('button', { class: 'copy', title: label, 'aria-label': label, onclick: () => {
    if (!copyText(getText())) { toast('Could not copy. Select the text instead.', 'error'); return; }
    b.replaceChildren(icon('check'));
    clearTimeout(b.timer);
    b.timer = setTimeout(() => b.replaceChildren(icon('copy')), 1600);
  } }, icon('copy'));
  return b;
}

export const fmtTime = (t) => {
  const d = new Date(t);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
};
export const fmtMs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
export const fmtNum = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));
export const fmtBytes = (n) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
