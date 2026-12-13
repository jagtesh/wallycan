// Built-in agent tools. Each: { name, description, parameters, risk, run(args, ctx) }.
// risk: 'read' (observe), 'act' (drive pages), 'code' (arbitrary code / raw protocol),
// 'self' (changes this app's own code).
import { openBackground, manageTabs, targetTab, scriptAction, checkProtocol } from './worktabs.js';
import { webSearch } from './websearch.js';
import * as cdp from './cdp.js';
import { runInSandbox, activeTabId, rpc } from './host.js';
import * as fs from './store.js';
import {
  listSkills, getSkill, saveSkill, deleteSkill, bumpSkillRuns,
  listMemories, getMemory, saveMemory, deleteMemory, MEMORY_TYPES,
  searchConversations, conversationTranscript,
} from './state.js';
import { listWidgets, getWidget, saveWidget, deleteWidget } from './widgets.js';
import { inspectWidget } from './widgetprobe.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tabOf = async (args, ctx) => ctx?.run ? targetTab(ctx.run, args.tabId) : (args.tabId != null ? Number(args.tabId) : activeTabId());
const recheck = async (ctx, id) => ctx.run ? targetTab(ctx.run, id, true) : ctx.checkpoint?.();
const scriptOptions = (ctx, timeoutMs) => ({
  timeoutMs, signal: ctx.signal,
  onBrowser: ctx.run && ((kind, payload) => scriptAction(ctx.run, kind, payload)),
});
const obj = (properties, required = []) => ({ type: 'object', properties, required });
const TAB = { type: 'integer', description: 'Defaults to this run’s working tab. Pass a user tab ID only for requested existing-page work.' };

export async function waitForLoad(tabId, timeoutMs = 15000, signal) {
  const end = Date.now() + timeoutMs;
  await sleep(150);
  while (Date.now() < end) {
    signal?.throwIfAborted();
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return null;
    if (t.status === 'complete') return t;
    await sleep(150);
  }
  return chrome.tabs.get(tabId).catch(() => null);
}

const tabInfo = (t) => ({
  id: t.id, windowId: t.windowId, index: t.index, title: t.title, url: t.url,
  active: t.active || undefined, pinned: t.pinned || undefined,
  groupId: t.groupId >= 0 ? t.groupId : undefined, audible: t.audible || undefined,
});

// ---------- functions that run inside the page (must be self-contained) ----------
function pageSnapshot(max) {
  const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[role=slider],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])';
  const reg = window.__wcRefs || (window.__wcRefs = { n: 0, byRef: new Map(), byEl: new WeakMap() });
  const txt = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const found = [];
  const visit = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.matches(SEL)) found.push(el);
      if (el.shadowRoot) visit(el.shadowRoot);
    }
  };
  visit(document);
  const lines = [];
  let total = 0;
  for (const el of found) {
    if (el.type === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    total++;
    if (lines.length >= max) continue;
    let ref = reg.byEl.get(el);
    if (!ref) { ref = ++reg.n; reg.byEl.set(el, ref); reg.byRef.set(ref, new WeakRef(el)); }
    const tag = el.tagName.toLowerCase();
    const kind = el.getAttribute('role') || (tag === 'input' ? `input:${el.type}` : tag);
    const name = txt(el.getAttribute('aria-label')) || txt(el.labels?.[0]?.innerText) || txt(el.innerText)
      || txt(el.placeholder) || txt(el.title) || txt(el.querySelector?.('img[alt]')?.alt) || txt(el.name);
    let line = `[${ref}] ${kind} "${name}"`;
    if (tag === 'select') line += ` selected="${txt(el.selectedOptions?.[0]?.text)}"`;
    else if ('value' in el && el.type !== 'password' && typeof el.value === 'string' && el.value && tag !== 'button') line += ` value="${txt(el.value)}"`;
    if (el.type === 'checkbox' || el.type === 'radio') line += el.checked ? ' checked' : ' unchecked';
    const ac = el.getAttribute('aria-checked') || el.getAttribute('aria-selected') || el.getAttribute('aria-expanded');
    if (ac) line += ` state=${ac}`;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' disabled';
    if (tag === 'a') { const h = el.getAttribute('href') || ''; line += ` → ${h.length > 100 ? h.slice(0, 100) + '…' : h}`; }
    if (r.bottom < 0 || r.top > innerHeight) line += ' (offscreen)';
    lines.push(line);
  }
  const maxScroll = Math.max(0, document.documentElement.scrollHeight - innerHeight);
  return [
    `url: ${location.href}`,
    `title: ${document.title}`,
    `viewport: ${innerWidth}x${innerHeight}, scrollY ${Math.round(scrollY)} of ${maxScroll}`,
    `interactive elements (${lines.length}${total > lines.length ? ` of ${total}, list truncated` : ''}):`,
    ...lines,
  ].join('\n');
}

