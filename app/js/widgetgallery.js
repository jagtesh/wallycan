// Widgets view: a gallery of everything saved with widget_show, rendered live like in the chat.
// A widget runs in the same sandboxed srcdoc frame the chat uses (keyboard bridge, pointer lock),
// so it behaves exactly as it does in a conversation. Widgets that expect data get window.DUMMY_DATA.
import { h, toast, fmtTime, empty } from './dom.js';
import { icon } from './icons.js';
import { listWidgets, getWidget, deleteWidget } from './widgets.js';

// Injected into every widget on the stage, before its own markup. A widget can ignore it.
const DATA_STUB = `<script>/* widgets gallery: sample data for widgets that expect some */
window.DUMMY_DATA = window.DUMMY_DATA || {
  users: [{ id: 1, name: 'Ada Lovelace', role: 'Engineer', active: true },
          { id: 2, name: 'Grace Hopper', role: 'Admiral', active: true },
          { id: 3, name: 'Alan Turing', role: 'Researcher', active: false }],
  series: [3, 7, 4, 9, 6, 11, 8, 13, 10, 15, 12, 17].map((v, i) => ({ day: 'Dec ' + (i + 1), v })),
  rows: [{ item: 'Espresso', qty: 12, price: 3.5 }, { item: 'Croissant', qty: 7, price: 2.8 }, { item: 'Bagel', qty: 19, price: 1.9 }],
};</script>`;

/** Put the stub just inside <head> or <body>, so the widget keeps its doctype and encoding. */
function inject(html, snippet) {
  for (const tag of ['head', 'body']) {
    const m = new RegExp(`<${tag}[^>]*>`, 'i').exec(html);
    if (m) {
      const at = m.index + m[0].length;
      return html.slice(0, at) + snippet + html.slice(at);
    }
  }
  return snippet + html;
}

export async function renderWidgets(view, { liveWidgets, withBridge, killWidgetFrame }) {
  const widgets = await listWidgets();
  let stage = null; // the frame currently on the stage; killed when we leave the view

  const leave = () => {
    if (!stage) return;
    const frame = stage;
    stage = null;
    liveWidgets.delete(frame);
    killWidgetFrame(frame);
  };

  function grid() {
    leave();
    view.scrollTop = 0;
    view.replaceChildren(h('div', { class: 'page' },
      widgets.length > 0 && h('p', { class: 'muted intro' },
        'Widgets saved from chats. Open one and it runs exactly as it does in a conversation.'),
      !widgets.length && empty('widget', 'No saved widgets yet', 'Widgets are small interactive tools built in a chat. Ask for one, then have it saved here.',
        'Build a unit converter for baking temperatures and save it as a widget'),
      h('div', { class: 'wg-grid' }, widgets.map((w) => h('div', { class: 'card clickable wg-card', onclick: () => open(w.name) },
        h('div', { class: 'card-head' }, h('span', { class: 'c-icon' }, icon('widget')), h('button', { class: 'copen' }, w.title || w.name)),
        w.description && h('div', { class: 'small muted clamp wg-card-desc' }, w.description),
        h('div', { class: 'wg-meta small muted' },
          h('span', { class: 'mono' }, w.name),
          h('span', { class: 'push' }, `${Math.max(1, Math.round(w.htmlChars / 1024))} KB · ${fmtTime(w.updatedAt)}`)))))));
  }

  async function open(name) {
    leave();
    const w = await getWidget(name);
    if (!w) { toast('That widget is no longer saved', 'error'); grid(); return; }
    const html = w.html || '';
    view.scrollTop = 0;

    const card = h('div', { class: 'widget wg-stage' });
    const frame = h('iframe', {
      class: 'widget-frame',
      sandbox: 'allow-scripts allow-pointer-lock',
      allow: 'autoplay; pointer-lock',
      style: `width:100%;height:${Math.max(240, Math.min(560, innerHeight - 260))}px;border:0;display:block`,
    });
    stage = frame;

    // Same growth protocol as the chat: the widget may report its height, clamped to the panel.
    const grow = (e) => {
      const d = e.data;
      if (!d || e.source !== frame.contentWindow || d.__wally !== 'widget-height') return;
      const height = Math.max(200, Math.min(innerHeight - 240, Number(d.h) || 0));
      if (height > 0) frame.style.height = `${height}px`;
    };
    frame.addEventListener('load', () => {
      liveWidgets.add(frame); // so panel key presses reach it, as with a chat widget
      addEventListener('message', grow);
      const stop = new MutationObserver(() => {
        if (frame.isConnected) return;
        liveWidgets.delete(frame);
        removeEventListener('message', grow);
        stop.disconnect();
      });
      stop.observe(document.body, { childList: true, subtree: true });
    });
    frame.srcdoc = withBridge(inject(html, DATA_STUB));

    card.append(
      h('div', { class: 'widget-bar' },
        icon('widget', 'widget-ico'),
        h('span', { class: 'widget-title' }, w.title || w.name),
        h('button', { class: 'link', title: 'Show the widget’s source', onclick: () => card.classList.toggle('open') }, 'Source'),
        h('button', { class: 'link', title: 'Open in its own tab', onclick: () => {
          chrome.tabs.create({ url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` });
        } }, 'Open ↗'),
        h('button', { class: 'link danger', title: 'Delete this widget', onclick: async () => {
          if (!confirm(`Delete the widget “${w.title || w.name}”?`)) return;
          await deleteWidget(w.name);
          toast('Widget deleted');
          renderWidgets(view, { liveWidgets, withBridge, killWidgetFrame });
        } }, 'Delete')),
      frame,
      h('pre', { class: 'widget-src' }, html));

    view.replaceChildren(h('div', { class: 'page' },
      h('div', { class: 'row wg-head' },
        h('button', { class: 'back', onclick: grid }, icon('back'), 'Widgets'),
        h('span', { class: 'mono small muted push' }, w.name)),
      h('h3', { class: 'wg-title' }, w.title || w.name),
      w.description && h('p', { class: 'muted small wg-desc' }, w.description),
      card,
      h('p', { class: 'muted small wg-foot' },
        `${html.length.toLocaleString()} characters · updated ${fmtTime(w.updatedAt)} · `,
        h('code', null, 'window.DUMMY_DATA'), ' is available if the widget expects data.')));
  }

  grid();
}
