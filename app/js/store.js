// File API over OPFS. The files live with the host page; every call is forwarded to it.
// Paths are relative to the OPFS root: settings.json, conversations/, skills/, memory/,
// app/ (this app's own code) and vcs/ (its version history).
import { rpc } from './host.js';

const fsCall = (op) => (...args) => rpc('fs', { op, args });

export const readBytes = fsCall('readBytes');
export const writeBytes = fsCall('writeBytes');
export const readText = fsCall('readText');
export const writeText = fsCall('writeText');
export const readJSON = (path, fallback = null) => rpc('fs', { op: 'readJSON', args: [path, fallback] });
export const writeJSON = fsCall('writeJSON');
export const remove = fsCall('remove');
export const exists = fsCall('exists');
/** [{ name, kind }] directly inside a directory */
export const list = fsCall('list');
/** every file below dir as [{ path, data }] */
export const walk = fsCall('walk');
