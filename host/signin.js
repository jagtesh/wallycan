// Browser sign-in without a local server. Both providers only accept a web or loopback address to
// return to, so the provider's page opens in a tab and its redirect to the loopback address is read
// here and blocked: nothing has to listen on that port, and no local program can receive the code.
const TIMEOUT_MS = 10 * 60 * 1000;

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
export async function pkce() {
  const verifier = randomToken();
  return { verifier, challenge: base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))) };
}

/** Is this the redirect we are waiting for? Exact address, any query. */
export const isCallback = (url, redirectUri) => typeof url === 'string' && url.split(/[?#]/, 1)[0] === redirectUri;

/** Open authUrl in a tab and resolve to the query of its redirect to redirectUri. */
export async function captureRedirect(authUrl, redirectUri, signal) {
  signal?.throwIfAborted();
  const [before] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = await chrome.tabs.create({ url: 'about:blank' });
  const cleanup = [];
  const listen = (event, fn) => { event.addListener(fn); cleanup.push(() => event.removeListener(fn)); };
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [tab.id],
      addRules: [{ id: tab.id, action: { type: 'block' }, condition: { urlFilter: `|${redirectUri}`, resourceTypes: ['main_frame'], tabIds: [tab.id] } }],
    });
    return await new Promise((resolve, reject) => {
      const cancelled = () => reject(new Error('Sign-in was cancelled.'));
      const look = (url) => { if (isCallback(url, redirectUri)) resolve(new URL(url).searchParams); };
      const navigated = (d) => { if (d.tabId === tab.id && d.frameId === 0) look(d.url); };
      // A server redirect shows up as the failed (blocked) navigation, a scripted one as a new navigation.
      listen(chrome.webNavigation.onBeforeNavigate, navigated);
      listen(chrome.webNavigation.onErrorOccurred, navigated);
      listen(chrome.tabs.onUpdated, (id, change) => { if (id === tab.id) look(change.url); });
      listen(chrome.tabs.onRemoved, (id) => { if (id === tab.id) cancelled(); });
      signal?.addEventListener('abort', cancelled);
      cleanup.push(() => signal?.removeEventListener('abort', cancelled));
      const timer = setTimeout(() => reject(new Error('Sign-in timed out. Try again.')), TIMEOUT_MS);
      cleanup.push(() => clearTimeout(timer));
      chrome.tabs.update(tab.id, { url: authUrl }).catch(reject);
    });
  } finally {
    for (const fn of cleanup) fn();
    await chrome.tabs.remove(tab.id).catch(() => {});
    if (before) await chrome.tabs.update(before.id, { active: true }).catch(() => {});
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tab.id] }).catch(() => {});
  }
}

// ---------- OpenRouter: one click creates an API key for this app ----------
const OPENROUTER_REDIRECT = 'http://localhost:1455/openrouter/callback';

export async function openRouterSignIn({ signal } = {}) {
  const { verifier, challenge } = await pkce();
  const state = randomToken();
  const back = await captureRedirect(`https://openrouter.ai/auth?${new URLSearchParams({
    callback_url: OPENROUTER_REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', key_label: 'WallyCan', state,
  })}`, OPENROUTER_REDIRECT, signal);
  const code = back.get('code');
  if (!code) throw new Error('OpenRouter was not connected. Nothing was changed.');
  if (back.get('state') !== state) throw new Error('The OpenRouter sign-in did not match this request. Try again.');
  const res = await fetch('https://openrouter.ai/api/v1/auth/keys', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.key) throw new Error(`OpenRouter sign-in failed: ${j.error?.message || `HTTP ${res.status}`}`);
  return { key: j.key };
}
