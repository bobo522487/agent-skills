// Host home directory resolution shared across core, CLI, and adapters.

import os from 'node:os';

/** Resolve host home directory while keeping isolated non-process env objects from leaking os.homedir(). */
export function resolveHostHome(env = process.env) {
  if (!env || typeof env !== 'object') return '';
  const explicitHome =
    process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  if (explicitHome) return explicitHome;
  if (env !== process.env) return '';
  try {
    return os.homedir();
  } catch {
    return '';
  }
}
