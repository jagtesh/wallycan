// Package the committed extension only. Never copy a developer's working folder.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const commit = git('rev-parse', 'HEAD');
const { version } = JSON.parse(git('show', `${commit}:manifest.json`));
if (!/^\d+(\.\d+){0,3}$/.test(version)) throw new Error('Invalid extension version');
const files = [
  'manifest.json', 'background.js', 'panel.html', 'app.html', 'app-boot.js',
  'runner.html', 'runner.js', 'webmcp-shim.js', 'app', 'host', 'icons', 'LICENSE',
];
const zip = `dist/wallycan-${version}.zip`;
mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
git('archive', '--format=zip', '--output', zip, commit, '--', ...files);
console.log(`Packaged ${commit.slice(0, 10)} as ${zip} (uncommitted changes excluded)`);
