// Saved widgets: interactive HTML blocks built with widget_show that are worth keeping.
// Stored in OPFS, one file per widget: widgets/<name>.json = { name, description, title, html, updatedAt }.
import * as fs from './store.js';

const DIR = 'widgets';
const NAME = /^[a-z0-9][a-z0-9-]{0,49}$/;

const check = (name) => {
  if (!NAME.test(name || '')) throw new Error(`Invalid widget name "${name}": use kebab-case letters, digits and dashes (max 50).`);
};

/** [{ name, description, updatedAt, htmlChars }] directly inside widgets/ */
export async function listWidgets() {
  let files;
  try { files = await fs.list(DIR); } catch { return []; }
  const out = [];
  for (const f of files.filter((x) => x.kind === 'file' && x.name.endsWith('.json'))) {
    const w = await fs.readJSON(`${DIR}/${f.name}`, null);
    if (w?.name) out.push({ name: w.name, description: w.description || '', title: w.title || w.name, updatedAt: w.updatedAt || 0, htmlChars: (w.html || '').length });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The full widget record, or null. */
export const getWidget = (name) => { check(name); return fs.readJSON(`${DIR}/${name}.json`, null); };

/** Create or replace a widget. */
export async function saveWidget({ name, description, title, html }) {
  check(name);
  if (!html || typeof html !== 'string') throw new Error('A widget needs html.');
  const rec = { name, description: description || '', title: title || name, html, updatedAt: Date.now() };
  await fs.writeJSON(`${DIR}/${name}.json`, rec);
  return rec;
}

export async function deleteWidget(name) {
  check(name);
  await fs.remove(`${DIR}/${name}.json`);
}