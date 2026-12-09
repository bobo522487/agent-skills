// Antigravity adapter runtime: fail-open stdin/workspace parsing, plugin paths, agy-fast detection, and file state store.

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, safeRemove } from '../../../core/lib/fs-atomic.mjs';
import { resolveHostHome } from '../../../core/lib/host-paths.mjs';

export function readHookPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return null;
  }
}

export function resolveWorkspace(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const paths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const candidate =
    paths.find((p) => typeof p === 'string' && p.length > 0) ||
    (typeof payload.cwd === 'string' ? payload.cwd : '');
  if (!candidate) return '';

  try {
    const ws = path.resolve(candidate);
    return fs.statSync(ws).isDirectory() ? ws : '';
  } catch {
    return '';
  }
}

export function getPluginCandidates(pluginName = 'sdd-forge', env = process.env) {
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

export function hasAgyFast(ws, env = process.env) {
  const dirs = [
    ...getPluginCandidates('agy-fast', env),
    ws ? path.join(ws, '.agents', 'plugins', 'agy-fast') : '',
  ].filter(Boolean);

  for (const dir of dirs) {
    for (const rel of ['plugin.json', path.join('.antigravity-plugin', 'plugin.json')]) {
      try {
        if (fs.statSync(path.join(dir, rel)).isFile()) return true;
      } catch {
        // absent is fine
      }
    }
  }
  return false;
}

export function createFileStateStore(stateFile) {
  const stateful = Boolean(stateFile);
  return {
    stateful,
    get() {
      if (!stateFile) return { count: 0, contentHash: '' };
      try {
        const data = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const count = Number.isInteger(data?.count) && data.count >= 0 ? data.count : 0;
        const contentHash = typeof data?.contentHash === 'string' ? data.contentHash : '';
        return { count, contentHash };
      } catch {
        return { count: 0, contentHash: '' };
      }
    },
    set(state) {
      if (!stateFile) return;
      atomicWriteFile(stateFile, JSON.stringify({ count: state.count, contentHash: state.contentHash }));
    },
    clear() {
      safeRemove(stateFile);
    },
  };
}