function pageRead(selector, max) {
  const el = selector ? document.querySelector(selector) : document.body;
  if (!el) throw new Error(`No element matches ${selector}`);
  const text = (el.innerText || el.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
  return { url: location.href, title: document.title, length: text.length, truncated: text.length > max, text: text.slice(0, max) };
}

function pageLocate(ref) {
  const el = window.__wcRefs?.byRef.get(ref)?.deref();
  if (!el || !el.isConnected) throw new Error(`Unknown or stale ref ${ref}. Take a new page_snapshot.`);
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const link = el.closest('a[href]');
  const newURL = link?.target === '_blank' && /^https?:/.test(link.href) ? link.href : null;
  return { newURL, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, tag: el.tagName.toLowerCase() };
}

function pageDomClick(ref) {
  const el = window.__wcRefs?.byRef.get(ref)?.deref();
  if (!el) throw new Error(`Unknown or stale ref ${ref}.`);
  el.click();
  return true;
}

function pageFocus(ref, text, clear) {
  const el = window.__wcRefs?.byRef.get(ref)?.deref();
  if (!el || !el.isConnected) throw new Error(`Unknown or stale ref ${ref}. Take a new page_snapshot.`);
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  if (el.tagName === 'SELECT') {
    const opts = [...el.options];
    const want = String(text).trim().toLowerCase();
    const o = opts.find((x) => x.value === text || x.text.trim().toLowerCase() === want)
      || opts.find((x) => x.text.toLowerCase().includes(want));
    if (!o) throw new Error(`No option matching "${text}". Options: ${opts.map((x) => x.text.trim()).join(' | ')}`);
    el.value = o.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return `selected "${o.text.trim()}"`;
  }
  el.focus();
  if (clear) {
    if (typeof el.select === 'function') el.select();
    else getSelection().selectAllChildren(el);
  }
  return null;
}

function webmcpList() {
  const out = new Map();
  const schema = (s) => { if (typeof s === 'string') { try { return JSON.parse(s); } catch { return undefined; } } return s; };
  for (const t of window.__wallycanWebMCP?.tools.values() || []) {
    out.set(t.name, { name: t.name, description: t.description || '', inputSchema: schema(t.inputSchema) });
  }
  const testing = navigator.modelContextTesting;
  if (testing?.listTools) {
    for (const t of testing.listTools() || []) {
      if (!out.has(t.name)) out.set(t.name, { name: t.name, description: t.description || '', inputSchema: schema(t.inputSchema) });
    }
  }
  return { url: location.href, nativeWebMCP: !!(window.__wallycanWebMCP?.native || testing), tools: [...out.values()] };
}

async function webmcpCall(name, args) {
  const t = window.__wallycanWebMCP?.tools.get(name);
  let r;
  if (t && typeof t.execute === 'function') {
    r = await t.execute(args || {}, { requestUserInteraction: async (cb) => cb() });
  } else if (navigator.modelContextTesting?.executeTool) {
    r = await navigator.modelContextTesting.executeTool(name, JSON.stringify(args || {}));
  } else {
    throw new Error(`This page exposes no WebMCP tool named ${name}`);
  }
  if (r && Array.isArray(r.content)) return r.content.map((c) => (c.type === 'text' ? c.text : JSON.stringify(c))).join('\n');
  return r === undefined ? 'done' : r;
}

// ---------- keyboard ----------
const KEYS = {
  Enter: [13, '\r'], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Space: [32, ' '],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40],
  Home: [36], End: [35], PageUp: [33], PageDown: [34],
};
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' };
const MODS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

async function pressKey(tabId, combo) {
  const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
  let key = parts.pop() || '';
  if (key === '' && combo.endsWith('+')) key = '+';
  let modifiers = 0;
  for (const p of parts) {
    const m = MODS[p.toLowerCase()];
    if (!m) throw new Error(`Unknown modifier ${p}`);
    modifiers |= m;
  }
  let ev;
  const named = Object.keys(KEYS).find((k) => k.toLowerCase() === key.toLowerCase());
  if (named) {
    const [vk, text] = KEYS[named];
    ev = { key: named === 'Space' ? ' ' : named, code: named, windowsVirtualKeyCode: vk, text };
  } else if (key.length === 1) {
    const up = key.toUpperCase();
    ev = {
      key, text: key, windowsVirtualKeyCode: up.charCodeAt(0),
      code: /[A-Z]/.test(up) ? `Key${up}` : /[0-9]/.test(up) ? `Digit${up}` : undefined,
    };
  } else if (/^F\d{1,2}$/i.test(key)) {
    ev = { key: key.toUpperCase(), code: key.toUpperCase(), windowsVirtualKeyCode: 111 + Number(key.slice(1)) };
  } else {
    throw new Error(`Unknown key ${key}`);
  }
  if (modifiers & ~8) delete ev.text; // shortcuts don't insert text
  // Synthetic key events don't trigger the browser's editing shortcuts; name the command explicitly
  // so Control+a / Meta+a etc. work the same on every OS.
  const edit = (modifiers === 2 || modifiers === 4) && EDIT_COMMANDS[key.toLowerCase()];
  if (edit) ev.commands = [edit];
  await cdp.send(tabId, 'Input.dispatchKeyEvent', { type: ev.text ? 'keyDown' : 'rawKeyDown', modifiers, ...ev });
  await cdp.send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key: ev.key, code: ev.code, windowsVirtualKeyCode: ev.windowsVirtualKeyCode });
}

async function shrinkImage(dataUrl, maxW = 1280) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const scale = Math.min(1, maxW / bmp.width);
  const c = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
  const url = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
  return { url, width: c.width, height: c.height };
}

function sandboxResult(r) {
  const logs = r.logs?.length ? `\n--- console ---\n${r.logs.join('\n')}` : '';
  if (!r.ok) throw new Error(`${r.error}${logs}`);
  const v = r.value === undefined ? 'undefined' : typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 1);
  return v + logs;
}

const SANDBOX_API = `Available in scope: \`chrome\` (async extension APIs, with tab access limited to this chat or explicit user approval, e.g. \`await chrome.tabs.query({})\`, \`await chrome.tabGroups.update(id, {title})\`, \`await chrome.bookmarks.search(q)\`; callbacks/event listeners are not supported; read a constant with a zero-arg call such as \`await chrome.runtime.id()\`), \`pageEval(tabId, code)\` (run an async function body inside a page, returns its JSON value; tabId null = working tab, or request the active tab), \`cdp(tabId, method, params)\`, \`activeTab()\`, \`xfetch(url, opts)\` → {ok,status,headers,text} (cross-origin fetch with the extension's host access), \`sleep(ms)\`, \`console.log\` (captured), \`args\`. Nothing else: this code runs in a separate sandbox, not inside your app, so your tools (browser_js, code_read, …) are not functions here, and your app's modules, DOM and stored files are out of reach. Use app_js for your own interface and fs_read for your stored files.`;

