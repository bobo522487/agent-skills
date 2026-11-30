// Single source of truth for canonical path resolution & "is this module the process entry point?".
// npm/pnpm/yarn install `bin` entries as symlinks (node_modules/.bin/<name>), so
// process.argv[1] is the link path while import.meta.url is the real file path.
// Comparing them requires resolving both sides; a plain path.resolve() silently
// returns false and the CLI exits 0 without doing anything.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isMainModule(importMetaUrl, argv = process.argv) {
  const entry = argv[1];
  if (!entry) return false;
  return realpathSafe(entry) === realpathSafe(fileURLToPath(importMetaUrl));
}
