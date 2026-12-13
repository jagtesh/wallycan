// Regenerates app/files.json, the list of factory app files the bootstrap unpacks into OPFS.
//   node scripts/files.mjs          write the list
//   node scripts/files.mjs --check  exit 1 if it is out of date
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'app');
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  if (entry.name.startsWith('.')) return [];
  const p = path.join(dir, entry.name);
  if (entry.isDirectory()) return walk(p);
  if (!entry.isFile()) throw new Error(`Expected a regular app file: ${p}`);
  return [path.relative(app, p).split(path.sep).join('/')];
});
const list = walk(app).filter((p) => p !== 'files.json').sort();
const text = `${JSON.stringify(list, null, 2)}\n`;
const file = path.join(app, 'files.json');
if (process.argv.includes('--check')) {
  let cur = '';
  try { cur = readFileSync(file, 'utf8'); } catch {}
  if (cur !== text) { console.error('app/files.json is out of date: run node scripts/files.mjs'); process.exit(1); }
} else {
  writeFileSync(file, text);
  console.log(`app/files.json: ${list.length} files`);
}
