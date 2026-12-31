// Connecting an AI: sign in with ChatGPT, sign in with OpenRouter, or an API key / local server.
// Used by the welcome screen and by Settings → Connections.
import { h, toast } from './dom.js';
import { icon } from './icons.js';
import { rpc } from './host.js';
import { S, saveSettings, uid, providerById, isConnected, isReady, rememberModel } from './state.js';
import { fetchModels } from './providers.js';
import { openModelPicker } from './modelpicker.js';

export const USAGE_URL = 'https://chatgpt.com/settings/usage';
export const link = (href, text) => h('a', { href, target: '_blank', rel: 'noreferrer noopener' }, text);

/** Services that take an API key in the OpenAI format, so nobody has to look up an address. */
const SERVICES = [
  { id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/v1', keys: 'https://platform.openai.com/api-keys' },
  { id: 'claude', name: 'Claude', url: 'https://api.anthropic.com/v1', keys: 'https://platform.claude.com/settings/keys' },
  { id: 'gemini', name: 'Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', keys: 'https://aistudio.google.com/apikey' },
  { id: 'grok', name: 'Grok', url: 'https://api.x.ai/v1', keys: 'https://console.x.ai' },
  { id: 'ollama', name: 'Ollama', label: 'Ollama on this computer', url: 'http://localhost:11434/v1' },
  { id: 'lmstudio', name: 'LM Studio', label: 'LM Studio on this computer', url: 'http://localhost:1234/v1' },
  { id: 'other', name: 'Custom server', label: 'Another OpenAI-compatible server', url: '' },
];

const CHATGPT_MARK = 'M11.8102 19.1625C11.2327 19.1625 10.6841 19.0528 10.1643 18.8334C9.64459 18.6139 9.18259 18.3078 8.77834 17.9151C8.33944 18.0653 7.88322 18.1404 7.40967 18.1404C6.63582 18.1404 5.91972 17.9498 5.26137 17.5686C4.60302 17.1875 4.07172 16.6677 3.66747 16.0094C3.27477 15.351 3.07842 14.6176 3.07842 13.8091C3.07842 13.4742 3.12462 13.1103 3.21702 12.7176C2.75502 12.2903 2.39697 11.7994 2.14287 11.245C1.88877 10.679 1.76172 10.09 1.76172 9.47785C1.76172 8.85415 1.89454 8.25355 2.16019 7.67605C2.42584 7.09855 2.79544 6.6019 3.26899 6.1861C3.75409 5.75875 4.31427 5.46422 4.94952 5.30252C5.07657 4.64417 5.34222 4.05512 5.74647 3.53537C6.16227 3.00407 6.67047 2.58827 7.27107 2.28797C7.87167 1.98767 8.51269 1.83752 9.19414 1.83752C9.77164 1.83752 10.3203 1.94725 10.84 2.1667C11.3598 2.38615 11.8218 2.69222 12.226 3.08492C12.6649 2.93477 13.1211 2.8597 13.5947 2.8597C14.3685 2.8597 15.0846 3.05027 15.743 3.43142C16.4013 3.81257 16.9269 4.33232 17.3196 4.99067C17.7238 5.64902 17.9259 6.38245 17.9259 7.19095C17.9259 7.5259 17.8797 7.88973 17.7873 8.28242C18.2493 8.70977 18.6074 9.20643 18.8615 9.77238C19.1156 10.3268 19.2426 10.91 19.2426 11.5222C19.2426 12.1459 19.1098 12.7465 18.8442 13.324C18.5785 13.9015 18.2031 14.4039 17.718 14.8313C17.2445 15.2471 16.6901 15.5358 16.0548 15.6975C15.9278 16.3559 15.6564 16.9449 15.2406 17.4647C14.8363 17.996 14.3339 18.4118 13.7333 18.7121C13.1327 19.0124 12.4917 19.1625 11.8102 19.1625ZM7.53094 16.9969C8.10844 16.9969 8.61087 16.8756 9.03822 16.6331L12.2953 14.762C12.4108 14.6811 12.4686 14.5714 12.4686 14.4328V12.9429L8.27592 15.351C8.02182 15.5012 7.76772 15.5012 7.51362 15.351L4.23919 13.4626C4.23919 13.4973 4.23342 13.5377 4.22187 13.5839C4.22187 13.6301 4.22187 13.6994 4.22187 13.7918C4.22187 14.3808 4.36047 14.9237 4.63767 15.4203C4.92642 15.9054 5.32489 16.2866 5.83309 16.5638C6.34129 16.8525 6.90724 16.9969 7.53094 16.9969ZM7.70419 14.1729C7.77349 14.2076 7.83702 14.2249 7.89477 14.2249C7.95252 14.2249 8.01027 14.2076 8.06802 14.1729L9.36739 13.4279L5.19207 11.0024C4.93797 10.8523 4.81092 10.6271 4.81092 10.3268V6.56725C4.23342 6.82135 3.77142 7.21405 3.42492 7.74535C3.07842 8.2651 2.90517 8.8426 2.90517 9.47785C2.90517 10.0438 3.04954 10.5866 3.33829 11.1064C3.62704 11.6261 4.00242 12.0189 4.46442 12.2845L7.70419 14.1729ZM11.8102 18.0191C12.4224 18.0191 12.9768 17.8805 13.4734 17.6033C13.9701 17.3261 14.3628 16.9449 14.6515 16.4598C14.9403 15.9747 15.0846 15.4319 15.0846 14.8313V11.0891C15.0846 10.9505 15.0269 10.8465 14.9114 10.7772L13.5947 10.0149V14.8486C13.5947 15.1489 13.4676 15.3741 13.2135 15.5243L9.93912 17.4127C10.5051 17.817 11.1288 18.0191 11.8102 18.0191ZM12.4686 11.6781V9.32192L10.5108 8.21312L8.53579 9.32192V11.6781L10.5108 12.7869L12.4686 11.6781ZM7.40967 6.15145C7.40967 5.85115 7.53672 5.62592 7.79082 5.47577L11.0652 3.58735C10.4993 3.1831 9.87559 2.98097 9.19414 2.98097C8.58199 2.98097 8.02759 3.11957 7.53094 3.39677C7.03429 3.67397 6.64159 4.05512 6.35284 4.54022C6.07564 5.02532 5.93704 5.56817 5.93704 6.16878V9.89365C5.93704 10.0323 5.99479 10.142 6.11029 10.2228L7.40967 10.9851V6.15145ZM16.2108 14.4328C16.7883 14.1787 17.2445 13.786 17.5794 13.2547C17.9259 12.7234 18.0992 12.1459 18.0992 11.5222C18.0992 10.9562 17.9548 10.4134 17.6661 9.89365C17.3773 9.3739 17.0019 8.9812 16.5399 8.71555L13.3002 6.84445C13.2309 6.79825 13.1673 6.78092 13.1096 6.79248C13.0518 6.79248 12.9941 6.8098 12.9363 6.84445L11.637 7.5721L15.8296 10.0149C15.9567 10.0842 16.0491 10.1766 16.1068 10.2921C16.1761 10.3961 16.2108 10.5231 16.2108 10.6733V14.4328ZM12.7284 5.6317C12.9825 5.47 13.2366 5.47 13.4907 5.6317L16.7825 7.55477C16.7825 7.47393 16.7825 7.36997 16.7825 7.24292C16.7825 6.68852 16.6439 6.163 16.3667 5.66635C16.101 5.15815 15.7141 4.7539 15.2059 4.4536C14.7093 4.1533 14.1318 4.00315 13.4734 4.00315C12.8959 4.00315 12.3935 4.12442 11.9661 4.36697L8.70904 6.23808C8.59354 6.31892 8.53579 6.42865 8.53579 6.56725V8.0572L12.7284 5.6317Z';

/** The ChatGPT logo, for its sign-in button and account card (OpenAI's sign-in guidelines ask for it). */
export const chatgptMark = () => h('span', { class: 'cg-mark', 'aria-hidden': 'true', html: `<svg viewBox="0 0 21 21"><path d="${CHATGPT_MARK}"/></svg>` });

/** Shown once, after the first sign-in, so it is clear whose allowance is being used. */
function planNote() {
  const close = () => overlay.remove();
  const ok = h('button', { class: 'primary', onclick: close }, 'Got it');
  const overlay = h('div', { class: 'overlay center', onkeydown: (e) => { if (e.key === 'Escape') close(); } },
    h('div', { class: 'note', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'You’re using your ChatGPT plan' },
      chatgptMark(),
      h('b', null, 'You’re using your ChatGPT plan'),
      h('p', { class: 'muted' }, 'WallyCan’s requests count toward your plan. You can see usage and set a limit for WallyCan in ChatGPT settings.'),
      h('div', { class: 'row' }, ok, link(USAGE_URL, 'Manage usage'))));
  document.body.append(overlay);
  ok.focus();
}

/** Load the models of a new connection and, if nothing usable is selected yet, select one. */
async function connected(p, onReady) {
  let models = [];
  try { models = await fetchModels(p); } catch (e) { toast(`${p.name} is connected, but its models could not be listed: ${e.message}`, 'error'); }
  const had = isReady();
  // ChatGPT lists its recommended model first. OpenRouter's Auto picks a model for each request.
  const first = p.type === 'chatgpt' ? models[0] : p.type === 'openrouter' ? models.find((m) => m.id === 'openrouter/auto') : models.length === 1 && models[0];
  if (!had && first) rememberModel(p.id, first.id, first.name);
  onReady({ usable: had || !!first });
  if (p.type === 'chatgpt' && !S.settings.planNoteSeen) {
    S.settings.planNoteSeen = true;
    saveSettings();
    planNote();
  } else if (models.length) toast(!had && first ? `Connected. Using ${first.name || first.id}.` : `${p.name} connected`);
  if (!had && !first) openModelPicker(() => onReady({ usable: true }), p.id);
}

function keyForm({ onReady, onCancel }) {
  const service = h('select', null, SERVICES.map((s) => h('option', { value: s.id }, s.label || s.name)));
  const name = h('input', { type: 'text', autocomplete: 'off' });
  const url = h('input', { type: 'url', placeholder: 'https://example.com/v1', spellcheck: false });
  const key = h('input', { type: 'password', autocomplete: 'off' });
  const headers = h('textarea', { rows: 2, class: 'mono', spellcheck: false });
  const urlRow = h('label', null, 'Base URL', url);
  const keyText = h('span');
  const getKey = h('span', { class: 'small' });
  const status = h('span', { class: 'small bad', role: 'status' });
  const anyway = h('button', { type: 'button', hidden: true, onclick: () => add() }, 'Add anyway');
  const submit = h('button', { class: 'primary', type: 'submit' }, 'Connect');
  const pick = () => {
    const s = SERVICES.find((x) => x.id === service.value);
    name.value = s.name;
    url.value = s.url;
    urlRow.hidden = !!s.keys;
    keyText.textContent = s.keys ? 'API key' : 'API key (if the server needs one)';
    key.required = !!s.keys;
    getKey.replaceChildren(...(s.keys ? [link(s.keys, `Get a key from ${s.name}`)] : []));
    status.textContent = '';
    anyway.hidden = true;
  };
  service.addEventListener('change', pick);
  pick();
  const draft = () => ({ id: `custom-${uid()}`, type: 'openai', name: name.value.trim() || 'Custom server', baseUrl: url.value.trim(), apiKey: key.value.trim(), extraHeaders: headers.value });
  const add = (p = draft()) => {
    S.settings.providers.push(p);
    saveSettings();
    return connected(p, onReady);
  };
  return h('form', { class: 'keyform', onsubmit: async (e) => {
    e.preventDefault();
    const p = draft();
    submit.disabled = true;
    status.className = 'small muted';
    status.textContent = 'Checking…';
    try {
      await fetchModels(p);
      await add(p);
    } catch (err) {
      status.className = 'small bad';
      status.textContent = err.message === 'Failed to fetch' ? 'Nothing answered at that address. Is the server running?' : err.message;
      anyway.hidden = false; // some servers have no model list
    }
    submit.disabled = false;
  } },
  h('label', null, 'Service', service), urlRow,
  h('label', null, keyText, key), getKey,
  h('details', null, h('summary', null, icon('chevron', 'chev'), 'Advanced'),
    h('label', null, 'Name', name),
    h('label', null, 'Extra headers (one “Name: value” per line)', headers)),
  h('div', { class: 'row' }, submit, anyway, h('button', { type: 'button', onclick: onCancel }, 'Back')),
  status);
}

/** The ways to connect that are not in use yet. onReady({ usable }) runs after a connection is made. */
export function connectPanel({ onReady }) {
  const box = h('div', { class: 'connect' });
  let waiting = null; // { name, ac } while a sign-in tab is open
  let error = '';

  const signIn = async (p, fresh) => {
    const abortId = `signin-${uid()}`;
    waiting = { name: p.name, cancel: () => rpc('abort', { abortId }).catch(() => {}) };
    error = '';
    paint();
    try {
      const r = await rpc('signIn', { provider: p.type, fresh, abortId });
      if (p.type === 'chatgpt') S.chatgpt = r;
      else { p.apiKey = r.key; saveSettings(); }
      await connected(p, onReady);
    } catch (e) { error = e.message; }
    waiting = null;
    paint();
  };

  const paint = () => {
    if (waiting) {
      box.replaceChildren(h('div', { class: 'waiting', role: 'status' },
        h('div', { class: 'typing' }, h('i'), h('i'), h('i')),
        h('b', null, `Finish signing in to ${waiting.name}`),
        h('p', { class: 'small muted' }, 'Use the tab that just opened. It closes by itself when you’re done.'),
        h('button', { onclick: waiting.cancel }, 'Cancel')));
      return;
    }
    const chatgpt = providerById('chatgpt');
    const openrouter = providerById('openrouter');
    const before = S.chatgpt?.email;
    box.replaceChildren(...[
      error && h('p', { class: 'error', role: 'alert' }, error),
      !isConnected(chatgpt) && h('div', { class: 'way' },
        h('button', { class: 'chatgpt', 'data-oai-siwc-button': '', onclick: () => signIn(chatgpt) }, chatgptMark(), 'Continue with ChatGPT'),
        h('div', { class: 'small muted' }, before ? `Signs in as ${before}. ` : 'Uses your Plus or Pro plan. No API key needed.',
          before && h('button', { class: 'link', onclick: () => signIn(chatgpt, true) }, 'Use another account'))),
      !isConnected(openrouter) && h('div', { class: 'way' },
        h('button', { onclick: () => signIn(openrouter) }, icon('globe'), 'Continue with OpenRouter'),
        h('div', { class: 'small muted' }, 'Claude, Gemini, Grok and hundreds more. Pay for what you use.')),
      h('div', { class: 'way' },
        h('button', { class: 'plain', onclick: () => {
          box.replaceChildren(keyForm({ onReady, onCancel: () => { error = ''; paint(); } }));
          box.querySelector('select').focus();
        } }, icon('key'), 'Use an API key or local server')),
      h('details', { class: 'small muted' }, h('summary', null, icon('chevron', 'chev'), 'Have a Claude, Google or Grok plan?'),
        h('p', null, 'Those companies don’t currently let apps like WallyCan use their subscriptions. You can still use their models through OpenRouter or with an API key.')),
    ].filter(Boolean));
  };
  paint();
  return box;
}