/** Where old_text nearly matches, for a useful "not found" error. */
function nearestLines(text, old) {
  const want = old.split('\n').map((l) => l.trim()).find((l) => l.length > 3);
  if (!want) return '';
  const lines = text.split('\n');
  let at = lines.findIndex((l) => l.trim() === want);
  if (at < 0) {
    // Otherwise the line sharing the longest prefix with it (at least half of it).
    let best = Math.max(6, Math.floor(want.length / 2)) - 1;
    lines.forEach((l, i) => {
      const t = l.trim();
      let n = 0;
      while (n < t.length && n < want.length && t[n] === want[n]) n++;
      if (n > best) { best = n; at = i; }
    });
  }
  if (at < 0) return ' Nothing similar to its first line exists in the file now; code_read it again.';
  const a = Math.max(0, at - 2);
  const b = Math.min(lines.length, at + old.split('\n').length + 2);
  return ` The file may have changed since you read it. The closest lines now are:\n${lines.slice(a, b).map((l, i) => `${a + i + 1}\t${l}`).join('\n')}`;
}

function applyEdit(text, { old_text, new_text }, label) {
  if (typeof old_text !== 'string' || typeof new_text !== 'string' || !old_text) throw new Error(`${label}: old_text and new_text are required`);
  const n = text.split(old_text).length - 1;
  if (n === 0) throw new Error(`${label}: old_text was not found.${nearestLines(text, old_text)}`);
  if (n > 1) throw new Error(`${label}: old_text occurs ${n} times; include more surrounding lines so it is unique`);
  return text.replace(old_text, () => new_text);
}

/** Data path under the storage root, for the read-only fs tools. */
function dataPath(path) {
  const p = String(path || '').replace(/^\/+|\/+$/g, '');
  if (p.split('/').includes('..')) throw new Error(`Bad path ${path}`);
  return p;
}

const SECRET_KEY = /^(apiKey|api_key|authorization|token|secret|password|extraHeaders|headers)$/i;
function redactSecrets(v) {
  if (Array.isArray(v)) return v.map(redactSecrets);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && x ? '[redacted]' : redactSecrets(x)]));
  return v;
}

function plainValue(v) {
  if (v === undefined) return 'undefined';
  if (v instanceof Element) return v.outerHTML.slice(0, 2000);
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}

