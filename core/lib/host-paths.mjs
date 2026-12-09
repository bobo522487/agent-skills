// Host home and plugin directory resolution shared across core, CLI, and adapters.

import os from 'node:os';
import path from 'node:path';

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

export function getAntigravityPluginCandidates(pluginName = 'sdd-forge', env = process.env) {
  const home = resolveHostHome(env);
  return [
    ...new Set(
      [
        env?.GEMINI_HOME ? path.join(env.GEMINI_HOME, 'config', 'plugins', pluginName) : '',
        home ? path.join(home, '.gemini', 'config', 'plugins', pluginName) : '',
        home ? path.join(home, '.agents', 'plugins', pluginName) : '',
      ].filter(Boolean)
    ),
  ];
}
