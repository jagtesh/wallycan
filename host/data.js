// Export / import of everything in OPFS as a zip. Lives in the host so it works from
// recovery mode even when the app itself cannot start.
import * as fs from './store.js';
import { createZip, readZip } from './zip.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const isCode = (p) => p.startsWith('app/') || p.startsWith('vcs/');

/** includeCode: also the app's code (working tree) and its full version history. */
export async function exportZip({ includeSecrets = false, includeCode = true } = {}) {
  const files = (await fs.walk()).filter((f) => f.data && !f.path.startsWith('cache/') && (includeCode || !isCode(f.path)));
  if (!includeSecrets) {
    for (const f of files) {
      if (f.path !== 'settings.json') continue;
      const s = JSON.parse(dec.decode(f.data));
      for (const p of s.providers || []) { p.apiKey = ''; if (p.extraHeaders) p.extraHeaders = ''; }
      for (const m of s.mcpServers || []) m.headers = '';
      f.data = enc.encode(JSON.stringify(s, null, 2));
    }
  }
  files.push({
    path: 'manifest.json',
    data: enc.encode(JSON.stringify({
      app: 'wallycan', format: 2, exportedAt: new Date().toISOString(),
      includesSecrets: includeSecrets, includesCode: includeCode, extensionVersion: chrome.runtime.getManifest().version,
    }, null, 2)),
  });
  return createZip(files);
}

const DATA = /^(settings\.json|session\.json|conversations\/[\w.-]+\.json|skills\/[\w.-]+\.json|memory\/[\w.-]+\.md|widgets\/[\w.-]+\.json)$/;
const CODE = /^(app\/[\w./-]+|vcs\/refs\.json|vcs\/objects\/[0-9a-f]{2}\/[0-9a-f]+)$/;

/**
 * Merge an exported zip into OPFS. Code (app/ and vcs/) is only restored when includeCode
 * is set, which only recovery mode does: a zip is otherwise never allowed to replace code.
 */
export async function importZip(u8, { includeCode = false } = {}) {
  const counts = { conversations: 0, skills: 0, memories: 0, widgets: 0, settings: 0, code: 0, skipped: 0 };
  for (const f of await readZip(u8)) {
    if (f.path.includes('..')) { counts.skipped++; continue; }
    if (includeCode && CODE.test(f.path)) { await fs.writeBytes(f.path, f.data); counts.code++; continue; }
    if (!DATA.test(f.path) || f.path === 'session.json') { counts.skipped++; continue; }
    if (f.path === 'settings.json') {
      const incoming = JSON.parse(dec.decode(f.data));
      const mine = await fs.readJSON('settings.json', {});
      // Keep secrets we already have when the export had them blanked.
      for (const p of incoming.providers || []) {
        const old = (mine.providers || []).find((x) => x.id === p.id);
        if (old && !p.apiKey) p.apiKey = old.apiKey;
        if (old && !p.extraHeaders) p.extraHeaders = old.extraHeaders || '';
      }
      for (const m of incoming.mcpServers || []) {
        const old = (mine.mcpServers || []).find((x) => x.id === m.id);
        if (old && !m.headers) m.headers = old.headers;
      }
      await fs.writeJSON('settings.json', { ...mine, ...incoming });
      counts.settings++;
    } else {
      await fs.writeBytes(f.path, f.data);
      counts[f.path.startsWith('skills/') ? 'skills' : f.path.startsWith('memory/') ? 'memories' : f.path.startsWith('widgets/') ? 'widgets' : 'conversations']++;
    }
  }
  await fs.remove('index/conversations.json'); // rebuilt on next load
  return counts;
}

export function downloadBytes(name, data, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export const exportName = () => `wallycan-export-${new Date().toISOString().slice(0, 10)}.zip`;