function codePath(path) {
  const p = String(path || '').replace(/^\/+/, '').replace(/^app\//, '');
  if (!p || p.split('/').includes('..')) throw new Error(`Bad path ${path}`);
  return `app/${p}`;
}

// ---------- tool table ----------
export const TOOLS = [
  {
    name: 'tabs_list', risk: 'read',
    description: 'List open tabs in all windows (id, title, url, window, group, active).',
    parameters: obj({ query: { type: 'string', description: 'Optional case-insensitive filter on title/url.' } }),
    async run({ query }) {
      let tabs = (await chrome.tabs.query({})).map(tabInfo);
      if (query) { const q = query.toLowerCase(); tabs = tabs.filter((t) => `${t.title} ${t.url}`.toLowerCase().includes(q)); }
      return tabs;
    },
  },
  {
    name: 'web_search', risk: 'act',
    description: 'Search the web in a new background tab. Returns a short list of links and snippets plus tabId. Present as a list unless asked otherwise. Defaults to Google.',
    parameters: obj({ query: { type: 'string' }, engine: { type: 'string', enum: ['google', 'duckduckgo', 'brave'] } }, ['query']),
    run: (args, ctx) => webSearch(args, ctx, waitForLoad),
  },
  {
    name: 'agent_tabs', risk: 'act',
    description: 'List, select without focusing, or close tabs created by this chat. Use navigate with newTab to add one.',
    parameters: obj({ action: { type: 'string', enum: ['list', 'select', 'close'] }, tabId: TAB }, ['action']),
    run: manageTabs,
  },
  {
    name: 'navigate', risk: 'act',
    description: 'Go to a URL (defaults to a background tab in this chat’s group), or go back/forward/reload. Waits for the page to load.',
    parameters: obj({
      url: { type: 'string' },
      action: { type: 'string', enum: ['back', 'forward', 'reload'], description: 'Use instead of url.' },
      newTab: { type: 'boolean', description: 'Open url in a new tab.' },
      tabId: TAB,
    }),
    async run(args, ctx) {
      let tabId;
      if (args.url) {
        const url = /^[a-z][a-z0-9+.-]*:/i.test(args.url) ? args.url : `https://${args.url}`;
        if (args.newTab || (args.tabId == null && (!ctx.run?.working || ctx.run.tabId == null))) tabId = await openBackground(ctx.run, url);
        else { tabId = await tabOf(args, ctx); await chrome.tabs.update(tabId, { url }); }
      } else if (args.action) {
        tabId = await tabOf(args, ctx);
        const fn = { back: 'goBack', forward: 'goForward', reload: 'reload' }[args.action];
        if (!fn) throw new Error(`Unknown action ${args.action}`);
        await chrome.tabs[fn](tabId);
      } else throw new Error('Provide url or action');
      const t = await waitForLoad(tabId, 15000, ctx.signal);
      return t ? tabInfo(t) : 'Tab closed';
    },
  },
  {
    name: 'page_snapshot', risk: 'read',
    description: 'List the visible interactive elements of a page, each with a [ref] number usable with click and type_text. Includes open shadow DOM, not iframes. Refs stay valid until the page navigates or re-renders.',
    parameters: obj({ tabId: TAB, max: { type: 'integer', description: 'Max elements (default 300).' } }),
    async run(args, ctx) { return cdp.evalFn(await tabOf(args, ctx), pageSnapshot, args.max || 300); },
  },
  {
    name: 'read_page', risk: 'read',
    description: 'Get the visible text of a page (or of the first element matching a CSS selector).',
    parameters: obj({ tabId: TAB, selector: { type: 'string' }, maxChars: { type: 'integer', description: 'Default 15000.' } }),
    async run(args, ctx) { return cdp.evalFn(await tabOf(args, ctx), pageRead, args.selector || null, args.maxChars || 15000); },
  },
  {
    name: 'screenshot', risk: 'read',
    description: 'Capture the visible part of a tab as an image you can look at. Prefer page_snapshot/read_page when text is enough.',
    parameters: obj({ tabId: TAB }),
    async run(args, ctx) {
      const tabId = await tabOf(args, ctx);
      const shot = await Promise.race([
        cdp.send(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 70 }),
        sleep(10000).then(() => { throw new Error('Screenshot timed out (the tab may be in the background; use page_snapshot instead)'); }),
      ]);
      const img = await shrinkImage(`data:image/jpeg;base64,${shot.data}`);
      const seen = ctx.attachImage(img.url);
      return `Captured ${img.width}x${img.height} screenshot of tab ${tabId}. ${seen ? 'The image follows in the next message.' : 'Vision is disabled in settings, so you cannot see it; use page_snapshot or read_page.'}`;
    },
  },
  {
    name: 'click', risk: 'act',
    description: 'Click an element by its [ref] from page_snapshot, using real mouse events.',
    parameters: obj({ ref: { type: 'integer' }, tabId: TAB, double: { type: 'boolean' } }, ['ref']),
    async run(args, ctx) {
      const tabId = await tabOf(args, ctx);
      const p = await cdp.evalFn(tabId, pageLocate, args.ref);
      await recheck(ctx, tabId);
      if (ctx.run?.working && p.newURL) {
        const id = await openBackground(ctx.run, p.newURL);
        await waitForLoad(id, 15000, ctx.signal);
        return 'Opened link in background tab ' + id;
      }
      if (p.w < 1 || p.h < 1) {
        await cdp.evalFn(tabId, pageDomClick, args.ref);
      } else {
        const base = { x: p.x, y: p.y, button: 'left' };
        await cdp.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
        for (let n = 1; n <= (args.double ? 2 : 1); n++) {
          await recheck(ctx, tabId);
          await cdp.send(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed', clickCount: n });
          await cdp.send(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', clickCount: n });
        }
      }
      await sleep(350);
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (t?.status === 'loading') await waitForLoad(tabId, 8000, ctx.signal);
      const after = await chrome.tabs.get(tabId).catch(() => null);
      return `Clicked ${p.tag} [${args.ref}].${after ? ` Page: ${after.url}` : ''}`;
    },
  },
  {
    name: 'type_text', risk: 'act',
    description: 'Type into an element by [ref] (or the focused element when ref is omitted). For a <select>, picks the option matching text.',
    parameters: obj({
      text: { type: 'string' }, ref: { type: 'integer' }, tabId: TAB,
      clear: { type: 'boolean', description: 'Replace the existing value.' },
      submit: { type: 'boolean', description: 'Press Enter afterwards.' },
    }, ['text']),
    async run(args, ctx) {
      const tabId = await tabOf(args, ctx);
      if (args.ref != null) {
        const done = await cdp.evalFn(tabId, pageFocus, args.ref, args.text, !!args.clear);
        if (done) return done;
      }
      await recheck(ctx, tabId);
      if (args.text) await cdp.send(tabId, 'Input.insertText', { text: args.text });
      else if (args.clear) await pressKey(tabId, 'Delete');
      if (args.submit) { await recheck(ctx, tabId); await pressKey(tabId, 'Enter'); await sleep(350); }
      return `Typed ${args.text.length} chars${args.submit ? ' and pressed Enter' : ''}.`;
    },
  },
  {
    name: 'press_key', risk: 'act',
    description: 'Press a key or shortcut in a tab, e.g. "Enter", "Escape", "ArrowDown", "PageDown", "Control+a", "Meta+k".',
    parameters: obj({ key: { type: 'string' }, tabId: TAB }, ['key']),
    async run(args, ctx) { await pressKey(await tabOf(args, ctx), args.key); return `Pressed ${args.key}.`; },
  },
  {
    name: 'page_js', risk: 'code',
    description: 'Run JavaScript inside a web page (main world, page CSP bypassed). `code` is the body of an async function: use `return` to give back a JSON-serializable value. Good for extraction, scrolling, custom DOM work and calling in-page APIs.',
    parameters: obj({ code: { type: 'string' }, tabId: TAB }, ['code']),
    async run(args, ctx) {
      const v = await cdp.evaluate(await tabOf(args, ctx), `(async () => {\n${args.code}\n})()`);
      return v === undefined ? 'undefined' : v;
    },
  },
  {
    name: 'browser_js', risk: 'code',
    description: `Run JavaScript in the extension context to control the browser itself: tabs, windows, tab groups, bookmarks, history, downloads. Use pageEval for page scripts. Tab changes may require approval. \`code\` is the body of an async function; \`return\` a JSON-serializable value. ${SANDBOX_API}`,
    parameters: obj({ code: { type: 'string' }, timeoutMs: { type: 'integer', description: 'Default 60000.' } }, ['code']),
    async run(args, ctx) {
      return sandboxResult(await runInSandbox(args.code, {}, scriptOptions(ctx, args.timeoutMs || 60000)));
    },
  },
  {
    name: 'cdp', risk: 'code',
    description: 'Send a raw Chrome DevTools Protocol command to a tab (e.g. Page.printToPDF, Network.getCookies, Emulation.setDeviceMetricsOverride, Input.dispatchMouseEvent, Accessibility.getFullAXTree).',
    parameters: obj({ method: { type: 'string' }, params: { type: 'object' }, tabId: TAB }, ['method']),
    async run(args, ctx) { checkProtocol(args.method); return cdp.send(await tabOf(args, ctx), args.method, args.params || {}); },
  },
  {
    name: 'webmcp_list_tools', risk: 'read',
    description: 'List the WebMCP tools the current page itself exposes to agents (navigator.modelContext). Prefer these over clicking when a page offers them.',
    parameters: obj({ tabId: TAB }),
    async run(args, ctx) { return cdp.evalFn(await tabOf(args, ctx), webmcpList); },
  },
  {
    name: 'webmcp_call_tool', risk: 'act',
    description: 'Call a WebMCP tool exposed by the page (see webmcp_list_tools).',
    parameters: obj({ name: { type: 'string' }, arguments: { type: 'object' }, tabId: TAB }, ['name']),
    async run(args, ctx) { return cdp.evalFn(await tabOf(args, ctx), webmcpCall, args.name, args.arguments || {}); },
  },
  {
    name: 'skill_list', risk: 'read',
    description: 'List saved skills (name, description, whether they have runnable code).',
    parameters: obj({}),
    async run() {
      return (await listSkills()).map((s) => ({ name: s.name, description: s.description, hasCode: !!s.code, runs: s.runs || 0 }));
    },
  },
  {
    name: 'skill_read', risk: 'read',
    description: 'Read a saved skill in full: its instructions and code.',
    parameters: obj({ name: { type: 'string' } }, ['name']),
    async run({ name }) {
      const s = await getSkill(name);
      if (!s) throw new Error(`No skill named ${name}`);
      return s;
    },
  },
  {
    name: 'skill_save', risk: 'act',
    description: `Create or overwrite a skill: a reusable procedure stored locally in the browser. Save one after you work out a repeatable multi-step task (and fix it when it turns out wrong). \`instructions\`: concise markdown on when and how to do the task, pitfalls, site-specific selectors. \`code\` (optional): a tested async function body that skill_run executes in the same scope as browser_js, parameterized through \`args\`. ${SANDBOX_API}`,
    parameters: obj({
      name: { type: 'string', description: 'kebab-case identifier' },
      description: { type: 'string', description: 'One line: what it does and when to use it.' },
      instructions: { type: 'string' },
      code: { type: 'string' },
    }, ['name', 'description']),
    async run(args) {
      const s = await saveSkill(args);
      return `Saved skill "${s.name}"${s.code ? ' with runnable code' : ''}.`;
    },
  },
  {
    name: 'skill_run', risk: 'code',
    description: "Run a saved skill's code with the given args object. Read the skill first if you don't know its args.",
    parameters: obj({ name: { type: 'string' }, args: { type: 'object' }, timeoutMs: { type: 'integer' } }, ['name']),
    async run(a, ctx) {
      const s = await getSkill(a.name);
      if (!s) throw new Error(`No skill named ${a.name}`);
      if (!s.code) throw new Error(`Skill ${s.name} has no code; follow its instructions instead:\n${s.instructions}`);
      const r = await runInSandbox(s.code, a.args || {}, scriptOptions(ctx, a.timeoutMs || 120000));
      await bumpSkillRuns(s.name);
      return sandboxResult(r);
    },
  },
  {
    name: 'skill_delete', risk: 'act',
    description: 'Delete a saved skill.',
    parameters: obj({ name: { type: 'string' } }, ['name']),
    async run({ name }) { await deleteSkill(name); return `Deleted skill ${name}.`; },
  },
  {
    name: 'memory_list', risk: 'read', group: 'memory',
    description: 'List everything in your long-term memory (name, type, description, last updated).',
    parameters: obj({}),
    async run() { return (await listMemories()).map(({ content, ...m }) => ({ ...m, chars: content.length })); },
  },
  {
    name: 'memory_read', risk: 'read', group: 'memory',
    description: 'Read one memory in full.',
    parameters: obj({ name: { type: 'string' } }, ['name']),
    async run({ name }) {
      const m = await getMemory(name);
      if (!m) throw new Error(`No memory named ${name}`);
      return m;
    },
  },
  {
    name: 'memory_write', risk: 'act', group: 'memory',
    description: 'Create or replace one memory: a durable fact that should change how you act in future conversations (who the user is, how they want things done, ongoing projects, where things live). One topic per memory. Writing to an existing name replaces it, so to amend one, read it first and write back the merged text. The user can see and edit everything here. Read the using-memory skill for what is and is not worth saving.',
    parameters: obj({
      name: { type: 'string', description: 'kebab-case topic, e.g. tab-grouping-preferences' },
      type: { type: 'string', enum: MEMORY_TYPES, description: 'user: who they are, standing preferences. feedback: corrections and confirmed ways of working (include why). project: ongoing work or goals (use absolute dates). reference: where things live (URLs, accounts, sites).' },
      description: { type: 'string', description: 'One line used to decide relevance later.' },
      content: { type: 'string', description: 'The fact itself, in a few plain sentences or bullets.' },
    }, ['name', 'type', 'description', 'content']),
    async run(args) {
      const existed = !!await getMemory(args.name);
      const m = await saveMemory(args);
      return `${existed ? 'Updated' : 'Saved'} memory "${m.name}".`;
    },
  },
  {
    name: 'memory_delete', risk: 'act', group: 'memory',
    description: 'Delete a memory that is wrong, outdated, or that the user asked you to forget.',
    parameters: obj({ name: { type: 'string' } }, ['name']),
    async run({ name }) {
      if (!await getMemory(name)) throw new Error(`No memory named ${name}`);
      await deleteMemory(name);
      return `Deleted memory ${name}.`;
    },
  },
  {
    name: 'widget_show', risk: 'act', group: 'display',
    description: 'Show a custom interactive widget in the chat: a self-contained HTML/CSS/JS block the user can play with, right inside the conversation (games, visualisations, tools). Pass the FULL document (or fragment) as one HTML string; it runs in a sandboxed iframe with scripts allowed and no extension APIs. Keep resources inline and do not make network requests. Keep it to ~150KB. Input works as on a normal page: mouse/touch events arrive natively, and keyboard events reach the widget even when it has no focus (the panel forwards ordinary keys when focus is outside its controls), so just addEventListener("keydown") — no postMessage code. Chrome freezes the frame while it is scrolled fully out of view, so drive animation with requestAnimationFrame, treat a long frame gap as a pause, and never start a game moving before the first input. Pass `save` with a kebab-case name to also save it for reuse (then widget_list/get/update/delete manage it).',
    parameters: obj({
      title: { type: 'string', description: 'Short name shown on the widget card, e.g. "Snake".' },
      html: { type: 'string', description: 'Complete HTML document with inline <style> and <script>. No external resources.' },
      save: { type: 'object', description: 'Also save the widget for reuse: { name (kebab-case, required), description (one line) }.', properties: { name: { type: 'string' }, description: { type: 'string' } } },
    }, ['title', 'html']),
    async run({ title, html, save }) {
      html = String(html);
      if (html.length > 160000) throw new Error(`Widget HTML is ${html.length} chars; keep it under ~160000.`);
      let saved = null;
      if (save?.name) { await saveWidget({ name: save.name, description: save.description, title, html }); saved = save.name; }
      return { _widget: true, title: String(title || 'Widget').slice(0, 80), html, _saved: saved };
    },
  },
  {
    name: 'widget_list', risk: 'read', group: 'widgets',
    description: 'List saved widgets (name, title, one-line description, size, last updated). Saved widgets live in OPFS under widgets/, one JSON file each.',
    parameters: obj({}),
    async run() { return (await listWidgets()).map(({ name, title, description, htmlChars, updatedAt }) => ({ name, title, description, htmlChars, updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null })); },
  },
  {
    name: 'widget_get', risk: 'read', group: 'widgets',
    description: 'Read one saved widget in full (the record: name, title, description, html, updatedAt). Use with widget_update to modify, or widget_show to re-display it.',
    parameters: obj({ name: { type: 'string', description: 'Kebab-case widget name (from widget_list).' } }, ['name']),
    async run({ name }) { return await getWidget(name) || `No widget named ${name}.`; },
  },
  {
    name: 'widget_update', risk: 'act', group: 'widgets',
    description: 'Create or replace a saved widget without displaying it (e.g. to fix a saved one, or save a variant). Pass only the fields to keep/change — omitted fields are kept from the existing widget; `html` replaces it wholesale.',
    parameters: obj({
      name: { type: 'string', description: 'Kebab-case widget name.' },
      title: { type: 'string' },
      description: { type: 'string' },
      html: { type: 'string', description: 'The full new HTML. No external resources.' },
    }, ['name']),
    async run({ name, title, description, html }) {
      const old = await getWidget(name);
      if (html != null) html = String(html);
      if (html && html.length > 160000) throw new Error(`Widget HTML is ${html.length} chars; keep it under ~160000.`);
      if (!old && html == null) throw new Error(`No widget named ${name}, and no html given.`);
      const rec = await saveWidget({ name, title: title ?? old?.title, description: description ?? old?.description, html: html ?? old?.html });
      return `Saved widget "${rec.name}" (${rec.html.length} chars).`;
    },
  },
  {
    name: 'widget_inspect', risk: 'read', group: 'widgets',
    description: 'Test-run a widget out of the user\'s sight and see what it actually does, before or after showing it: its console output and uncaught errors, the page text, a picture of its largest <canvas> (you can look at it), and optionally the result of `code` run inside the widget (body of an async function with the widget\'s own globals, e.g. to compile a shader, read game state or call its functions). Give a saved widget `name` or the `html` itself. Use this instead of building test harnesses in browser_js. Only canvases can be pictured; for plain DOM widgets rely on text, logs and `code`.',
    parameters: obj({
      name: { type: 'string', description: 'A saved widget (from widget_list).' },
      html: { type: 'string', description: 'Or the widget HTML to test.' },
      code: { type: 'string', description: 'Optional code to run inside the widget after it has started; return a JSON-serializable value.' },
      waitMs: { type: 'integer', description: 'How long to let the widget run before looking. Default 1500, max 10000.' },
      picture: { type: 'boolean', description: 'Attach the canvas picture. Default true.' },
    }),
    async run({ name, html, code, waitMs, picture }, ctx) {
      if (!html) {
        if (!name) throw new Error('Give a widget name or html.');
        html = (await getWidget(name))?.html;
        if (!html) throw new Error(`No widget named ${name}.`);
      }
      const r = await inspectWidget({ html, code, waitMs: waitMs ?? 1500 });
      const look = r.look || {};
      const image = look.image;
      delete look.image;
      let pictureNote = look.canvases?.length ? 'not requested' : 'no canvas in this widget';
      if (image && picture !== false) {
        const img = await shrinkImage(image, 800);
        pictureNote = ctx.attachImage?.(img.url) ? `canvas ${look.canvases[0]} follows in the next message` : 'vision is disabled in settings, so it cannot be shown';
      }
      return {
        errors: r.logs.filter((l) => l.level === 'uncaught' || l.level === 'error').map((l) => l.text),
        console: r.logs.filter((l) => l.level !== 'uncaught' && l.level !== 'error').slice(-40).map((l) => `${l.level}: ${l.text}`),
        ...(code ? (r.resultError ? { codeError: r.resultError } : { codeResult: r.result }) : {}),
        page: look, picture: pictureNote,
      };
    },
  },
  {
    name: 'widget_delete', risk: 'act', group: 'widgets',
    description: 'Delete a saved widget (only affects the saved copy under widgets/, not any already shown in conversations).',
    parameters: obj({ name: { type: 'string' } }, ['name']),
    async run({ name }) {
      if (!await getWidget(name)) throw new Error(`No widget named ${name}.`);
      await deleteWidget(name);
      return `Deleted widget ${name}.`;
    },
  },
  {
    name: 'conversations_search', risk: 'read',
    description: 'List or search your past conversations with this user, newest first. With no arguments it lists the most recent. `query` matches words in the title and in what was said; `after`/`before` filter by date. Returns ids, titles, dates and matching snippets; use conversation_read for the full text.',
    parameters: obj({
      query: { type: 'string', description: 'Words that must all appear (case-insensitive).' },
      after: { type: 'string', description: 'Only conversations active on or after this date (YYYY-MM-DD).' },
      before: { type: 'string', description: 'Only conversations active on or before this date (YYYY-MM-DD).' },
      limit: { type: 'integer', description: 'Default 10.' },
    }),
    async run(args, ctx) { return searchConversations({ ...args, limit: args.limit || 10, excludeId: ctx.convId }); },
  },
  {
    name: 'conversation_read', risk: 'read',
    description: 'Read a past conversation by id (from conversations_search): what the user and you said, and which tools ran.',
    parameters: obj({ id: { type: 'string' }, maxChars: { type: 'integer', description: 'Default 12000.' } }, ['id']),
    async run({ id, maxChars }) { return conversationTranscript(id, maxChars || 12000); },
  },
  // ---- self-modification: the app's own code lives in OPFS under app/ ----
  {
    name: 'code_list', risk: 'read', group: 'self',
    description: "List the files of your own app code (paths relative to app/), with sizes, plus uncommitted changes. Read the modifying-yourself skill before changing anything.",
    parameters: obj({}),
    async run() {
      const files = (await fs.walk('app')).map((f) => `${f.path.slice(4)} (${f.data.length} bytes)`);
      const st = await rpc('vcs', { op: 'status' });
      return { files, uncommitted: st.changes, head: st.head?.slice(0, 8), lastWorking: st.good?.slice(0, 8), factory: st.upstream?.slice(0, 8) };
    },
  },
  {
    name: 'code_read', risk: 'read', group: 'self',
    description: 'Read one of your own code files with line numbers. Optional 1-based line range (default: first 400 lines).',
    parameters: obj({ path: { type: 'string', description: 'e.g. js/app.js or css/user.css' }, from: { type: 'integer' }, to: { type: 'integer' } }, ['path']),
    async run({ path, from, to }) {
      const t = await fs.readText(codePath(path));
      if (t == null) throw new Error(`No file ${path}`);
      const lines = t.split('\n');
      const a = Math.max(1, from || 1);
      const b = Math.min(lines.length, to || a + 399);
      return `${path} — lines ${a}-${b} of ${lines.length}\n${lines.slice(a - 1, b).map((l, i) => `${a + i}\t${l}`).join('\n')}`;
    },
  },
  {
    name: 'code_edit', risk: 'self', group: 'self',
    description: 'Change one of your own code files by replacing exact pieces of text. Either one replacement (old_text, new_text) or several at once in `edits`, applied in order; if any one fails, nothing is written. Each old_text must occur exactly once at the moment it is applied (include surrounding lines to make it unique). Changes take effect only after app_reload.',
    parameters: obj({
      path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' },
      edits: { type: 'array', description: 'Several replacements in one call, instead of old_text/new_text.', items: obj({ old_text: { type: 'string' }, new_text: { type: 'string' } }, ['old_text', 'new_text']) },
    }, ['path']),
    async run({ path, old_text, new_text, edits }) {
      let t = await fs.readText(codePath(path));
      if (t == null) throw new Error(`No file ${path}`);
      const list = Array.isArray(edits) && edits.length ? edits : [{ old_text, new_text }];
      list.forEach((e, i) => { t = applyEdit(t, e || {}, list.length > 1 ? `${path}, edit ${i + 1} of ${list.length} (nothing was written)` : path); });
      await fs.writeText(codePath(path), t);
      return `Edited ${path}${list.length > 1 ? ` (${list.length} replacements)` : ''}. Not live until app_reload.`;
    },
  },
  {
    name: 'code_write', risk: 'self', group: 'self',
    description: 'Create or completely replace one of your own code files. Prefer code_edit for changes to existing files. Not live until app_reload.',
    parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']),
    async run({ path, content }) {
      await fs.writeText(codePath(path), content);
      return `Wrote ${path} (${content.length} chars). Not live until app_reload.`;
    },
  },
  {
    name: 'code_delete', risk: 'self', group: 'self',
    description: 'Delete one of your own code files.',
    parameters: obj({ path: { type: 'string' } }, ['path']),
    async run({ path }) { await fs.remove(codePath(path)); return `Deleted ${path}.`; },
  },
  {
    name: 'code_diff', risk: 'read', group: 'self',
    description: 'Show a unified diff between two versions of your code. Version names: worktree (the files now), HEAD (last saved version), good (last version that started), factory (as shipped), or a commit id from code_history. Default: HEAD → worktree, i.e. your uncommitted changes.',
    parameters: obj({ from: { type: 'string' }, to: { type: 'string' }, path: { type: 'string', description: 'Limit to one file.' } }),
    async run({ from, to, path }) { return rpc('vcs', { op: 'diff', args: [from || 'HEAD', to || 'worktree', path] }); },
  },
  {
    name: 'code_history', risk: 'read', group: 'self',
    description: 'List saved versions of your code, newest first (id, message, author, time, and which is HEAD / good / upstream).',
    parameters: obj({ limit: { type: 'integer' }, from: { type: 'string', description: 'HEAD (default) or upstream.' } }),
    async run({ limit, from }) { return rpc('vcs', { op: 'log', args: [limit || 20, from || 'HEAD'] }); },
  },
  {
    name: 'code_restore', risk: 'self', group: 'self',
    description: 'Replace your code files with a saved version (good, factory, HEAD to discard uncommitted edits, or a commit id). History is kept: this adds a new version. Follow with app_reload.',
    parameters: obj({ version: { type: 'string' } }, ['version']),
    async run({ version }) {
      const r = await rpc('vcs', { op: 'restore', args: [version, 'agent'] });
      return `Files now match ${r.restored.slice(0, 8)}. Call app_reload to run them.`;
    },
  },
  {
    name: 'app_js', risk: 'code', group: 'self',
    description: 'Run JavaScript inside your own running app (the side panel interface you live in), to test or inspect yourself: read your DOM (`document`), click your own buttons (`document.querySelector(...).click()`), call your own modules (`const st = await __import(\'js/state.js\')`), or call the host (`await HOST.rpc(kind, payload)`). `code` is the body of an async function; `return` a JSON-serializable value. Use this instead of opening the panel in a tab or clicking by screenshot coordinates. It runs with the live app state: do not trigger anything destructive (delete, reset, import) as a test.',
    parameters: obj({ code: { type: 'string' }, timeoutMs: { type: 'integer', description: 'Default 30000.' } }, ['code']),
    async run({ code, timeoutMs }) {
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      const fn = new AsyncFunction('sleep', code);
      const value = await Promise.race([
        fn(sleep),
        sleep(timeoutMs || 30000).then(() => { throw new Error(`Timed out after ${timeoutMs || 30000} ms`); }),
      ]);
      return plainValue(value);
    },
  },
  {
    name: 'app_logs', risk: 'read', group: 'self',
    description: 'Read your own app\'s console output and uncaught errors (newest last). Check this after app_reload and whenever something in your interface silently does nothing. The buffer starts empty after each reload.',
    parameters: obj({ limit: { type: 'integer', description: 'Most recent entries to return. Default 60.' }, level: { type: 'string', description: 'Only this level: log, info, warn, error, debug or uncaught.' }, contains: { type: 'string', description: 'Only entries containing this text.' } }),
    async run({ limit, level, contains }) {
      if (!globalThis.HOST?.logs) return 'Not available: the extension needs to be reloaded in chrome://extensions to pick up the newer host.';
      let rows = globalThis.HOST.logs();
      if (level) rows = rows.filter((r) => r.level === level);
      if (contains) rows = rows.filter((r) => r.text.includes(contains));
      rows = rows.slice(-(limit || 60));
      return rows.length ? rows.map((r) => `${new Date(r.t).toISOString().slice(11, 23)} ${r.level}: ${r.text}`).join('\n') : '(no matching log entries)';
    },
  },
  {
    name: 'fs_list', risk: 'read', group: 'self',
    description: 'List your stored files (the private file system that holds settings.json, session.json, conversations/, index/, skills/, memory/, widgets/, cache/, app/ and vcs/). Give a directory, or nothing for the top level.',
    parameters: obj({ path: { type: 'string', description: 'Directory, e.g. conversations. Default: top level.' } }),
    async run({ path }) {
      const dir = dataPath(path);
      const rows = await fs.list(dir);
      if (!rows.length) return `(nothing at ${dir || 'the top level'})`;
      return rows.sort((a, b) => a.name.localeCompare(b.name)).map((r) => (r.kind === 'directory' ? `${r.name}/` : r.name)).join('\n');
    },
  },
  {
    name: 'fs_read', risk: 'read', group: 'self',
    description: 'Read one of your stored files as text (see fs_list), e.g. a debug file you wrote, a saved widget or session.json. Read-only; API keys are redacted. For your code prefer code_read, for conversations conversation_read.',
    parameters: obj({ path: { type: 'string' }, offset: { type: 'integer', description: 'Character offset to start at. Default 0.' }, max: { type: 'integer', description: 'Maximum characters. Default 8000.' } }, ['path']),
    async run({ path, offset, max }) {
      const p = dataPath(path);
      let t = await fs.readText(p);
      if (t == null) throw new Error(`No file ${p}. Use fs_list to see what exists.`);
      if (p.endsWith('.json')) { try { t = JSON.stringify(redactSecrets(JSON.parse(t)), null, 1); } catch {} }
      const a = Math.max(0, offset || 0);
      const n = Math.min(max || 8000, 40000);
      return `${p}: characters ${a}-${Math.min(t.length, a + n)} of ${t.length}\n${t.slice(a, a + n)}`;
    },
  },
  {
    name: 'host_read', risk: 'read', group: 'self',
    description: 'Read the fixed part of yourself that you cannot change: the extension host (loader, storage, versions, recovery, the bridge that answers HOST.rpc, the browser_js sandbox). Call with no path for the file list and the rpc kinds the host answers; with a path (e.g. host/bridge.js) for the source with line numbers. If the host has a bug, work around it in your app code and tell the user: only they can change host files.',
    parameters: obj({ path: { type: 'string' }, from: { type: 'integer' }, to: { type: 'integer' } }),
    async run({ path, from, to }) {
      const r = await rpc('hostSource', { path: path || '' });
      if (!path) return r;
      const lines = String(r).split('\n');
      const a = Math.max(1, from || 1);
      const b = Math.min(lines.length, to || a + 399);
      return `${path} — lines ${a}-${b} of ${lines.length} (read-only)\n${lines.slice(a - 1, b).map((l, i) => `${a + i}\t${l}`).join('\n')}`;
    },
  },
  {
    name: 'app_reload', risk: 'self', group: 'self',
    description: 'Start your edited code. The new code is started in the background first: if it fails to start you get the error back here and keep running the old code, so you can fix it and try again. If it starts, the edit is saved as a version with your message, the app switches to it, and this conversation continues in the new code.',
    parameters: obj({ message: { type: 'string', description: 'One line describing the change, like a commit message.' } }, ['message']),
    async run({ message }, ctx) {
      await ctx.beforeReload();
      const r = await rpc('reload', { message }); // only returns if the new code failed to start
      await ctx.reloadFailed();
      throw new Error(`The new code did not start, so nothing was switched and you are still running the previous code. Fix it and call app_reload again, or code_restore HEAD to drop the edits.\n${r.error}`);
    },
  },
];

/** Default permission per risk class; overridable per tool in settings. */
export const DEFAULT_MODE = { read: 'auto', act: 'auto', code: 'ask', mcp: 'ask', self: 'ask' };

export function toolMode(settings, tool) {
  return settings.tools[tool.name] || (tool.risk === 'mcp' && settings.tools['mcp:*']) || DEFAULT_MODE[tool.risk] || 'ask';
}

export const toSpec = (t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } });
