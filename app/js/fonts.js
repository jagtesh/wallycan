// Font switcher for the conversation and trajectory views (Settings → Appearance).
// Sets --conv-font on the root; css/user.css applies it to .font-scope views only.
import { S, saveSettings } from './state.js';

export const FONT_OPTIONS = [
  { key: 'default', label: 'System default', stack: '' },
  { key: 'googlesans', label: 'Google Sans', stack: '"Google Sans", sans-serif' },
  { key: 'roboto', label: 'Roboto', stack: 'Roboto, sans-serif' },
  { key: 'inter', label: 'Inter', stack: 'Inter, sans-serif' },
  { key: 'noto', label: 'Noto Sans', stack: '"Noto Sans", sans-serif' },
  { key: 'arial', label: 'Arial', stack: 'Arial, Helvetica, sans-serif' },
  { key: 'georgia', label: 'Georgia', stack: 'Georgia, serif' },
  { key: 'mono', label: 'Monospace', stack: 'ui-monospace, Menlo, Consolas, monospace' },
];

// Google Sans is not on public Google Fonts, so its faces are inlined (same woff2 files Google serves).
const FACES = {
  googlesans:
    `@font-face{font-family:'Google Sans';font-style:normal;font-weight:400;font-display:swap;` +
    `src:url(https://fonts.gstatic.com/s/googlesans/v76/4UasrENHsxJlGDuGo1OIlJfC6l_24rlCK1Yo_Iqcsih3SAyH6cAwhX9RPjIUvQ.woff2) format('woff2');` +
    `unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}` +
    `@font-face{font-family:'Google Sans';font-style:normal;font-weight:700;font-display:swap;` +
    `src:url(https://fonts.gstatic.com/s/googlesans/v76/4Ua_rENHsxJlGDuGo1OIlJfC6l_24rlCK1Yo_Iqcsih3SAyH6cAwhX9RFD48TE63OOYKtrzjJ5llpynAFyo4R4o.woff2) format('woff2');` +
    `unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}`,
};
const IMPORTS = { roboto: 'Roboto', inter: 'Inter', noto: 'Noto Sans' };

function inject(id, css) {
  if (document.getElementById(id)) return;
  const st = document.createElement('style');
  st.id = id;
  st.textContent = css;
  document.head.append(st);
}

export function applyFont(key) {
  const f = FONT_OPTIONS.find((x) => x.key === key) || FONT_OPTIONS[0];
  if (FACES[f.key]) inject(`font-${f.key}`, FACES[f.key]);
  else if (IMPORTS[f.key]) inject(`font-${f.key}`,
    `@import url('https://fonts.googleapis.com/css2?family=${IMPORTS[f.key].replace(/ /g, '+')}:wght@400;500;700&display=swap');`);
  if (f.stack) document.documentElement.style.setProperty('--conv-font', f.stack);
  else document.documentElement.style.removeProperty('--conv-font');
  S.settings.font = f.key;
  saveSettings();
}